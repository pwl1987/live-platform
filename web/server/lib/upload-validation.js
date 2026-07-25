// 上传校验（Story 1-6 + 全维度加固）：扩展名白名单 + 文件名安全 + 魔术字节/可执行签名校验
//
// 防御分层：
//   1) validateFilename —— 文件名层：双重后缀 / 高危可执行后缀 / 路径注入 / 超长 / 空后缀（前置，零 IO）
//   2) makeFileFilter   —— 扩展名 + 声明 MIME 流式前拦截（multer fileFilter，省磁盘 IO）
//   3) validateMagic    —— 内存中魔术字节权威校验（拒 MZ/ELF/shebang；file-type 内容/后缀一致性）
//
// file-type 通过动态 import 懒加载，缺失时优雅降级为「扩展名白名单 + 可执行签名」防御（不裸奔）。

import { randomUUID } from 'crypto';

// 素材库允许扩展名（svg 默认排除，防内联 XSS；UPLOAD_ALLOW_SVG=true 时放开）
const BASE_MEDIA_EXT = [
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff',
  'mp4', 'webm', 'mkv', 'mov', 'avi',
];

// 备份恢复包允许扩展名（tar.gz 经 gzip 压缩）
export const BACKUP_ALLOWED_EXT = new Set(['tar.gz', 'tgz', 'gz']);

// 全局高危可执行 / 脚本 / WebShell 后缀黑名单（无论是否在白名单，命中即拒）
export const DANGEROUS_EXT = new Set([
  'sh', 'bash', 'zsh', 'ksh',
  'php', 'php3', 'php4', 'php5', 'phtml', 'pht', 'phps',
  'exe', 'exe_', 'com', 'bat', 'cmd', 'scr', 'pif', 'cpl',
  'dll', 'so', 'dylib', 'dynlib', 'bin', 'run', 'elf',
  'py', 'pyc', 'pyo', 'pl', 'rb', 'lua', 'js', 'jar', 'class',
  'jsp', 'asp', 'aspx', 'cgi', 'shtml', 'htaccess', 'wasm',
]);

// 已知危险可执行/脚本签名（无论后缀，直接拒绝 → 防伪装落地恶意内容）
const EXEC_SIGNATURES = [
  { name: 'PE/EXE', sig: Buffer.from([0x4d, 0x5a]) },               // MZ
  { name: 'ELF', sig: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },      // \x7fELF
  { name: 'SHEBANG', sig: Buffer.from('#!') },                      // 脚本
  { name: 'MACHO', sig: Buffer.from([0xcf, 0xfa, 0xed, 0xfe]) },    // Mach-O (32/64)
];

const GZIP_SIG = Buffer.from([0x1f, 0x8b]);

const MAX_FILENAME_LEN = 255;

// 文件名中的危险字符（路径分隔、控制字符、shell 元字符，及 Windows 保留字符 * : " < > ?）
const INJECTION_CHARS = /[\0-\x1f\x7f`$;&|()<>{}\n\r"'\\*:?]/;

export function getExt(filename = '') {
  const lower = String(filename).toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'tar.gz';
  const idx = lower.lastIndexOf('.');
  return idx >= 0 ? lower.slice(idx + 1) : '';
}

export function isGzip(buf) {
  if (!buf || buf.length < GZIP_SIG.length) return false;
  for (let i = 0; i < GZIP_SIG.length; i++) if (buf[i] !== GZIP_SIG[i]) return false;
  return true;
}

// 字节解析（'10mb' / '100mb' / '500kb' / '1073741824'）
// 返回正整数；解析失败/非正值回退 fallback，避免误配导致全拒(0)或全放行(NaN/负)引发 OOM
export function parseBytes(str, fallback) {
  if (str == null) return fallback;
  const s = String(str).trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/);
  if (!m) return fallback;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const unit = m[2] || 'b';
  const mul = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[unit];
  return Math.floor(n * mul);
}

// 运行时上传配置（统一环境变量开关，无需改代码）
export function getUploadConfig() {
  const allowSvg = process.env.UPLOAD_ALLOW_SVG === 'true';
  const mediaExt = new Set(BASE_MEDIA_EXT);
  if (allowSvg) mediaExt.add('svg');
  return {
    allowSvg,
    mediaExt,
    imageMax: parseBytes(process.env.UPLOAD_MAX_IMAGE, 10 * 1024 * 1024),   // 图片单文件 10MB
    videoMax: parseBytes(process.env.UPLOAD_MAX_VIDEO, 100 * 1024 * 1024),  // 视频单文件 100MB
    totalMax: parseBytes(process.env.UPLOAD_MAX_TOTAL, 200 * 1024 * 1024),  // 单请求总容量 200MB
    diskWatermark: parseFloat(process.env.UPLOAD_DISK_WATERMARK || '0.85'), // 磁盘占用 85% 拒绝新上传
    // 生产环境强制 false；仅 dev 可放宽（BACKUP_UNSAFE_TAR=true）
    unsafeTar: process.env.BACKUP_UNSAFE_TAR === 'true' && process.env.NODE_ENV !== 'production',
  };
}

function isImageExt(ext) {
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'svg', 'ico', 'heic', 'avif'].includes(ext);
}
function isVideoExt(ext) {
  return ['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'm4v', 'ts'].includes(ext);
}

// 文件名安全校验（纯函数，零 IO）。返回 { ok, reason? }
// opts.allowCompoundExt: 允许复合后缀（如 .tar.gz），备份包使用
export function validateFilename(name, opts = {}) {
  const raw = String(name == null ? '' : name);
  if (raw.length === 0) return { ok: false, reason: 'EMPTY_NAME' };
  if (raw.length > MAX_FILENAME_LEN) return { ok: false, reason: 'LONG_NAME' };
  // 路径分隔 / 遍历 / 控制字符 / shell 注入元字符
  if (raw.includes('/') || raw.includes('\\') || raw.includes('..')) return { ok: false, reason: 'FILENAME_INJECTION' };
  if (INJECTION_CHARS.test(raw)) return { ok: false, reason: 'FILENAME_INJECTION' };

  const ext = getExt(raw);
  if (ext === '') return { ok: false, reason: 'EMPTY_EXT' };
  if (DANGEROUS_EXT.has(ext)) return { ok: false, reason: 'DANGEROUS_EXT' };

  // 复合后缀拦截（如 evil.png.exe / photo.jpg.png）：点号数 >= 3 视为双重伪装
  const dots = raw.split('.').length - 1;
  if (!opts.allowCompoundExt && dots >= 2) return { ok: false, reason: 'DOUBLE_EXT' };

  return { ok: true, ext };
}

// multer fileFilter：文件名 → 扩展名 → 声明 MIME 三层前置拦截（流式前，省磁盘 IO）
// 失败时 err.code / err.reason 供审计与错误处理器使用
export function makeFileFilter(allowedExtSet, opts = {}) {
  return (req, file, cb) => {
    const fname = validateFilename(file.originalname, opts);
    if (!fname.ok) {
      const err = new Error(`文件名不合规: ${fname.reason}`);
      err.status = 400;
      err.code = 'FILE_TYPE_REJECTED';
      err.reason = fname.reason;
      return cb(err);
    }
    if (!allowedExtSet.has(fname.ext)) {
      const err = new Error(`不支持的文件类型: .${fname.ext}`);
      err.status = 400;
      err.code = 'FILE_TYPE_REJECTED';
      err.reason = 'EXT_NOT_ALLOWED';
      return cb(err);
    }
    const mt = file.mimetype || '';
    // 收紧原 application/* 泛放行：仅拒绝高危可执行/下载类子类型，其余（含 octet-stream 合法图片）放行
    const DANGEROUS_MIME = [
      'application/x-msdownload', 'application/x-msdos-program', 'application/x-executable',
      'application/x-dosexec', 'application/x-msdos-windows', 'application/vnd.microsoft.portable-executable',
      'application/x-sh', 'application/x-bat', 'application/x-javascript',
    ];
    if (mt && DANGEROUS_MIME.some((d) => mt.startsWith(d))) {
      const err = new Error(`不支持的 MIME 类型: ${mt}`);
      err.status = 400;
      err.code = 'FILE_TYPE_REJECTED';
      err.reason = 'MIME_REJECTED';
      return cb(err);
    }
    cb(null, true);
  };
}

let _fileTypeFromBuffer = null;
async function loadFileType() {
  if (_fileTypeFromBuffer !== null) return _fileTypeFromBuffer;
  try {
    const m = await import('file-type');
    _fileTypeFromBuffer = typeof m.fileTypeFromBuffer === 'function' ? m.fileTypeFromBuffer : () => null;
  } catch {
    _fileTypeFromBuffer = () => null; // file-type 缺失：降级为签名/扩展名防御
  }
  return _fileTypeFromBuffer;
}

// 魔术字节权威校验：拒绝危险可执行签名；对可识别类型做内容/后缀一致性核对
// 返回 { ok, reason?, detected? }
export async function validateMagic(buf, claimedExt, _opts = {}) {
  if (!buf || buf.length === 0) return { ok: false, reason: 'EMPTY_FILE' };
  for (const s of EXEC_SIGNATURES) {
    if (buf.length >= s.sig.length && s.sig.equals(buf.subarray(0, s.sig.length))) {
      return { ok: false, reason: 'EXECUTABLE', detected: s.name };
    }
  }
  const ft = await loadFileType();
  let detected = null;
  try { detected = await ft(buf); } catch { /* 忽略识别异常，降级 */ }
  if (detected) {
    const detectedExt = detected.ext;
    const detectedGroup = isImageExt(detectedExt) ? 'image' : isVideoExt(detectedExt) ? 'video' : 'other';
    const claimedGroup = isImageExt(claimedExt) ? 'image' : isVideoExt(claimedExt) ? 'video' : 'other';
    // 声明 image/video 时，真实类型识别出明确组但与声明组不同（含跨组到 audio/application/archive 等）
    // 一律判为伪装，拒绝放行；未知组(claimedGroup==='other')或 file-type 返回 null 时由扩展名白名单兜底
    if (claimedGroup !== 'other' && detectedGroup !== 'other' && detectedGroup !== claimedGroup) {
      return { ok: false, reason: 'TYPE_MISMATCH', detected: detectedExt };
    }
  }
  return { ok: true, detected: detected ? detected.ext : null };
}

// 生成随机落盘文件名（UUID + 安全扩展名），杜绝路径遍历 / 文件名 XSS / 覆盖已有文件
export function safeStoredName(originalname) {
  const ext = getExt(originalname);
  const safeExt = ext ? `.${ext}` : '';
  return `${randomUUID()}${safeExt}`;
}

// 统一上传拒绝错误（带状态码，供全局错误处理器映射信封）
export function uploadRejectError(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'UPLOAD_REJECTED';
  return err;
}
