// 密码管理：首次启动强制设置密码，强度校验
// 优先级：环境变量 WEB_PASSWORD > 数据库存储的 password_hash > 随机生成
// 2-5 / L-04：文件读取改为 fs.promises 异步，避免阻塞启动事件循环；加载失败抛出明确错误
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';

const CONFIG_DIR = process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
const PWD_FILE = process.env.PASSWORD_FILE || path.join(CONFIG_DIR, 'password.json');

// 异步读取密码文件：ENOENT（首次启动）返回 null；其它读取/解析错误抛出明确错误
async function readFile() {
  if (!fs.existsSync(PWD_FILE)) return null;
  try {
    const raw = await fs.promises.readFile(PWD_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`读取密码文件失败 (${PWD_FILE}): ${e.message}`, { cause: e });
  }
}

// 异步写入（原子：先写 .tmp 再 rename）
async function writeFile(data) {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = PWD_FILE + '.tmp';
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.promises.rename(tmp, PWD_FILE);
}

// PBKDF2 哈希（Node 原生，零依赖）
function makeHash(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
  return { salt, hash: h, algo: 'pbkdf2-sha256-100000' };
}
function verify(password, salt, expectedHash) {
  const { hash: actual } = makeHash(password, salt);
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expectedHash, 'hex'));
}

// 密码强度：12 位以上，必须含大小写字母 + 数字
function checkStrength(pwd) {
  if (typeof pwd !== 'string' || pwd.length < 12) return '密码至少 12 位';
  if (!/[a-z]/.test(pwd)) return '密码必须含小写字母';
  if (!/[A-Z]/.test(pwd)) return '密码必须含大写字母';
  if (!/[0-9]/.test(pwd)) return '密码必须含数字';
  if (pwd.length < 14 && !/[^a-zA-Z0-9]/.test(pwd)) return '密码建议包含特殊字符';
  return null; // 通过
}

// 获取当前生效密码：env > db > 首次启动生成并打印
async function getCurrent() {
  const envPwd = process.env.WEB_PASSWORD;
  if (envPwd && envPwd.length >= 12) {
    // env 模式：直接当明文使用（旧行为，但要求 12+ 位）
    return { source: 'env', plaintext: envPwd, hash: null, salt: null, mustChange: false };
  }
  const file = await readFile();
  if (file && file.hash) {
    return { source: 'db', plaintext: null, hash: file.hash, salt: file.salt, mustChange: !!file.mustChange };
  }
  // 首次启动：生成强密码
  const generated = generateRandom();
  const { salt, hash: h } = makeHash(generated);
  await writeFile({ salt, hash: h, createdAt: new Date().toISOString(), mustChange: true });
  logger.info('\n' + '='.repeat(70));
  logger.info('[password] 首次启动，已自动生成强密码（仅在容器日志中显示一次）:');
  logger.info('  用户名: admin');
  logger.info(`  密  码: ${generated}`);
  logger.info('  请登录后立即修改！');
  logger.info('='.repeat(70));
  return { source: 'generated', plaintext: generated, hash: h, salt, mustChange: true };
}

export function generateRandom() {
  // 16 位随机密码：大小写 + 数字 + 特殊字符；生成用 crypto（Math.random 可预测）
  const upper = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // 去易混 I/O，与 lower 去除 i/l/o 同规则
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '!@#$%&*';
  const all = upper + lower + digits + special;
  let pwd = '';
  // 保证 4 类各至少 1 个
  pwd += upper[crypto.randomInt(upper.length)];
  pwd += lower[crypto.randomInt(lower.length)];
  pwd += digits[crypto.randomInt(digits.length)];
  pwd += special[crypto.randomInt(special.length)];
  for (let i = 4; i < 16; i++) pwd += all[crypto.randomInt(all.length)];
  // Fisher-Yates 均匀洗牌（sort(() => Math.random()-0.5) 有偏）
  const chars = pwd.split('');
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

// 校验密码
export async function checkPassword(input) {
  const cur = await getCurrent();
  if (cur.source === 'env') return { ok: input === cur.plaintext, mustChange: false, twoFactorRequired: false };
  // db / generated 模式：两步验证状态存于 password.json
  const file = await readFile();
  const twoFactorRequired = !!(file && file.twoFactorEnabled);
  return { ok: verify(input, cur.salt, cur.hash), mustChange: cur.mustChange, twoFactorRequired };
}

// 修改密码
export async function setPassword(newPwd) {
  const err = checkStrength(newPwd);
  if (err) throw new Error(err);
  const { salt, hash: h } = makeHash(newPwd);
  await writeFile({ salt, hash: h, createdAt: new Date().toISOString(), mustChange: false, updatedAt: new Date().toISOString() });
  return true;
}

// 用于首次启动时打印（异步，不阻塞事件循环；失败仅记录日志，不阻断启动）
export function initPassword() {
  return getCurrent().catch((e) => logger.error({ err: e.message }, '[password] 初始化失败'));
}

// ===== 两步验证（2FA / TOTP，RFC 6238，零依赖实现） =====
// 说明：TOTP 共享密钥以 base32 明文存于 password.json（与密码哈希同文件，仅登录后可改）；
//       恢复码仅存 SHA-256 哈希，验证一次后失效，不可逆还原。
const TOTP_STEP = 30;
const TOTP_DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function b32encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  const str = String(s).replace(/=+$/, '').toUpperCase();
  let bits = 0, value = 0; const out = [];
  for (const c of str) {
    const idx = B32.indexOf(c);
    if (idx < 0) continue;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpAt(secret, time) {
  const counter = Math.floor(time / TOTP_STEP);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const key = b32decode(secret);
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = (h.readUInt32BE(off) & 0x7fffffff) % (10 ** TOTP_DIGITS);
  return code.toString().padStart(TOTP_DIGITS, '0');
}

// 生成新密钥 + otpauth 协议 URL（供 Authenticator App 扫码）
export function generateTwoFactorSecret(label = 'admin', issuer = 'LivePlatform') {
  const secret = b32encode(crypto.randomBytes(20)); // 160-bit，RFC 推荐
  const otpauth = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP}`;
  return { secret, otpauth, issuer, label };
}

// 校验 TOTP 码（默认 ±1 个时间窗容错，应对客户端/服务器时钟漂移）
export function verifyTotp(secret, token, window = 1) {
  const t = Math.floor(Date.now() / 1000);
  const code = String(token).replace(/\s/g, '');
  for (let i = -window; i <= window; i++) {
    if (totpAt(secret, t + i * TOTP_STEP) === code) return true;
  }
  return false;
}

function hashRecovery(code) {
  return crypto.createHash('sha256').update(String(code).toUpperCase()).digest('hex');
}
function genRecoveryCodes(n = 10) {
  const codes = [];
  for (let i = 0; i < n; i++) codes.push(crypto.randomBytes(8).toString('hex').toUpperCase());
  return codes;
}

// 读取 2FA 状态；available=false 表示当前为环境变量明文密码模式，无法配置 2FA
export async function readTwoFactorState() {
  const f = await readFile();
  return { enabled: !!(f && f.twoFactorEnabled), available: !!(f && f.hash) };
}

// 启用 2FA：校验确认码后写入密钥 + 生成恢复码（明文仅返回一次）
export async function enableTwoFactor(secret, token) {
  const file = await readFile();
  if (!file || !file.hash) {
    throw new Error('当前为环境变量明文密码模式，暂不支持两步验证；请先在「系统设置 → 修改密码」将密码交由文件管理后再启用');
  }
  if (file.twoFactorEnabled) throw new Error('两步验证已启用');
  if (!verifyTotp(secret, token)) throw new Error('验证码错误，请确认时间与 Authenticator 应用');
  const recovery = genRecoveryCodes();
  await writeFile({ ...file, twoFactorEnabled: true, totpSecret: secret, recoveryCodes: recovery.map(hashRecovery) });
  return { recoveryCodes: recovery };
}

// 禁用 2FA（需提供当前有效 TOTP 码确认身份）
export async function disableTwoFactor(token) {
  const file = await readFile();
  if (!file || !file.twoFactorEnabled) throw new Error('两步验证未启用');
  if (!verifyTotp(file.totpSecret, token)) throw new Error('验证码错误');
  await writeFile({ ...file, twoFactorEnabled: false, totpSecret: undefined, recoveryCodes: [] });
  return true;
}

// 重新生成恢复码（旧码全部作废）
export async function regenerateRecoveryCodes(token) {
  const file = await readFile();
  if (!file || !file.twoFactorEnabled) throw new Error('两步验证未启用');
  if (!verifyTotp(file.totpSecret, token)) throw new Error('验证码错误');
  const recovery = genRecoveryCodes();
  await writeFile({ ...file, recoveryCodes: recovery.map(hashRecovery) });
  return { recoveryCodes: recovery };
}

// 登录第二步：校验 TOTP 码
export async function verifyTwoFactor(token) {
  const file = await readFile();
  if (!file || !file.twoFactorEnabled) return false;
  return verifyTotp(file.totpSecret, token);
}

// 登录第二步：校验恢复码（一次有效，校验后删除）
export async function consumeRecoveryCode(code) {
  const file = await readFile();
  if (!file || !file.twoFactorEnabled) return false;
  const h = hashRecovery(code);
  const idx = (file.recoveryCodes || []).indexOf(h);
  if (idx < 0) return false;
  await writeFile({ ...file, recoveryCodes: file.recoveryCodes.filter((_, i) => i !== idx) });
  return true;
}
