// 会话签名密钥：强制随机 + 持久化 + 严格模式治理
// 取代原先 `Date.now()` 可预测兜底（攻击者可爆破签名密钥伪造会话）。
//
// 三层策略：
//  1) 显式环境变量 SESSION_SECRET 优先（运维自管，严格模式下弱密钥直接拒绝启动）；
//  2) 非严格模式：无 env 时优先复用已持久化的随机会话密钥（重启不失效、不可预测）；
//  3) 首次启动：生成 256-bit 随机会话密钥并落盘（权限 600，原子创建）。
//
// 严格模式（STRICT）：生产环境强制要求显式提供高熵 SESSION_SECRET，缺失/弱密钥即启动失败。
//   触发：SESSION_SECRET_STRICT=true 或 ENV_MODE=production
//   非严格（默认，开发/测试）：缺失则自动生成，弱密钥仅告警。
//
// 安全约定：日志绝不打印密钥原文，仅输出 sha256 指纹前 12 位（供集群一致性排查）。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const MIN_LEN = 32; // 至少 32 字符（256-bit 等效强度）才视为安全
const LOG_TAG = '[SEC-SESSION-SECRET]';

// 严格模式（懒读取，支持测试与运行时切换）：生产应开启
//   compose/helm/k8s 注入 SESSION_SECRET_STRICT=true 或 ENV_MODE=production
function isStrict() {
  return process.env.SESSION_SECRET_STRICT === 'true' || process.env.ENV_MODE === 'production';
}
// CI/临时环境：仅内存密钥，不落盘（懒读取）
function isInMemory() {
  return process.env.SESSION_SECRET_IN_MEMORY === '1' || process.env.SESSION_SECRET_IN_MEMORY === 'true';
}

// 进程内观测指标（供 monitor 后续暴露；不引外部依赖）
const stats = {
  source: null,            // env | file | generated | memory
  autoGenerate: 0,         // 自动生成次数（突增=大量实例丢失密钥，风险事件）
  weakKey: 0,              // 弱密钥启动实例数
  fileError: 0,            // 文件读写/权限异常次数
  fingerprint: null,       // sha256 前 12 位
  generatedAt: null,
};
export function getSessionSecretStats() { return { ...stats }; }

function fingerprint(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 12);
}

function logSource(source, secret, extra = '') {
  stats.source = source;
  stats.fingerprint = fingerprint(secret);
  if (source === 'generated' || source === 'memory') stats.autoGenerate += 1;
  console.log(`${LOG_TAG} 会话密钥来源=${source} 指纹=${stats.fingerprint} ${extra}`.trim());
}

// 弱密钥判定：非字符串 / 长度不足 / 缺大小写+数字+特殊字符
function isWeakSecret(s) {
  if (typeof s !== 'string' || s.length < MIN_LEN) return true;
  if (!/[a-z]/.test(s)) return true;
  if (!/[A-Z]/.test(s)) return true;
  if (!/[0-9]/.test(s)) return true;
  if (!/[^a-zA-Z0-9]/.test(s)) return true;
  return false;
}

function paths() {
  const dir = process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
  const file = process.env.SESSION_SECRET_FILE || path.join(dir, 'session-secret.json');
  return { dir, file };
}

// 读取持久化密钥：missing / ok / corrupt 三态
function loadPersisted(file) {
  if (!fs.existsSync(file)) return { state: 'missing' };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (typeof data?.secret === 'string' && data.secret.length > 0) return { state: 'ok', secret: data.secret };
    return { state: 'corrupt' };
  } catch {
    return { state: 'corrupt' };
  }
}

// 原子创建：以 0o600 直接写临时文件（修复 chmod 时序竞态），再 rename 落盘
function writeFile(file, dir, secret) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ secret, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* 某些 FS 不支持，忽略 */ }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清理残留临时文件 */ }
    throw e;
  }
}

// 返回安全会话密钥。任意「严格模式校验失败」以抛错形式上抛（由调用方决定 exit）。
export function getSessionSecret() {
  const env = process.env.SESSION_SECRET;

  // ---- 1) 环境变量路径 ----
  if (typeof env === 'string' && env.length > 0) {
    if (isWeakSecret(env)) {
      stats.weakKey += 1;
      if (isStrict()) {
        throw new Error(
          `严格模式：SESSION_SECRET 强度不足（需 ≥${MIN_LEN} 位且含大小写字母+数字+特殊字符），启动终止。请通过环境变量/配置中心注入高熵密钥。`,
        );
      }
      console.warn(`${LOG_TAG}[WARN] SESSION_SECRET 强度不足（＜${MIN_LEN} 位或未含大小写+数字+特殊字符），存在被暴力破解风险`);
    }
    logSource('env', env);
    return env;
  }

  // ---- 2) 严格模式：缺失 env 即终止 ----
  if (isStrict()) {
    throw new Error('严格模式：未设置 SESSION_SECRET 环境变量，启动终止。生产环境必须显式注入高熵密钥（建议 32+ 位随机串）。');
  }

  // ---- 3) 非严格：复用持久化密钥，缺失/损坏则生成 ----
  const { dir, file } = paths();

  const loaded = loadPersisted(file);
  if (loaded.state === 'ok') {
    logSource('file', loaded.secret);
    return loaded.secret;
  }
  if (loaded.state === 'corrupt') {
    // 文件存在但结构异常/被篡改：不静默重建（防篡改触发新密钥），明确 ERROR 后重建
    console.error(`${LOG_TAG}[ERROR] 密钥文件损坏或结构异常，已重新生成（全部现有会话将失效）: ${file}`);
    stats.fileError += 1;
  }

  const generated = crypto.randomBytes(32).toString('hex'); // 64 位 hex = 256-bit

  // CI/临时环境：仅内存密钥，不落盘（减少容器磁盘写入与镜像层变更）
  if (isInMemory()) {
    logSource('memory', generated, '(不持久化)');
    return generated;
  }

  try {
    writeFile(file, dir, generated);
    logSource('generated', generated, `-> ${file}（权限 600，重启后仍生效）`);
    stats.generatedAt = new Date().toISOString();
  } catch (e) {
    // 落盘失败：退回内存随机密钥（不可预测，但重启后所有会话失效）
    stats.fileError += 1;
    console.error(`${LOG_TAG}[ERROR] 无法持久化会话密钥，回退到内存随机密钥（重启后所有会话失效）: ${e.message}`);
  }
  return generated;
}
