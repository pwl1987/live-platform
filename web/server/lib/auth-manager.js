// 鉴权管理 - 白名单（推流IP）+ token + 网宿CDN节点
// 被 hook-handler 调用，在 on_publish/on_play 时校验
import { ensureStore, readJSON, writeJSON } from './store.js';

const DEFAULT_WHITELIST = {
  publishIps: ['127.0.0.1', '::1'], // 允许推流的 IP/CIDR
  playIps: [],                      // 允许拉流的 IP（空=全部允许）
  tokens: [],                       // 允许的 token（URL ?token=xxx）
  wangsuNodes: [],                  // 网宿CDN节点IP段
  publishAuthMode: 'off',           // off=不鉴权, whitelist=白名单, token=token模式
  playAuthMode: 'off',
};

function readRaw() {
  return ensureStore('whitelist.json', DEFAULT_WHITELIST);
}

export const auth = {
  getConfig: () => readRaw(),
  update: (patch) => {
    const next = { ...readRaw(), ...patch };
    writeJSON('whitelist.json', next);
    return next;
  },
  checkPublish({ ip, param }) {
    const cfg = readRaw();
    if (cfg.publishAuthMode === 'off') return { code: 0 };
    const allIps = [...(cfg.publishIps || []), ...(cfg.wangsuNodes || [])];
    if (cfg.publishAuthMode === 'whitelist') {
      if (ipMatch(ip, allIps)) return { code: 0 };
      const token = extractToken(param);
      if (token && (cfg.tokens || []).includes(token)) return { code: 0 };
      return { code: -1, msg: `推流IP ${ip} 不在白名单` };
    }
    // token 模式
    const token = extractToken(param);
    if (token && (cfg.tokens || []).includes(token)) return { code: 0 };
    return { code: -1, msg: '无效的推流 token' };
  },
  checkPlay({ ip, param }) {
    const cfg = readRaw();
    if (cfg.playAuthMode === 'off') return { code: 0 };
    const allIps = [...(cfg.playIps || []), ...(cfg.wangsuNodes || [])];
    if (cfg.playAuthMode === 'whitelist') {
      if (ipMatch(ip, allIps)) return { code: 0 };
      const token = extractToken(param);
      if (token && (cfg.tokens || []).includes(token)) return { code: 0 };
      return { code: -1, msg: `拉流IP ${ip} 不在白名单` };
    }
    const token = extractToken(param);
    if (token && (cfg.tokens || []).includes(token)) return { code: 0 };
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
