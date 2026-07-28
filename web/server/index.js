// 直播中台 Web 控制台后端入口
import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { fileURLToPath } from 'url';
import routes from './routes/index.js';
import { auth, csrfProtection, CSRF_COOKIE, issueCsrfToken, MEDIA_DIR } from './routes/_shared.js';
import pinoHttp from 'pino-http';
import { logger } from './lib/logger.js';
import { installGracefulShutdown } from './lib/graceful-shutdown.js';
import { scheduleBackups } from './lib/backup.js';
import { restoreSwitchers, restoreRooms, startReconcileLoop, reconcile } from './lib/room-manager.js';
import { initPassword } from './lib/password.js';
import { getSessionSecret } from './lib/session-secret.js';
import { buildCorsOptions } from './lib/cors-config.js';
import {
  buildHelmetOptions,
  buildCspString,
  getCspHeaderName,
  getHstsString,
  buildSessionCookie,
  getSecurityPosture,
  cookieSecureProdWarning,
  createCspReportHandler,
} from './lib/security-headers.js';
import { logAudit } from './lib/audit.js';
import { requestIdMiddleware, errorEnvelope, httpStatusFromError } from './lib/error-envelope.js';
import { scheduleUploadHygiene } from './lib/upload-hygiene.js';
import { startRestoreTempReaper } from './lib/backup-restore.js';
import { getExt, getUploadConfig } from './lib/upload-validation.js';
import { applyHlsTuning } from './lib/hls-tuning.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const CSRF_ENABLED = process.env.CSRF_ENABLED !== 'false'; // A4：默认启用，CSRF_ENABLED=false 才禁用（逃生阀）

// 首次启动：初始化密码（自动生成或读 db）
initPassword();

// 安全启动自检：检测并清理/拦截默认/弱 token（1-7 路径穿越与 token 清理 hardening）
// 生产环境(TOKEN_WEAK_FAIL_FAST)发现弱 token 直接拒绝启动；非生产则清理并告警
// 明文 token 落盘前统一哈希，杜绝配置文件泄露即被盗
try {
  const { enforceWeakTokens, migrateTokensToHash } = await import('./lib/auth-manager.js');
  const r = enforceWeakTokens();
  if (r.action === 'fail') {
    logger.error('[SEC-TOKEN][FATAL] 因存在默认/弱 token 拒绝启动');
    process.exit(1);
  }
  migrateTokensToHash();
} catch (e) {
  logger.error({ err: e.message }, '[SEC-TOKEN][WARN] 弱 token 自检跳过');
}

// 存储层启动自检（Story 1.3）：SQLite 完整性校验 + .bak 回退 + 旧版 JSON 自动迁移。
// json 后端为无操作；sqlite 不可恢复损坏时抛错，这里 fail-fast 退出，避免带病运行。
try {
  const { initStore, storeDriver } = await import('./lib/store.js');
  const r = initStore();
  logger.info(`[store] 启动自检完成: driver=${storeDriver} migrated=${r && r.migrated != null ? r.migrated : 0}`);
} catch (e) {
  logger.error({ err: e.message }, '[store][FATAL] 存储层启动自检失败');
  process.exit(1);
}

// 信任代理（Docker 内 nginx/反代必须开；Cookie secure='auto' 依赖 req.secure）
app.set('trust proxy', 1);

// 请求 ID（审计/错误溯源；修复审计日志 req.id 长期为 undefined）
app.use(requestIdMiddleware);
// 结构化访问日志（pino-http，复用 req.id 关联请求链路；敏感头经 logger redact 脱敏）
// customProps 把 reqId 注入每条请求日志（AC: 每条日志含 requestId，便于链路关联）
app.use(pinoHttp({
  logger,
  genReqId: (req) => req.id,
  customProps: (req) => ({ reqId: req.id }),
}));

// 安全响应头：helmet 接管除 CSP 外的防护头（X-Frame-Options/X-Content-Type-Options/Referrer/Permissions/COOP/COEP）
app.use(helmet(buildHelmetOptions()));
// CSP 预编译字符串（启动期生成一次，请求期零拼接）+ HSTS 自适应（仅 HTTPS 下发）
const cspString = buildCspString();
const cspHeader = getCspHeaderName();
const hstsString = getHstsString();
app.use((req, res, next) => {
  res.setHeader(cspHeader, cspString);
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', hstsString);
    // COOP 仅在 HTTPS 可信源下发，避免 HTTP/IP 访问时浏览器忽略并警告 cross-origin-opener-policy
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  }
  next();
});

// CSP 违规上报（浏览器 report-uri 回调；公开，无需登录；限流防日志洪泛）
app.post('/api/csp-report', express.json({ type: () => true, limit: '4kb' }), createCspReportHandler());


// 中间件（CORS 白名单：默认仅同源，杜绝 origin:true 反射任意域）
// 生产环境若误开 CORS_ALLOW_ALL=true 会抛错并终止启动（防恢复任意来源反射漏洞）
let corsOptions;
try {
  corsOptions = buildCorsOptions();
} catch (e) {
  logger.error(`[SEC-CORS][FATAL] ${e.message}`);
  process.exit(1);
}
app.use(cors(corsOptions));
// 请求体上限收紧（JSON / urlencoded 独立开关；默认 1mb，防大请求耗尽资源）：
// 备份导入为 multipart（multer 独立 5GB 上限，不受此限）。超大普通请求返回 413 信封。
const bodyJsonLimit = process.env.BODY_LIMIT_JSON || process.env.BODY_LIMIT || '1mb';
const bodyUrlLimit = process.env.BODY_LIMIT_URLENCODED || process.env.BODY_LIMIT || '1mb';
app.use(express.json({ limit: bodyJsonLimit }));
app.use(express.urlencoded({ extended: true, limit: bodyUrlLimit }));
app.use(cookieParser()); // 解析 Cookie，供 CSRF double-submit 读取 lp_csrf
// 加载会话密钥：严格模式下弱密钥/缺失会抛错并终止启动（防止可预测签名密钥）
let sessionSecret;
try {
  sessionSecret = getSessionSecret();
} catch (e) {
  logger.error(`[SEC-SESSION-SECRET][FATAL] ${e.message}`);
  process.exit(1);
}
app.use(session({
  secret: sessionSecret, // 强制随机 + 持久化，杜绝可预测的 Date.now() 兜底
  resave: false,
  saveUninitialized: false,
  cookie: buildSessionCookie(), // HttpOnly 强制 true；sameSite/secure 自适应（security-headers.js）
}));

// 审计日志中间件（写操作 + 关键读）
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const m = req.method;
    const isWrite = m === 'POST' || m === 'PUT' || m === 'DELETE' || m === 'PATCH';
    const isKey = isWrite || req.path.startsWith('/api/me');
    if (!isKey) return;
    // 不记录密码、token 字段
    const body = req.body && typeof req.body === 'object' ? { ...req.body } : null;
    if (body) {
      ['password', 'newPassword', 'token', 'secret'].forEach((k) => { if (k in body) body[k] = '***'; });
    }
    logAudit({
      user: req.session?.user?.role,
      role: req.session?.user?.role,
      ip: req.ip,
      method: m,
      path: req.originalUrl,
      body,
      status: res.statusCode,
      duration: Date.now() - start,
      ua: req.headers['user-agent'],
    });
  });
  next();
});

// API 路由
// A4 CSRF：在 /api 与 /api/v1 下对"已认证非安全请求"校验 double-submit token
app.use(['/api', '/api/v1'], csrfProtection(CSRF_ENABLED));
app.use('/api', routes);
app.use('/api/v1', routes); // 版本前缀（与 /api 等价）

// 素材静态服务（B4）：GET /media 列表返回 /media/<sub>/<file> 路径，需有对应静态路由才能取用。
// 仅放行媒体白名单扩展名（其余 403），禁止目录列表(index:false)，缺失文件 404(fallthrough:false)
// 而非落入 SPA fallback 返回 index.html；nosniff + inline 防 MIME 嗅探 / 反射 XSS。
const MEDIA_ALLOWED_EXT = getUploadConfig().mediaExt;
const mediaStatic = express.static(MEDIA_DIR, {
  index: false,
  fallthrough: false,
  maxAge: '1h',
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
  },
});
app.use('/media', (req, res, next) => {
  const ext = getExt(req.path);
  if (ext && MEDIA_ALLOWED_EXT.has(ext)) return next();
  return res.status(403).json({ error: '不允许的媒体类型' });
}, mediaStatic);

// CSRF token 端点（需登录）：签发 token 并通过 cookie 下发，前端写请求携带同名头
app.get('/api/csrf-token', auth, (req, res) => {
  const t = issueCsrfToken();
  res.cookie(CSRF_COOKIE, t, { path: '/api', sameSite: 'lax', httpOnly: false });
  res.json({ token: t });
});

// 静态文件（React 构建产物）
const CLIENT_DIST = fs.existsSync('/app/client/dist')
  ? '/app/client/dist'
  : path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  // SPA fallback: 非 /api 且非 /media 路由都返回 index.html（/media 已由上方静态路由处理）
  // 加固（建议.md P0-9）：含 . 的路径（如 /.git/HEAD、/.env、config.ini）本应由静态资源命中；
  // 若 fallthrough 到此说明资源不存在，禁止作为 SPA 路由返回 index.html(200)，避免敏感文件探测被掩盖。
  // 业务路由走 HashRouter，路径恒为 /（路由在 hash 片段），不会落入此分支。
  app.get(/^\/(?!api\/|media\/).*/, (req, res) => {
    if (req.path.includes('.') && req.path !== '/index.html') return res.status(404).end();
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
} else {
  logger.warn('[warn] React 构建产物不存在，仅运行 API 模式。请先构建前端。');
  app.get('/', (req, res) => res.json({ ok: true, msg: 'API 模式（前端未构建）', api: '/api' }));
}

// 统一 404（/api/* 未匹配的路径）
app.use('/api', (req, res) => {
  res.status(404).json(errorEnvelope(404, 'Not Found', req));
});

// 全局错误处理（body 超限 413 / multer 错误 / 未捕获异常 → 统一信封）
app.use((err, req, res, _next) => {
  const status = httpStatusFromError(err);
  logger.error({ status, method: req.method, url: req.originalUrl, err: err.message }, '[http-error]');
  res.status(status).json(errorEnvelope(status, err.message || 'Internal Server Error', req));
});

// 请求头总大小上限（防超大 Header 触发内存溢出；默认 16KB 与 Node 默认值对齐，可收紧）
const MAX_HEADER_SIZE = parseInt(process.env.MAX_HEADER_SIZE || '16384', 10);
const server = http.createServer({ maxHeaderSize: MAX_HEADER_SIZE }, app);
server.listen(PORT, '0.0.0.0', () => {
  logger.info(`[live-platform] Web 控制台启动: http://0.0.0.0:${PORT}`);
  logger.info(`[live-platform] ZLM: ${process.env.ZLM_HOST}:${process.env.ZLM_API_PORT}`);
  logger.info(`[live-platform] 静态目录: ${CLIENT_DIST} (${fs.existsSync(CLIENT_DIST) ? '存在' : '不存在'})`);
  logger.info(`[live-platform] CSRF: ${CSRF_ENABLED ? '已启用' : '未启用（依赖 SameSite=Lax）'}`);
  logger.info(`[live-platform] CORS 策略: ${corsOptions.summary || 'UNKNOWN'}`);
  logger.info(`[live-platform] 安全态势: ${getSecurityPosture()}`);
  logger.info(`[live-platform] Body 上限: JSON=${bodyJsonLimit} urlencoded=${bodyUrlLimit} | Header=${MAX_HEADER_SIZE}B`);
  const cookieWarn = cookieSecureProdWarning();
  if (cookieWarn) logger.warn(cookieWarn);
  scheduleBackups();
  restoreSwitchers();
  restoreRooms().catch((e) => console.error('[startup] restoreRooms 失败（不影响启动）:', e)); // Story 4.1：web 重启恢复房间状态机并 adopt-aware 续播（须在 initStore 之后）
  startReconcileLoop(); // Story 4.2：启动后周期对账（默认 30s，幂等；RECONCILE_INTERVAL_MS / RECONCILE_AGGRESSIVE_CLEANUP 可调）
  reconcile().catch((e) => console.error('[reconcile] 启动立即对账失败（留待周期对账）:', e.message)); // AC-4a：启动即对账一次（R3 重入保护防叠加）
  scheduleUploadHygiene(); // 磁盘卫生：周期性清理残留临时文件
  startRestoreTempReaper(); // 清理残留解压临时目录，防止 inode/磁盘耗尽
  applyHlsTuning(); // Story 3-2：HLS 快速起播，best-effort 应用 HLS_* 旋钮到 ZLM（非阻塞）
  // 优雅关闭：SIGTERM/SIGINT 时停收新请求→排空在途→清理本实例 lp-* 容器（Epic 2 / 2-3）
  installGracefulShutdown({
    server,
    logger,
    timeoutMs: parseInt(process.env.SHUTDOWN_TIMEOUT_MS || '15000', 10),
  });
});
