// 鉴权管理 - 白名单（推流IP）+ token + 网宿CDN节点
// 被 hook-handler 调用，在 on_publish/on_play 时校验
import { createHash } from 'crypto';
import { ensureStore, readJSON, writeJSON } from './store.js';

const DEFAULT_WHITELIST = {
  publishIps: ['127.0.0.1', '::1'], // 允许推流的 IP/CIDR
  playIps: [],                      // 允许拉流的 IP（空=全部允许）
  tokens: [],                       // 允许的 token（URL ?token=xxx）
  wangsuNodes: [],                  // 网宿CDN节点IP段
  publishAuthMode: 'off',           // off=不鉴权, whitelist=白名单, token=token模式
  playAuthMode: 'off',
};

// 已知的默认/弱 token（首次部署遗留、样本值等），启动时必须清理，杜绝匿名推流风险
const DEFAULT_WEAK_TOKENS = new Set(['testtoken123', 'testtoken', 'token123', '123456', 'admin', 'password']);

// token 以 SHA-256 哈希落盘，杜绝明文泄露即被盗
const TOKEN_HASH_ALGO = 'sha256';
const TOKEN_MIN_LEN = parseInt(process.env.TOKEN_MIN_LEN || '32', 10); // 新增 token 长度下限（低熵拒绝）
function hashToken(t) {
  return createHash(TOKEN_HASH_ALGO).update(String(t)).digest('hex');
}
function looksHashed(t) {
  return /^[a-f0-9]{64}$/.test(String(t));
}

// 新写入 token 的强度校验（默认/字典/长度不足/低熵一律拒绝）
export function isTokenAcceptable(t) {
  const s = String(t);
  if (DEFAULT_WEAK_TOKENS.has(s)) return false;
  if (s.length < TOKEN_MIN_LEN) return false;
  if (/^(.)\1+$/.test(s)) return false; // 全相同字符
  return true;
}

// 明文 token 落盘前统一哈希（一次性迁移，保证已部署 token 仍可用）
let _tokenMigrated = false;
export function migrateTokensToHash() {
  if (_tokenMigrated) return;
  let cfg;
  try {
    cfg = ensureStore('whitelist.json', DEFAULT_WHITELIST);
  } catch {
    return;
  }
  const tokens = Array.isArray(cfg.tokens) ? cfg.tokens : [];
  if (tokens.length === 0) {
    _tokenMigrated = true; // 无 token 无需迁移，标记完成避免重复读
    return;
  }
  if (tokens.some((t) => !looksHashed(String(t)))) {
    const next = {
      ...cfg,
      tokens: tokens.map((t) => (looksHashed(String(t)) ? String(t) : hashToken(t))),
    };
    try {
      writeJSON('whitelist.json', next);
      _tokenMigrated = true; // 仅写成功才标记，磁盘瞬时满等失败场景下次重试
    } catch {
      // 写失败不标记，下次调用可重试，不阻断启动
    }
  } else {
    _tokenMigrated = true;
  }
}

// 启动安全自检：默认 fail-fast（弱/默认 token 启动即失败，杜绝匿名推流风险）；仅显式 dev 才退出
export function enforceWeakTokens() {
  // 方案1（最大安全）：默认生产 posture。除非显式 dev，否则弱 token 直接拒绝启动。
  const isDev = process.env.ENV_MODE === 'development' || process.env.NODE_ENV === 'development';
  let failFast;
  if (process.env.TOKEN_WEAK_FAIL_FAST === 'false') failFast = false;
  else if (process.env.TOKEN_WEAK_FAIL_FAST === 'true') failFast = true;
  else failFast = !isDev; // 默认：非 dev（含未设 ENV 的裸跑）即 fail-fast
  const weak = detectWeakTokens();
  if (weak.length === 0) return { weak: [], failFast, action: 'ok' };
  if (failFast) {
    console.error(
      `[SEC-TOKEN][FATAL] 检测到 ${weak.length} 个默认/弱 token：${weak.join(', ')}。` +
        '已启用默认 fail-fast（最大安全 posture），请先用 bin/token-purge.js 清理后重启；' +
        '若确为开发环境可设 ENV_MODE=development/NODE_ENV=development 退出 fail-fast。',
    );
    return { weak, failFast, action: 'fail' };
  }
  const purged = purgeWeakTokens();
  console.warn(`[SEC-TOKEN][WARN] 已清理 ${purged.length} 个默认/弱 token：${purged.join(', ')}`);
  return { weak: purged, failFast, action: 'purged' };
}

function readRaw() {
  return ensureStore('whitelist.json', DEFAULT_WHITELIST);
}

// 检测白名单配置中的弱/默认 token（返回命中列表，空数组表示无）
export function detectWeakTokens(cfg) {
  if (!cfg) {
    try {
      cfg = readRaw();
    } catch {
      return [];
    }
  }
  const tokens = Array.isArray(cfg.tokens) ? cfg.tokens : [];
  return tokens.filter((t) => DEFAULT_WEAK_TOKENS.has(String(t)));
}

// 清理弱/默认 token：移除命中项并写回；返回被移除的 token 列表（空=无需清理）
export function purgeWeakTokens(cfg = readRaw()) {
  const weak = detectWeakTokens(cfg);
  if (weak.length === 0) return weak;
  const weakSet = new Set(weak);
  const next = { ...cfg, tokens: (cfg.tokens || []).filter((t) => !weakSet.has(String(t))) };
  writeJSON('whitelist.json', next);
  return weak;
}

export const auth = {
  getConfig: () => {
    migrateTokensToHash();
    return readRaw();
  },
  update: (patch) => {
    if (patch && Array.isArray(patch.tokens)) {
      const bad = patch.tokens.filter((t) => !isTokenAcceptable(t));
      if (bad.length) {
        const e = new Error(`拒绝写入低熵/默认/长度不足(<${TOKEN_MIN_LEN})的 token`);
        e.code = 'WEAK_TOKEN';
        e.bad = bad;
        throw e;
      }
      // 落盘为哈希，不保存明文
      patch = {
        ...patch,
        tokens: patch.tokens.map((t) => (looksHashed(String(t)) ? String(t) : hashToken(t))),
      };
    }
    const next = { ...readRaw(), ...patch };
    writeJSON('whitelist.json', next);
    return next;
  },
  checkPublish({ ip, param }) {
    const cfg = readRaw();
    if (cfg.publishAuthMode === 'off') return { code: 0 };
    const allIps = [...(cfg.publishIps || []), ...(cfg.wangsuNodes || [])];
    const tokens = cfg.tokens || [];
    const tokenOk = (tk) => tokens.includes(tk) || tokens.includes(hashToken(tk));
    if (cfg.publishAuthMode === 'whitelist') {
      if (ipMatch(ip, allIps)) return { code: 0 };
      const token = extractToken(param);
      if (token && tokenOk(token)) return { code: 0 };
      return { code: -1, msg: `推流IP ${ip} 不在白名单` };
    }
    // token 模式
    const token = extractToken(param);
    if (token && tokenOk(token)) return { code: 0 };
    return { code: -1, msg: '无效的推流 token' };
  },
  checkPlay({ ip, param }) {
    const cfg = readRaw();
    if (cfg.playAuthMode === 'off') return { code: 0 };
    const allIps = [...(cfg.playIps || []), ...(cfg.wangsuNodes || [])];
    const tokens = cfg.tokens || [];
    const tokenOk = (tk) => tokens.includes(tk) || tokens.includes(hashToken(tk));
    if (cfg.playAuthMode === 'whitelist') {
      if (ipMatch(ip, allIps)) return { code: 0 };
      const token = extractToken(param);
      if (token && tokenOk(token)) return { code: 0 };
      return { code: -1, msg: `拉流IP ${ip} 不在白名单` };
    }
    const token = extractToken(param);
    if (token && tokenOk(token)) return { code: 0 };
    return { code: -1, msg: '无效的拉流 token' };
  },
};

function ipMatch(ip, list) {
  if (!ip || !list) return false;
  for (const rule of list) {
    if (rule === ip) return true;
    if (rule.includes('/') && cidrMatch(ip, rule)) return true;
  }
  return false;
}

function cidrMatch(ip, cidr) {
  try {
    const [base, bits] = cidr.split('/');
    const mask = ~((1 << (32 - parseInt(bits))) - 1) >>> 0;
    const ipInt = ip.split('.').reduce((acc, o) => (acc << 8) + parseInt(o)) >>> 0;
    const baseInt = base.split('.').reduce((acc, o) => (acc << 8) + parseInt(o)) >>> 0;
    return (ipInt & mask) === (baseInt & mask);
  } catch { return false; }
}

function extractToken(param) {
  if (!param) return null;
  const m = param.match(/token=([^&]+)/);
  return m ? m[1] : null;
}
