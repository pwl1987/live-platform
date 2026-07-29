// ffmpeg job 执行器：以参数化数组 spawn ffmpeg 子进程（AD-11：禁 shell 拼接、设超时）。
// 子进程注入 LP_JOB_ID / LP_JOB_MARKER，便于 reaper 在崩溃重启后 adopt 在跑 job（衔接 Story AC3 / Epic 4）。
// per-job 资源配额（FR-8）：CPU 用 cpulimit 做用户态 % 上限，内存用 prlimit --as 做地址空间上限；
// 二进制缺失或无法解析时优雅降级（仅 -threads），保证 S0 可用性与 2.3 行为一致。
import { spawn } from 'node:child_process';
import fs, { existsSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_CPU_LIMIT = parseFloat(process.env.FFMPEG_CPU_LIMIT) || 1;
const CPULIMIT_BIN = process.env.CPULIMIT_BIN || '/usr/bin/cpulimit';
const PRLIMIT_BIN = process.env.PRLIMIT_BIN || '/usr/bin/prlimit';

// 内存限额字符串（如 '512m'/'2g'）转字节数；非法返回 null（跳过 prlimit）。
export function parseMemoryToBytes(memLimit) {
  if (memLimit == null) return null;
  const s = String(memLimit).trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([kmgt])?b?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[m[2] || ''];
  return Math.round(n * unit);
}

// 规整 cmd 为参数数组；若调用方未显式 -threads，则注入 -threads 跟随 CPU 限额（与 docker-orchestrator 一致）。
// cpuLimit 传入时 -threads 跟随实际配额，保证与 cpulimit 的核数上限一致（FR-8.1 与 cpulimit 同源）。
export function buildFfmpegArgs(cmd, cpuLimit) {
  const args = Array.isArray(cmd) ? [...cmd] : String(cmd).split(' ').filter(Boolean);
  // pgm-wrapper 是独立包装脚本，不适用 ffmpeg 的 -threads 等参数处理
  if (args[0] && args[0].includes('pgm-wrapper')) return args;
  if (!args.includes('-threads')) {
    const threads = cpuLimit != null && Number.isFinite(cpuLimit) && cpuLimit > 0
      ? Math.max(1, Math.round(cpuLimit))
      : Math.max(1, Math.round(DEFAULT_CPU_LIMIT));
    args.unshift('-threads', String(threads));
  }
  return args;
}

// 构建 per-job 配额包装前缀（纯函数，便于单测）：返回用于 spawn 的 argv 前缀数组，
// 形如 ['prlimit','--as=<bytes>','--']。
// 说明：内存上限用 prlimit --as（地址空间上限，稳定可靠）；CPU 上限原用 cpulimit 用户态节流，
// 但实测 cpulimit 会对 ffmpeg 的子进程反复发 SIGSTOP/SIGCONT，导致 RTMP 推流握手/编码卡死
// （进程存活但 CPU≈0、永不建立推流），使 filler/转码等常驻 job 静默失效。故移除 cpulimit 包裹，
// 仅保留 prlimit 内存限制，优先保证功能可用（FR-8 的内存配额仍生效）。
export function buildQuotaPrefix({ cpuLimit, memLimit, cpulimitBin = CPULIMIT_BIN, prlimitBin = PRLIMIT_BIN } = {}) {
  const prefix = [];
  const bytes = parseMemoryToBytes(memLimit);
  if (bytes != null && existsSync(prlimitBin)) {
    prefix.push(prlimitBin, `--as=${bytes}`, '--');
  }
  return prefix;
}

// 单测可经 __setQuotaPrefix 注入，验证 runJob 的配额包装（无需真实 cpulimit/prlimit 二进制）。
let _quotaPrefix = buildQuotaPrefix;
export function __setQuotaPrefix(fn) {
  _quotaPrefix = fn || buildQuotaPrefix;
}

// 运行一个 ffmpeg job。
// @param {object} job { id, cmd, env?, timeoutMs?, cpuLimit?, memLimit?, jobType? }
//   - cpuLimit: 内核数（经 cpulimit 做 CPU% 上限）
//   - memLimit: 内存限额字符串（如 '512m'，经 prlimit --as 做地址空间上限）
// @param {object} [hooks] { emit?(ev), onSpawn?(pid) } 每个 stdout/stderr 数据块回报一次 status:'running' 事件
// @returns {Promise<{id,status,exitCode,signal?,stdout,stderr,error?}>}
export function runJob(job, hooks = {}) {
  const { id, cmd, env = {}, timeoutMs, jobType, cpuLimit, memLimit } = job;
  const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
  const args = buildFfmpegArgs(cmd, cpuLimit);
  // per-job 配额包装（FR-8）：前缀存在时以 cpulimit/prlimit 作为入口，其转发 SIGTERM 至 ffmpeg。
  const prefix = _quotaPrefix({ cpuLimit, memLimit });
  // 带配额前缀时，cpulimit/prlimit 链式转发到 ffmpeg：prlimit 的 `--` 之后必须是 ffmpeg 可执行文件，
  // 不能是 ffmpeg 的参数（如 -threads）。故前缀后显式插入 FFMPEG_BIN，再接 ffmpeg 参数（含 -threads）。
  // 旧实现漏插 FFMPEG_BIN，导致 prlimit 把 -threads 当成待执行程序而立即失败（defunct），ffmpeg 永不运行。
  // pgm-wrapper 是独立包装脚本，直接作为命令执行，不经过 ffmpeg 二进制。
  // 有配额前缀时 (prlimit --as=... --)，wrapper 名跟在 -- 之后，再接其参数。
  const isWrapper = args[0] && args[0].includes('pgm-wrapper');
  const command = isWrapper
    ? (prefix.length ? prefix[0] : args[0])
    : (prefix.length ? prefix[0] : FFMPEG_BIN);
  const fullArgs = isWrapper
    ? [...prefix, ...args]
    : (prefix.length ? [...prefix.slice(1), FFMPEG_BIN, ...args] : args);
  const childEnv = { ...process.env, ...env, LP_JOB_ID: String(id), LP_JOB_MARKER: 'live-platform', LP_JOB_TYPE: jobType || env.LP_JOB_TYPE || 'unknown' };

  // 诊断日志（可观测性）：仅当显式设置 FFMPEG_JOB_LOG_DIR 时，将子进程 stdout/stderr 完整落盘到
  // 该目录的 <id>.log，并把含关键错误关键字的行同时打印到服务 stderr（docker logs 可见）。
  // 默认关闭，对单测/生产现状零影响；目录创建失败则静默禁用，绝不抛错中断 job。
  const JOB_LOG_DIR = process.env.FFMPEG_JOB_LOG_DIR;
  let jobLogStream = null;
  if (JOB_LOG_DIR) {
    try {
      fs.mkdirSync(JOB_LOG_DIR, { recursive: true });
      jobLogStream = fs.createWriteStream(path.join(JOB_LOG_DIR, `${id}.log`), { flags: 'a' });
    } catch {
      jobLogStream = null;
    }
  }
  const JOB_ERR_RE = /error|invalid|unable|failed|denied|refused|no such|conversion failed|could not|input/i;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (jobLogStream) { try { jobLogStream.end(); } catch { /* ignore */ } }
      resolve({ id, stdout, stderr, ...result });
    };

    const child = spawn(command, fullArgs, {
      env: childEnv,
      // spawn 的 timeout 选项会在超时时向子进程发 SIGTERM 并触发 close(signal)
      timeout: timeoutMs && timeoutMs > 0 ? timeoutMs : undefined,
      stdio: ['pipe', 'pipe', 'pipe'], // 标准输入 pipe，支持 sendcmd
    });
    hooks.onSpawn?.(child.pid);
    // 暴露子进程引用，供外部发 filter 命令
    if (hooks.registerCmd) hooks.registerCmd(id, child);

    const onData = (stream, chunk) => {
      const text = chunk.toString();
      if (stream === 'stdout') stdout += text;
      else stderr += text;
      if (jobLogStream) {
        try { jobLogStream.write(`[${new Date().toISOString()}] [${stream}] ${text}`); } catch { /* ignore */ }
        if (stream === 'stderr' && JOB_ERR_RE.test(text)) {
          console.error(`[ffmpeg-job ${id}] ${text.trim()}`);
        }
      }
      hooks.emit?.({ id, status: 'running', log: text });
    };
    child.stdout.on('data', (c) => onData('stdout', c));
    child.stderr.on('data', (c) => onData('stderr', c));

    child.on('error', (e) => {
      finish({ status: 'error', exitCode: null, error: e.message });
    });

    child.on('close', (code, signal) => {
      const status = code === 0 ? 'done' : 'error';
      finish({ status, exitCode: code, signal: signal || null });
    });
  });
}
