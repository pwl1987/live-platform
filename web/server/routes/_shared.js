// 路由层共享中间件与辅助（AD-6：7 个 router 共享 auth/validate 辅助，避免单文件腐化）
import multer from 'multer';
import fs from 'fs';
import { randomUUID, randomBytes } from 'crypto';
import { makeFileFilter, BACKUP_ALLOWED_EXT, getUploadConfig } from '../lib/upload-validation.js';
import { logAudit } from '../lib/audit.js';

// 会话鉴权：除 /hook/* 外需登录（hook 由 ZLM secret 校验，见 hook router）
export function auth(req, res, next) {
  if (req.session?.user) return next();
  if (req.path.startsWith('/hook/')) return next();
  res.status(401).json({ error: '未登录' });
}

// 安全删除临时文件（多次重试兜底，防进程崩溃残留垃圾文件）
export function safeUnlink(p) {
  if (!p) return;
  for (let i = 0; i < 3; i++) {
    try { fs.unlinkSync(p); return; } catch (e) { if (e.code === 'ENOENT') return; }
  }
}

// 上传审计（结构化，便于溯源攻击；不打印二进制内容）
export function auditUpload(req, info) {
  logAudit({
    user: req.session?.user?.username || req.session?.user?.role,
    role: req.session?.user?.role,
    ip: req.ip,
    method: req.method,
    path: (req.baseUrl || '') + (req.path || ''),
    body: { sec: 'upload', result: info.result, originalname: info.originalname, size: info.size, reason: info.reason || null, sub: info.sub || null, stored: info.stored || null },
    status: info.result === 'accept' ? 200 : (info.status || 400),
    duration: 0,
    ua: req.headers['user-agent'],
  });
}

// 上传拒绝文案（脱敏，不返回服务器本地路径/磁盘路径）
export function uploadDenyMessage(result) {
  switch (result.reason) {
    case 'TOO_LARGE': return '文件超过大小上限';
    case 'TOTAL_TOO_LARGE': return '超过单请求总容量上限';
    case 'DISK_FULL': return '存储水位过高，暂时拒绝上传';
    case 'EMPTY_FILE': return '文件内容为空';
    case 'EXECUTABLE': return '文件被拒绝：检测到可执行签名';
    case 'TYPE_MISMATCH': return '文件被拒绝：内容类型与后缀不符';
    default: return '文件校验失败';
  }
}

export const MEDIA_DIR = process.env.MEDIA_PATH || '/app/media';
export const uploadCfg = getUploadConfig();

// 内存存储：先校验再落盘，恶意文件永不写入磁盘（消除磁盘投毒时间窗）
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: uploadCfg.videoMax },
  fileFilter: makeFileFilter(uploadCfg.mediaExt, { allowCompoundExt: false }),
});

// 备份上传（磁盘存储，避免 5GB 备份占满内存导致 OOM）
export const backupUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = process.env.BACKUP_DIR || '/app/backups';
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const isSig = file.fieldname === 'signature';
      cb(null, `.restore-${isSig ? 'sig-' : ''}${Date.now()}-${randomUUID()}.${isSig ? 'sig' : 'tar.gz'}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'signature') return cb(null, true);
    makeFileFilter(BACKUP_ALLOWED_EXT, { allowCompoundExt: true })(req, file, cb);
  },
});

// ===== CSRF 防护（A4 / NFR-SEC-03）：double-submit cookie =====
// 语义：CSRF 仅保护"已登录用户"（未登录无身份可冒用，跳过校验）。
// 校验请求头 x-csrf-token 与 cookie lp_csrf 相等；两者均由 /api/csrf-token 端点同源签发。
export const CSRF_COOKIE = 'lp_csrf';

// 签发随机不可预测的 CSRF token（与 set-cookie 配对，实现 double-submit）
export function issueCsrfToken() {
  return randomBytes(32).toString('hex');
}

function getCookie(req, name) {
  const h = req.headers.cookie;
  if (!h) return null;
  const m = h.match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}

export function csrfProtection(enabled) {
  return (req, res, next) => {
    if (!enabled) return next();
    const m = (req.method || 'GET').toUpperCase();
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return next();
    const p = req.path;
    // 免 CSRF 路径：登录入口、token 端点、ZLM 回调（带 secret）、浏览器 CSP 报表
    if (p === '/login' || p === '/login/2fa' || p === '/csrf-token' || p === '/csp-report' || p.startsWith('/hook/') || p === '/healthz' || p === '/health') return next();
    // 未登录：无身份可冒用，跳过
    if (!req.session?.user) return next();
    const cookieTok = getCookie(req, CSRF_COOKIE);
    const headerTok = req.get('x-csrf-token');
    if (cookieTok && headerTok && cookieTok === headerTok) return next();
    return res.status(403).json({ error: 'CSRF 校验失败' });
  };
}
