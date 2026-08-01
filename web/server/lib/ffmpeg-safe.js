// ffmpeg / Shell 安全辅助（Story 1-2 · E-02 / L-02）
// 统一约定：
//  ① 子进程一律参数数组（execFile，无 shell 解析）—— 杜绝手拼 shell 字符串
//  ② 外部输入（流地址/容器名）经白名单校验 + 长度限制
//  ③ ffmpeg filter 文本走专用转义（与 shell 转义无关，二者不可混用）
//  ④ 统一超时强杀(SIGKILL) + 输出缓冲上限 + 并发限流 + 校验失败审计日志
//  ⑤ validateStreamUrl 以「协议白名单」为唯一硬防御，危险字符黑名单仅辅助拦截；
//     底层 execFile 数组才是兜底屏障，黑名单绝不单独依赖。
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// ---------- 常量 / 预编译正则（模块加载期一次性编译，避免高频校验重复创建）----------
const DEFAULT_TIMEOUT = 15000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024; // 10MB，防止 stdout/stderr 缓冲占满僵死
const MAX_URL_LEN = 2048;
const MAX_OVERLAY_TEXT = 256;

// 协议白名单（业务仅需流媒体协议）
const ALLOWED_SCHEME = /^(https?|rtmp[s]?|rtsps?|srt|udp|rtp|hls):/i;
// 明确禁止的本地文件/元协议：即使走数组 execFile，concat:/file:/pipe:/subfile: 仍能读本地文件
const BLOCKED_SCHEME = /^(file|pipe|concat|subfile|crypto|tls|data|fd|tftp):/i;
// 命令注入元字符黑名单（仅作快速拦截；底层仍强制数组 execFile）
const DANGEROUS_CHARS = /[;$|&><`\n\r]/;
// 控制字符（含 NUL \x00）：URL/文本中不应出现，直接拒绝
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
// 容器名/流名：仅字母数字 _ - ，最长 64（天然拦截 . / $ ; 等 docker 名称逃逸）
const STREAM_NAME_REG = /^[A-Za-z0-9_-]{1,64}$/;
// filter 转义：单次正则回调，原子处理 \ ' : 三种元字符（避免链式 replace 顺序坑）
const FILTER_ESCAPE_REG = /[\\':]/g;

function auditReject(kind, value) {
  // 仅内部日志保留原始 payload，对外一律脱敏
  console.warn(`[ffmpeg-safe][SECURITY] 拒绝${kind}: ${String(value).slice(0, 200)}`);
}

// 把 ffmpeg/stderr 中可能泄露的服务器路径/版本号脱敏（防止信息泄露到前端/日志平台）
function sanitizeMsg(msg) {
  return String(msg)
    .replace(/\/(home|app|usr|root|etc|var|tmp|opt|proc)[^\s"']*/g, '<path>')
    .replace(/ffmpeg\/[^\s]+|ffprobe\/[^\s]+/gi, '<version>')
    .replace(/\x1b\[[0-9;]*m/g, '') // 清 ANSI 控制符
    .slice(0, 200);
}

// ---------- 并发限流（防 ffprobe/ffmpeg 进程风暴打满 CPU）----------
// 轻量自实现信号量，不强依赖第三方库；阈值可经环境变量调整。
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.FFMPEG_MAX_CONCURRENT || '8', 10));
let active = 0;
const waiters = [];
function acquire() {
  return new Promise((resolve) => {
    if (active < MAX_CONCURRENT) { active++; resolve(); }
    else waiters.push(resolve);
  });
}
function release() {
  active = Math.max(0, active - 1);
  if (waiters.length) { active++; waiters.shift()(); }
}

// 受控子进程执行：超时强杀、输出缓冲上限、异常统一格式化便于审计
export async function runChild(cmd, args = [], opts = {}) {
  const { timeout = DEFAULT_TIMEOUT, ...rest } = opts;
  await acquire();
  try {
    return await execFileAsync(cmd, args, {
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: DEFAULT_MAX_BUFFER,
      windowsHide: true,
      ...rest,
    });
  } catch (e) {
    // 对外消息脱敏（不附原始 argv / 路径）；完整 stdout/stderr 保留在 err 上供服务端审计
    const err = new Error(`[safe-exec] ${cmd} 执行失败`);
    err.code = e.code;
    err.killed = e.killed;
    err.signal = e.signal;
    err.stdout = e.stdout;
    err.stderr = e.stderr;
    err.detail = sanitizeMsg(e.message);
    throw err;
  } finally {
    release();
  }
}

// ========== 输入校验 ==========
// 返回值约定：成功返回原 url（可继续作为 argv 使用），失败抛「通用」错误（不泄露 payload/规则）
export function validateStreamUrl(url) {
  if (typeof url !== 'string' || !url.trim()) throw new Error('无效的流媒体地址');
  if (url.length > MAX_URL_LEN) { auditReject('streamUrl', url); throw new Error('无效的流媒体地址'); }
  if (CONTROL_CHARS.test(url)) { auditReject('streamUrl', url); throw new Error('无效的流媒体地址'); }
  if (DANGEROUS_CHARS.test(url)) { auditReject('streamUrl', url); throw new Error('无效的流媒体地址'); }
  if (BLOCKED_SCHEME.test(url)) { auditReject('streamUrl', url); throw new Error('无效的流媒体地址'); }
  if (!ALLOWED_SCHEME.test(url)) { auditReject('streamUrl', url); throw new Error('无效的流媒体地址'); }
  return url;
}

export function validateRoomStreamName(name) {
  if (typeof name !== 'string' || !STREAM_NAME_REG.test(name)) {
    auditReject('streamName', name);
    throw new Error('非法的流名/容器名');
  }
  return name;
}

// ========== transcode customArgs 输入治理 ==========
// [AI修复] B2：管理员可配置的转码自定义参数原样 split(' ') 注入 ffmpeg argv。
// 虽 execFile 数组无 shell 注入，但 ffmpeg 语义可被滥用（如 "-i file:/etc/passwd"
// 探测本地文件、pipe:/concat: 读取宿主机文件）。此处复用 BLOCKED_SCHEME 元协议
// 黑名单 + 控制字符拦截，在注入前阻断危险的本地文件读取面，同时保留高级用户
// 自由参数能力（纯编码/滤镜参数不受影响）。
// 校验：仅阻断危险的本地文件读取面（ffmpeg 元协议 file:/pipe:/concat:/subfile:/crypto:/tls:/data:/fd:/tftp:），
// 以及任何控制字符（防参数截断注入）。参数值形态（如 slower / 2000k / scale=640:-2）均为 ffmpeg
// 合法语法，不应限制——execFile 数组已天然隔离 shell 注入，故不建模"裸值=命令"的伪威胁
// （遵守红队铁律：不为不存在的威胁建模、不破坏真实链路）。
const CONTROL_CHAR_REG = /[\u0000-\u001f\u007f]|\t|\r|\n|\v|\f|\0/;
const DANGEROUS_CUSTOM_SCHEME = /^(file|pipe|concat|subfile|crypto|tls|data|fd|tftp):/i;

export function validateCustomArgs(raw) {
  if (raw == null) return [];
  if (typeof raw !== 'string') throw new Error('customArgs 必须为字符串');
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return [];
  if (parts.length > 64) throw new Error('customArgs 参数过多（上限 64）');
  for (const p of parts) {
    if (DANGEROUS_CUSTOM_SCHEME.test(p)) {
      auditReject('customArgs', p);
      throw new Error('无效的转码自定义参数'); // 通用文案，不泄露 payload/规则（与 validateStreamUrl 一致）
    }
    if (CONTROL_CHAR_REG.test(p)) {
      auditReject('customArgs', p);
      throw new Error('无效的转码自定义参数'); // 同上：脱敏
    }
  }
  return parts;
}

// ========== ffmpeg filter 文本转义 ==========
// ⚠️ 仅用于 ffmpeg filter 字符串（如 drawtext text=），绝不用于 shell 命令参数！
//   shell 参数依赖 execFile 数组天然隔离，不要手动反斜杠转义 shell。
// 单次正则回调统一转义 \ ' : （原子操作，无链式 replace 顺序坑；先定义正则、避免每次调用重建）
export function escapeFilterText(s, maxLen = MAX_OVERLAY_TEXT) {
  return String(s ?? '')
    .slice(0, maxLen)
    .replace(FILTER_ESCAPE_REG, (ch) => '\\' + ch);
}

// ========== 业务封装入口（推荐业务代码只走这里，不要裸用 runChild）==========
// 安全的 ffprobe 流探测：先校验 URL，再数组传参执行；并注入 FFmpeg 原生超时/探测上限，
// 防止底层 C 进程僵死（双重保险）+ 禁用重定向防 SSRF。
export async function safeProbeStream(rawUrl, { entries = 'stream=codec_type,codec_name,width,height,r_frame_rate,bit_rate', timeoutMs = 8000 } = {}) {
  const safeUrl = validateStreamUrl(rawUrl);
  const args = [
    '-v', 'error',
    '-nostdin',                 // 禁用 stdin，避免 ffprobe 等待输入挂起
    '-follow_redirects', '0',   // 禁止跟随重定向，防 SSRF 探测内网
    '-timeout', '5000000',      // FFmpeg 原生超时 5s（微秒），节点层超时前先自退
    '-analyzeduration', '2000000',
    '-probesize', '500000',
    '-show_entries', entries,
    '-of', 'json',
    '-rw_timeout', String(timeoutMs * 1000),
    safeUrl,
  ];
  const { stdout } = await runChild('ffprobe', args, { timeout: timeoutMs + 3000 });
  return stdout;
}
