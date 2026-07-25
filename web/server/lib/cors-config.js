// CORS 白名单治理（Story 1-4 / H-03 / FR-H-03 / ARCH-AD-4）
//
// 历史问题：index.js 曾用 `cors({ origin: true, credentials: true })`，
// 该配置会把请求方 Origin 原样反射回去并放行任何来源（含凭据），
// 任意第三方站点都能以登录态跨域读取控制台 API 响应 → 数据泄露/类 CSRF 读洞。
// 现改为 env 驱动的显式白名单，默认仅同源（白名单为空）。
//
// 第二轮增强（2026-07-25）：生产禁用 ALLOW_ALL、安全泛域名、拦截 IP/内网/畸形头、
// 预检缓存、拒绝日志限流、集群一致性指纹。每个 build 实例自包含，并发安全。

import net from 'node:net';
import crypto from 'node:crypto';

const LOG_TAG = '[SEC-CORS]';
const MAX_ORIGIN_LEN = 2048;
const DENY_LOG_INTERVAL_MS = 60_000; // 同 Origin 拒绝日志最小间隔（防日志洪泛）

// 单实例应用启动时仅 build 一次，全局 state 仅用于运行时 getCorsStats 快照
const state = {
  exact: new Set(),
  wildcards: [],
  allowAll: false,
  summary: 'UNKNOWN',
  fingerprint: '',
};

function isProduction() {
  return process.env.ENV_MODE === 'production';
}

// 控制字符（CRLF/Tab 等）检测，防响应头拆分/注入
function hasControlChars(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

// 裸主机名是否为合法域名（非 IP、含点、字符受限、长度受限）
function isDomainName(host) {
  if (!host || host.length > 253) return false;
  if (net.isIP(host) !== 0) return false; // 拒绝纯 IP 写进白名单（防内网横向）
  if (!host.includes('.')) return false;
  return /^[a-zA-Z0-9.-]+$/.test(host);
}

// 解析 CORS_ORIGINS（逗号分隔，去空白、去引号、过滤空项）
export function parseCorsOrigins(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter((s) => s.length > 0);
}

// 校验传入的 Origin 头是否“形态合法”（不含凭据外泄之外的额外风险）
// 仅接受完整 http(s) origin：无 path 之外的片段、无 query/hash、非 IP 字面量、长度受限
export function isWellFormedOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > MAX_ORIGIN_LEN) return false;
  if (hasControlChars(origin)) return false; // CRLF/注入
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.pathname !== '/') return false;
    if (u.search || u.hash) return false; // 拒绝携带 query/fragment 的畸形 Origin
    const host = u.hostname;
    if (net.isIP(host) !== 0) return false; // 拒绝 IP 字面量 Origin
    if (host !== 'localhost' && !host.includes('.')) return false;
    return true;
  } catch {
    return false;
  }
}

// 分类白名单条目：exact / wildcard / invalid
export function classifyCorsEntry(entry) {
  if (!entry || typeof entry !== 'string') return { type: 'invalid' };
  if (entry === '*') return { type: 'invalid', reason: '全局通配 * 被禁止' };
  if (entry.startsWith('*.')) {
    const base = entry.slice(2);
    if (base.includes('*')) return { type: 'invalid', reason: '多重通配被禁止' };
    if (!base.includes('.')) return { type: 'invalid', reason: 'TLD 级通配（如 *.com）被禁止' };
    if (!isDomainName(base)) return { type: 'invalid', reason: '泛域名 base 非合法域名或含 IP' };
    return { type: 'wildcard', base };
  }
  if (!isWellFormedOrigin(entry)) return { type: 'invalid', reason: '非完整 http(s) origin 或含 IP/畸形' };
  return { type: 'exact', value: entry };
}

// 构建 express `cors()` 选项；附带 `summary`/`getStats` 供启动日志与可观测（cors 忽略多余字段）
export function buildCorsOptions() {
  const allowAll = process.env.CORS_ALLOW_ALL === 'true';
  const rawOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);

  // 本构建实例自包含规则（不依赖全局 state，并发安全）
  const exact = new Set();
  const wildcards = [];
  const invalid = [];

  for (const e of rawOrigins) {
    const c = classifyCorsEntry(e);
    if (c.type === 'exact') exact.add(c.value);
    else if (c.type === 'wildcard') wildcards.push(c.base);
    else invalid.push(`${e}（${c.reason}）`);
  }
  if (invalid.length > 0) {
    console.warn(`${LOG_TAG}[WARN] 以下 CORS 来源非法（已忽略）：${invalid.join('; ')}`);
  }

  // 生产环境严禁放开全跨域（原反射任意来源漏洞）；误开直接启动失败
  if (allowAll && isProduction()) {
    throw new Error('生产环境禁止 CORS_ALLOW_ALL=true（恢复任意来源反射漏洞）。请改用 CORS_ORIGINS 显式白名单。');
  }

  const allowed = [...exact, ...wildcards.map((b) => `*.${b}`)].sort();
  const fingerprint = crypto
    .createHash('sha256')
    .update(allowed.join('|') + '|allowAll=' + allowAll)
    .digest('hex')
    .slice(0, 12);

  let summary;
  if (allowAll) {
    console.warn(`${LOG_TAG}[WARN] CORS_ALLOW_ALL=true 已启用：将反射任意来源（含凭据）。仅限非生产临时调试。`);
    summary = 'ALLOW_ALL';
  } else if (allowed.length === 0) {
    console.log(`${LOG_TAG}[INFO] 未配置 CORS_ORIGINS，默认仅允许同源请求（跨域站点将被拒绝）`);
    summary = 'SAME_ORIGIN_ONLY';
  } else {
    console.log(`${LOG_TAG}[INFO] CORS 白名单生效，允许 ${allowed.length} 个来源：${allowed.join(', ')}`);
    summary = `WHITELIST(${allowed.length})`;
  }

  // 同步全局 state（单实例运行时供 getCorsStats 使用）
  state.exact = exact;
  state.wildcards = wildcards;
  state.allowAll = allowAll;
  state.summary = summary;
  state.fingerprint = fingerprint;

  // 拒绝日志限流（同 Origin 每分钟至多一条汇总）
  const denyLog = new Map();
  const counters = { allowedTotal: 0, deniedTotal: 0 };

  const match = (origin) => {
    if (!isWellFormedOrigin(origin)) return false;
    if (exact.has(origin)) return true;
    for (const base of wildcards) {
      const suffix = '.' + base;
      if (origin.length > suffix.length && origin.endsWith(suffix)) return true;
    }
    return false;
  };

  return {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true); // 同源或非浏览器请求（curl/Postman）
      if (allowAll) return cb(null, true);
      if (match(origin)) {
        counters.allowedTotal += 1;
        return cb(null, true);
      }
      counters.deniedTotal += 1;
      const now = Date.now();
      const rec = denyLog.get(origin);
      if (!rec) {
        denyLog.set(origin, { lastLogged: now, count: 1 });
        console.warn(`${LOG_TAG}[DENY] 拒绝非白名单跨域来源: ${origin}`);
      } else {
        rec.count += 1;
        if (now - rec.lastLogged >= DENY_LOG_INTERVAL_MS) {
          console.warn(`${LOG_TAG}[DENY] 拒绝非白名单跨域来源(${rec.count} 次/分钟): ${origin}`);
          rec.lastLogged = now;
          rec.count = 0;
        }
        if (denyLog.size > 500) denyLog.clear(); // 防海量不同 origin 撑爆 Map
      }
      return cb(null, false); // 不反射 ACAO，浏览器阻止 JS 读取响应
    },
    getStats: () => ({
      mode: summary,
      whitelistCount: allowed.length,
      allowAll,
      allowedTotal: counters.allowedTotal,
      deniedTotal: counters.deniedTotal,
      fingerprint,
    }),
    credentials: true,
    maxAge: 86400, // 预检缓存 1 天，减少重复 OPTIONS
    summary,
  };
}

// 进程内观测指标 + 集群一致性指纹（供 monitor/健康检查接入，Story 2-4）
export function getCorsStats() {
  return {
    mode: state.summary,
    whitelistCount: state.exact.size + state.wildcards.length,
    allowAll: state.allowAll,
    fingerprint: state.fingerprint,
  };
}
