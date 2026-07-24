// 直播中台 Web 控制台后端入口
import express from 'express';
import session from 'express-session';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import routes, { auth } from './routes/index.js';
import { scheduleBackups } from './lib/backup.js';
import { restoreSwitchers } from './lib/switcher-manager.js';
import { initPassword } from './lib/password.js';
import { logAudit } from './lib/audit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const CSRF_ENABLED = process.env.CSRF_ENABLED === 'true';

// 首次启动：初始化密码（自动生成或读 db）
initPassword();

// 信任代理（Docker 内 nginx/反代必须开）
app.set('trust proxy', 1);

// 安全响应头（helmet 一行搞定 CSP/HSTS/X-Frame-Options/X-Content-Type-Options）
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  // CSP：允许 inline style（Ant Design 需要）和 ws（ZLM 拉流）
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss: http: https:; frame-ancestors 'none';");
  next();
});

// 中间件
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'live-platform-secret-' + Date.now(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 24 * 60 * 60 * 1000, // 1 天
    httpOnly: true,
    sameSite: 'lax',           // CSRF 弱防护（浏览器级别）
    secure: false,             // 后端裸跑 HTTP，留 false；反代后改 true
  },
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
app.use('/api', routes);
app.use('/api/v1', routes); // 版本前缀（与 /api 等价）

// 静态文件（React 构建产物）
const CLIENT_DIST = fs.existsSync('/app/client/dist')
  ? '/app/client/dist'
  : path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  // SPA fallback: 非 /api 路由都返回 index.html
  app.get(/^\/(?!api\/).*/, (req, res) => {
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
} else {
  console.warn('[warn] React 构建产物不存在，仅运行 API 模式。请先构建前端。');
  app.get('/', (req, res) => res.json({ ok: true, msg: 'API 模式（前端未构建）', api: '/api' }));
}

// 统一 404（/api/* 未匹配的路径）
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not Found', path: req.path, requestId: req.id });
});

// 全局错误处理
app.use((err, req, res, next) => {
  console.error('[error]', err.message);
  res.status(500).json({ error: err.message || 'Internal Server Error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[live-platform] Web 控制台启动: http://0.0.0.0:${PORT}`);
  console.log(`[live-platform] ZLM: ${process.env.ZLM_HOST}:${process.env.ZLM_API_PORT}`);
  console.log(`[live-platform] 静态目录: ${CLIENT_DIST} (${fs.existsSync(CLIENT_DIST) ? '存在' : '不存在'})`);
  console.log(`[live-platform] CSRF: ${CSRF_ENABLED ? '已启用' : '未启用（依赖 SameSite=Lax）'}`);
  scheduleBackups();
  restoreSwitchers();
});