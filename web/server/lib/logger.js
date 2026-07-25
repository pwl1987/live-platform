// 统一结构化日志出口（Story 2-2：结构化日志 + requestId + 脱敏）
// 用 pino 输出 JSON 日志；敏感字段（密码/token/secret/认证头）经 redact 脱敏。
import pino from 'pino';

// 敏感字段脱敏路径（覆盖请求头/请求体/会话等常见落点）
// pino redact 对对象字段生效（如 pino-http 记录的 req.headers.*）
export const SENSITIVE_PATHS = [
  'password', '*.password',
  'newPassword', '*.newPassword',
  'token', '*.token',
  'secret', '*.secret',
  'authorization', '*.authorization',
  'cookie', '*.cookie',
  'x-csrf-token', '*.x-csrf-token',
  'set-cookie', '*.set-cookie',
  'session', '*.session',
  'req.headers.authorization', 'req.headers.cookie', 'req.headers.x-csrf-token',
  'req.body.password', 'req.body.token', 'req.body.secret',
];

// 测试可注入 stream（同步 destination）以即时捕获输出；
// 生产走默认 stdout（sonic-boom 异步，吞吐更优）。
export function createLogger(opts = {}) {
  const cfg = {
    level: opts.level || process.env.LOG_LEVEL || 'info',
    redact: {
      paths: SENSITIVE_PATHS,
      censor: '[REDACTED]',
      remove: false,
    },
  };
  // B3：可选将结构化日志落盘到文件（LOG_FILE），便于日志采集/告警接入。
  // Docker 默认已采集 stdout；设置 LOG_FILE 后可被 filebeat/fluentd 等采集。
  // 测试注入 stream 时走同步 destination，不挂 transport。
  const file = process.env.LOG_FILE;
  if (file && file.trim() && !opts.stream) {
    cfg.transport = { target: 'pino/file', options: { destination: file.trim(), mkdir: true } };
    return pino(cfg);
  }
  // 测试可注入 destination（pino Destination）以同步捕获输出；
  // 注意：pino 对 Destination 作为位置参数才能正确识别（与 pino(opts, dest) 一致）。
  if (opts.stream) return pino(cfg, opts.stream);
  return pino(cfg);
}

export const logger = createLogger();
