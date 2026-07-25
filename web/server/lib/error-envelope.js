// 统一错误信封（Story 1-6）：所有安全相关拒绝响应（超大 body、伪装文件、multer 错误）
// 都走 { code, message, requestId } 信封；保留 error 字段以兼容前端 e.response.data.error 读取。
import { randomUUID } from 'crypto';

// 注入请求 ID，便于审计与错误溯源（同时修复审计日志 req.id 长期为 undefined 的问题）
export function requestIdMiddleware(req, res, next) {
  req.id = randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
}

export function errorEnvelope(status, message, req) {
  const raw = String(message == null ? '' : message) || 'Internal Server Error';
  // 5xx 泛化文案，避免回显内部路径/栈信息；4xx 透出原始（运营可读）信息
  const safe = (status >= 500) ? 'Internal Server Error' : raw;
  return {
    code: status,
    message: safe,
    error: safe, // 兼容桥：前端历史读取 data.error
    requestId: (req && req.id) || null,
  };
}

// 把各类错误映射到 HTTP 状态码（express body-parser / multer / 自定义）
export function httpStatusFromError(err) {
  if (!err) return 500;
  if (typeof err.status === 'number') return err.status;
  if (err.name === 'PayloadTooLargeError') return 413;
  if (err.type === 'entity.too.large') return 413; // body-parser 约定
  if (err.name === 'MulterError') return 400;
  if (err.code === 'LIMIT_FILE_SIZE') return 413;
  if (typeof err.code === 'string' && err.code.startsWith('FILE_')) return 400;
  if (err.code === 'UPLOAD_REJECTED') return 400;
  return 500;
}
