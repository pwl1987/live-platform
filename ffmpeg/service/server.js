// ffmpeg-as-a-Service 入口：监听 Unix Domain Socket，接收 NDJSON job 请求，spawn ffmpeg 并流式回报状态。
// 启动即尝试 adopt 在跑 job（崩溃重启不丢 job，衔接 Epic 4）。
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { runJob } from './job-runner.js';
import { discoverRunningJobs } from './reaper.js';
import { splitNdjson } from './ndjson.js';

let SOCK = process.env.FFMPEG_SOCK_PATH || '/run/ffmpeg/ffmpeg.sock';
const registry = new Map(); // id -> { status, pid?, sockets?:Set<net.Socket>, cancelling?:boolean, exitCode?, signal?, adopted? }

function ensureSocketDir() {
  fs.mkdirSync(path.dirname(SOCK), { recursive: true, mode: 0o777 });
  // 清理上一次残留的 socket 文件（否则 EADDRINUSE）
  try {
    const st = fs.statSync(SOCK);
    if (st.isSocket()) fs.unlinkSync(SOCK);
  } catch {
    /* 不存在则忽略 */
  }
}

function adoptRunningJobs() {
  const jobs = discoverRunningJobs();
  for (const { pid, jobId } of jobs) {
    registry.set(jobId, { status: 'adopted', pid });
  }
  return jobs;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 周期探活被 adopt 的外部 ffmpeg 子进程（崩溃重启后其 pid 仍属于本容器 PID NS）。
// 进程退出即把 registry 对应项从 'adopted' 推进到 'done'，使 AC3「继续回报其状态」成立。
// 注：外部进程退出码无法回捞，故只报终态；完整 reconcile（含重派/状态回流 web）由 Epic 4 完成。
export function watchAdoptedJobs({ registry: reg = registry, intervalMs = 5000 } = {}) {
  const timer = setInterval(() => {
    for (const [jobId, entry] of reg) {
      if (entry && entry.status === 'adopted' && entry.pid && !isProcessAlive(entry.pid)) {
        reg.set(jobId, { status: 'done', adopted: true });
      }
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function send(socket, obj) {
  socket.write(JSON.stringify(obj) + '\n');
}

// 向某 job 的全部订阅连接（submit/cancel 等）广播状态消息（多播，支持 cancel 连接也收到终态）
function broadcast(id, msg) {
  const entry = registry.get(id);
  // entry.sockets 为 Set（非 Array），须用 instanceof 判断，否则常驻 job 的 running/error 永不回传
  if (!entry || !(entry.sockets instanceof Set) || entry.sockets.size === 0) return;
  for (const s of entry.sockets) {
    if (!s.destroyed) send(s, { id, ...msg });
  }
}

function handleConnection(socket) {
  let buf = '';
  socket.on('data', (d) => {
    const { lines, remainder } = splitNdjson(d, buf);
    buf = remainder;
    for (const line of lines) processJob(line, socket);
  });
  socket.on('error', () => {
    /* 连接级错误忽略，不中断服务 */
  });
}

const cmdRegistry = new Map(); // id -> { child: ChildProcess }

function handleCommand(job, socket) {
  const { id, command } = job;
  if (!id || !command) {
    send(socket, { id, status: 'error', error: '缺少 id 或 command' });
    return;
  }
  const entry = cmdRegistry.get(id);
  if (!entry || !entry.child || entry.child.killed || !entry.child.stdin.writable) {
    send(socket, { id, status: 'error', error: '进程不存在或 stdin 不可写' });
    return;
  }
  try {
    entry.child.stdin.write(command + '\n');
    send(socket, { id, status: 'ok' });
  } catch (e) {
    send(socket, { id, status: 'error', error: String(e.message || e) });
  }
}

function processJob(line, socket) {
  let job;
  try {
    job = JSON.parse(line);
  } catch {
    send(socket, { error: 'invalid json', status: 'error' });
    return;
  }
  const kind = job.type || 'submit';
  if (kind === 'cancel') return handleCancel(job, socket);
  if (kind === 'query') return handleQuery(job, socket);
  if (kind === 'capabilities') return handleCapabilities(job, socket);
  if (kind === 'command') return handleCommand(job, socket);
  return handleSubmit(job, socket);
}

function handleSubmit(job, socket) {
  const { id, cmd, env, timeoutMs, type, jobType, cpuLimit, memLimit } = job;
  const resolvedType = type || jobType;
  if (!id || !Array.isArray(cmd) || cmd.length === 0) {
    send(socket, { id: id || null, status: 'error', error: 'id 与 cmd[] 必填' });
    return;
  }
  registry.set(id, { status: 'accepted', pid: null, sockets: new Set([socket]) });
  send(socket, { id, status: 'accepted' });
  runJob({ id, cmd, env, timeoutMs, jobType: resolvedType, cpuLimit, memLimit }, {
    emit: (ev) => {
      if (ev.status === 'running') {
        const e = registry.get(id);
        if (e) e.status = 'running';
      }
      broadcast(id, ev);
    },
    onSpawn: (pid) => {
      const e = registry.get(id);
      if (e) { e.pid = pid; e.status = 'running'; }
      // 进程已拉起（pid 已知）即回报 running：常驻 job（filler/转码/切播）拉起即视为派发成功。
      // 关键：ffmpeg 经 cpulimit/prlimit 包裹后 stderr 为全缓冲，首个输出块要等进程退出才 flush，
      // 若只在首个数据块回报 running，则常驻 job 在存活期间永不回报，导致 web 侧 submitJob 无限等待超时。
      broadcast(id, { id, status: 'running', pid });
    },
    registerCmd: (jid, child) => {
      cmdRegistry.set(jid, { child });
      // process 退出时自动清理 cmdRegistry
      child.on('exit', () => { cmdRegistry.delete(jid); });
    },
  }).then((res) => {
    const entry = registry.get(id);
    const cancelling = !!(entry && entry.cancelling);
    const finalStatus = cancelling ? 'cancelled' : res.status;
    const signal = res.signal || (cancelling ? 'SIGTERM' : null);
    const sockets = entry ? entry.sockets : null;
    // 保留 sockets，使终态广播与后续查询仍可达订阅连接（fix: 原实现丢失 sockets 导致 error 不回传）
    registry.set(id, { status: finalStatus, pid: entry ? entry.pid : null, exitCode: res.exitCode, signal, adopted: false, sockets });
    if (sockets) for (const s of sockets) if (!s.destroyed) send(s, { id, status: finalStatus, exitCode: res.exitCode, signal, stdout: res.stdout, stderr: res.stderr });
  });
}

function handleCancel(job, socket) {
  const { id } = job;
  const entry = registry.get(id);
  if (!entry || !entry.pid) {
    send(socket, { id, status: 'error', error: 'unknown or not running' });
    return;
  }
  entry.cancelling = true;
  entry.sockets.add(socket); // 订阅终态，子进程退出后与本 submit 连接一同收到 cancelled
  try {
    process.kill(entry.pid, 'SIGTERM');
  } catch (e) {
    send(socket, { id, status: 'error', error: String(e.message || e) });
  }
}

function handleQuery(job, socket) {
  const { id } = job;
  const entry = registry.get(id);
  if (!entry) {
    send(socket, { id, status: 'unknown' });
    return;
  }
  const { sockets, cancelling, ...rest } = entry;
  send(socket, { id, ...rest });
}

// 服务能力查询（R3：硬件加速探测迁移到 ffmpeg 服务侧，即真正执行 ffmpeg 的容器）。
// 执行 `ffmpeg -hwaccels`，回报 {id:'capabilities', hwaccels:[...]}；失败回报空数组（不阻断）。
function handleCapabilities(job, socket) {
  const { id = 'capabilities' } = job;
  const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
  execFile(FFMPEG_BIN, ['-hide_banner', '-hwaccels'], { timeout: 5000 }, (err, stdout) => {
    if (err) {
      send(socket, { id, status: 'ok', hwaccels: [] });
      return;
    }
    const hwaccels = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/hardware acceleration methods/i.test(l));
    send(socket, { id, status: 'ok', hwaccels });
  });
}

export function startServer() {
  SOCK = process.env.FFMPEG_SOCK_PATH || SOCK; // 允许测试注入临时 socket 路径
  ensureSocketDir();
  const server = net.createServer(handleConnection);
  server.listen(SOCK, () => {
    const adopted = adoptRunningJobs();
    watchAdoptedJobs();
    console.log(`[ffmpeg-service] listening on ${SOCK}`);
    if (adopted.length) console.log(`[ffmpeg-service] adopted ${adopted.length} running job(s): ${adopted.map((j) => j.jobId).join(', ')}`);
  });
  server.on('error', (e) => {
    console.error(`[ffmpeg-service] fatal: ${e.message}`);
    process.exit(1);
  });
  return server;
}

// 直接以 node server.js 运行时启动（被测试 import 时不自动启动）。
// 注意：import.meta.url 是 file:// URL，必须用 fileURLToPath 还原为真实路径再比对，
// 否则 path.resolve(import.meta.url) 不会剥离 file:// 前缀，判定恒为 false，服务永不监听。
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startServer();
}

export { registry, SOCK, processJob };
