// 安全响应头配置（Story 1-5 · helmet + CSP 收紧 + Cookie secure，含第二轮增强）
//
// 历史问题：index.js 曾手搓响应头且 CSP 的 script-src 含 'unsafe-inline'，允许内联脚本执行。
// 现由 helmet 统一接管，script-src 收紧为 'self'，并补齐 Cookie SameSite/Secure、跨域隔离头、
// CSP 上报与预编译缓存。
//
// 本模块只产出「纯配置 / 纯函数 / 中间件工厂」，不依赖 helmet 运行时，便于单测。

import { createHash } from 'node:crypto';

// ===== CSP 指令（env 可微调 connect-src / media-src 白名单、report-uri） =====
export function buildCspDirectives() {
  const connectAllow = (process.env.CSP_CONNECT_ALLOW_LIST || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const connectSrc = connectAllow.length
    ? ["'self'", ...connectAllow]
    : ["'self'", 'ws:', 'wss:', 'http:', 'https:']; // 默认放开：浏览器直连 ZLM 拉流需跨域 fetch

  // 媒体/图片跨域白名单：播放器直连 ZLM 拉流（HLS/FLV/TS，端口 ZLM_HTTP_PORT）与快照图片
  // 来自与控制台页面（端口 3000）不同的源，必须放开 media-src / img-src，否则被 CSP 拦截
  // 导致预览 404 / 黑屏。默认放开 http:/https:（与 connect-src 默认一致，浏览器直连 ZLM 必需）；
  // 可用 CSP_MEDIA_ALLOW_LIST 收紧为具体源（如 http://10.30.50.71:8092）以减小暴露面。
  const mediaAllow = (process.env.CSP_MEDIA_ALLOW_LIST || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const mediaSrc = mediaAllow.length
    ? ["'self'", 'blob:', ...mediaAllow]
    : ["'self'", 'blob:', 'http:', 'https:'];
  const imgSrc = mediaAllow.length
    ? ["'self'", 'data:', 'blob:', ...mediaAllow]
    : ["'self'", 'data:', 'blob:', 'http:', 'https:'];

  const dirs = {
    'default-src': ["'self'"],
    'img-src': imgSrc,
    'media-src': mediaSrc,
    // style-src 保留 'unsafe-inline'：AntD 5 CSS-in-JS 运行时注入必需（nonce 迁移见 ledger R-14）
    'style-src': ["'self'", "'unsafe-inline'"],
    'script-src': ["'self'"], // 无 inline → XSS 主防护
    'connect-src': connectSrc,
    'frame-ancestors': ["'none'"], // 点击劫持
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'worker-src': ["'self'", 'blob:'],
  };
  if (process.env.CSP_REPORT_URI) dirs['report-uri'] = [process.env.CSP_REPORT_URI];
  return dirs;
}

// 序列化为响应头字符串（指令顺序稳定，便于指纹与缓存）
export function buildCspString() {
  return Object.entries(buildCspDirectives())
    .map(([k, v]) => `${k} ${v.join(' ')}`)
    .join('; ');
}

// 头名：report-only 灰度模式（仅上报不阻断）或强制拦截
export function getCspHeaderName() {
  return process.env.CSP_REPORT_ONLY === 'true'
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';
}

// 一致性指纹（集群多实例策略比对，供 monitor/健康检查，Story 2-4）
export function getCspFingerprint() {
  return createHash('sha256').update(buildCspString()).digest('hex').slice(0, 12);
}

// helmet 选项（CSP 由本模块手动缓存下发，便于预编译 + report-only 切换）
export function buildHelmetOptions() {
  return {
    contentSecurityPolicy: false, // 关闭 helmet 内置 CSP，改由下方中间件按缓存字符串下发
    hsts: false, // 关闭 helmet 内置 HSTS，改由下方中间件按 req.secure 自适应下发
    frameguard: { action: 'deny' }, // 点击劫持（CSP frame-ancestors 之外再加固一层）
    referrerPolicy: { policy: 'no-referrer' },
    permissionsPolicy: {
      camera: [],
      microphone: [],
      geolocation: [],
      usb: [],
      serial: [],
      payment: [],
      autoplay: [],
      'clipboard-write': [],
      'clipboard-read': [],
      accelerometer: [],
      gyroscope: [],
      magnetometer: [],
      battery: [],
    },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    // 显式关闭 helmet 默认开启的 COOP：HTTP/不可信源（如 http://IP:port）下浏览器会忽略并警告。
    // 改由 index.js 仅在 HTTPS（req.secure）时按响应中间件下发，与 HSTS 策略一致。
    crossOriginOpenerPolicy: false,
    // COEP require-corp 默认关闭：会拦截无 CORP 头的跨域 ZLM 媒体/图片，破坏播放（见 ledger R-15）
    crossOriginEmbedderPolicy: process.env.COEP_ENABLE === 'true' ? { policy: 'require-corp' } : false,
  };
}

// ===== Cookie 安全 =====
export function resolveCookieSameSite() {
  const v = (process.env.COOKIE_SAMESITE || '').toLowerCase();
  if (v === 'strict' || v === 'lax' || v === 'none') return v;
  return 'lax'; // 默认 Lax：CSRF 基础防护且兼容同站点跳转
}

export function resolveCookieSecure() {
  if (process.env.COOKIE_FORCE_SECURE === 'true') return true; // 全局强制开关，无视协议
  const v = process.env.COOKIE_SECURE;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return 'auto'; // 依赖 trust proxy + X-Forwarded-Proto
}

// 集中产出 express-session 的 cookie 配置（HttpOnly 强制 true，禁止 JS 读会话）
export function buildSessionCookie() {
  return {
    maxAge: 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: resolveCookieSameSite(),
    secure: resolveCookieSecure(),
  };
}

// 生产环境且未强制 Secure 的告警（依赖反向代理透传 X-Forwarded-Proto）
export function cookieSecureProdWarning() {
  const isProd = process.env.ENV_MODE === 'production';
  if (!isProd) return null;
  if (resolveCookieSecure() === true) return null;
  return (
    '[SEC-COOKIE][WARN] 生产环境建议启用 HTTPS 并设置 COOKIE_FORCE_SECURE=true' +
    '（或 COOKIE_SECURE=true / 确保反向代理透传 X-Forwarded-Proto），否则会话 Cookie 不携带 Secure，存在被中间人窃取风险'
  );
}

// HSTS 字符串（仅 HTTPS 下由中间件下发；max-age 可配，支持 preload）
export function getHstsString() {
  const maxAge = parseInt(process.env.HSTS_MAX_AGE || '31536000', 10) || 31536000;
  const preload = process.env.HSTS_PRELOAD === 'true' ? '; preload' : '';
  return `max-age=${maxAge}; includeSubDomains${preload}`;
}

// 启动横幅：安全态势摘要
export function getSecurityPosture() {
  const coep = process.env.COEP_ENABLE === 'true' ? 'require-corp' : 'off';
  return (
    `CSP=${process.env.CSP_REPORT_ONLY === 'true' ? 'report-only' : 'enforced'}` +
    ` | Cookie=${resolveCookieSameSite()}/${resolveCookieSecure()}` +
    ` | HSTS=${getHstsString().split(';')[0]}` +
    ` | COEP=${coep}` +
    ` | fingerprint=${getCspFingerprint()}`
  );
}

// CSP 违规上报处理器（浏览器 report-uri 回调；公开，无需登录）
// 同 IP 每分钟至多 maxPerMinute 条进入日志，超额静默丢弃，防日志洪泛
export function createCspReportHandler({ maxPerMinute = 20 } = {}) {
  const buckets = new Map();
  return (req, res) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    let b = buckets.get(ip);
    if (!b || now > b.resetAt) {
      b = { count: 1, resetAt: now + 60000 };
      buckets.set(ip, b);
    } else {
      b.count += 1;
    }
    if (b.count > maxPerMinute) return res.status(204).end();
    const body = req.body || {};
    const report = body['csp-report'] || (Array.isArray(body) ? body[0] : null);
    const blocked = report && (report['blocked-uri'] || report.blockedURI);
    const doc = report && (report['document-uri'] || report.documentURI);
    console.warn(
      `[SEC-CSP][REPORT] ip=${ip} blocked=${blocked || '?'} doc=${doc || '?'}` +
        ` disposition=${process.env.CSP_REPORT_ONLY === 'true' ? 'report-only' : 'enforce'}`,
    );
    res.status(204).end();
  };
}
