// ffmpeg-as-a-Service 客户端：web 经 Unix Domain Socket 向 ffmpeg 服务派 job（Story 2.2 / FR-7 S0 同机）。
// 严禁回退 raw docker.sock（AD-7）：连接失败直接报错，绝不经 docker 编排兜底。
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { splitNdjson } from './ndjson.js';

const DEFAULT_SOCK = process.env.FFMPEG_SOCK_PATH || '/run/ffmpeg/ffmpeg.sock';

// 构造 NDJSON job 消息（纯函数，便于单测）。
export function buildJobMessage({ id = randomUUID(), type, cmd, env = {}, timeoutMs, cpuLimit, memLimit } = {}) {
  if (!Array.isArray(cmd) || cmd.length === 0) {
    throw new Error('cmd 必须是非空参数数组');
  }
  const msg = { id, cmd, env };
  if (type != null) msg.type = type;
  if (timeoutMs != null) msg.timeoutMs = timeoutMs;
  if (cpuLimit != null) msg.cpuLimit = cpuLimit;
  if (memLimit != null) msg.memLimit = memLimit;
  return JSON.stringify(msg);
}

// 提交一个 ffmpeg job。
// @returns {Promise<{status, events, exitCode?, signal?, stdout?, stderr?, error?}>}
//   status：常驻 job（filler/转码/切播等）拉起即视为成功，故收到 'running' 即放行；
//   一次性 job 仍以 'done' | 'error' 终态结算。events 为收到的全部 NDJSON 状态消息数组。
export function submitJob({ id, type, cmd, env, timeoutMs, cpuLimit, memLimit, sock = DEFAULT_SOCK, retries = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(submitTimeout);
      resolve({ status: result.status, events, ...result });
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(submitTimeout);
      reject(err);
    };
    // 整体超时兜底：常驻 job 不会自然结束，若超过阈值仍未收到 running/done（如 ffmpeg 二进制缺失、
    // 服务异常），主动 reject 避免 Promise 永久挂起（R3 同源防护，沿用 queryJobStatus 思路）。
    const submitTimeoutMs = Number(process.env.FFMPEG_SUBMIT_TIMEOUT_MS || 15000);
    const submitTimeout = setTimeout(() => {
      fail(new Error(`submitJob 超时（>${submitTimeoutMs}ms 未收到 running/done）: ${id}`));
    }, submitTimeoutMs);
    let attempt = 0;
    const connect = () => {
      const socket = net.connect(sock);
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('connect', () => {
        socket.write(buildJobMessage({ id, type, cmd, env, timeoutMs, cpuLimit, memLimit }) + '\n');
      });
      socket.on('data', (chunk) => {
        const { lines, remainder } = splitNdjson(chunk, buf);
        buf = remainder;
        for (const line of lines) {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          events.push(msg);
          // 常驻 job（如 filler 用 -stream_loop -1）永不结束：收到 running（进程已拉起并出帧）即视为派发成功，
          // 立即放行，避免上层 dispatchJob/startFiller 永久挂起。
          if (msg.status === 'running') {
            socket.destroy();
            finish(msg);
            return;
          }
          if (msg.status === 'done' || msg.status === 'error') {
            socket.destroy();
            finish(msg);
          }
        }
      });
      socket.on('error', (e) => {
        socket.destroy();
        if (attempt < retries) {
          attempt += 1;
          setTimeout(connect, 200);
          return;
        }
        fail(
          new Error(
            `无法连接 ffmpeg 服务 socket (${sock}): ${e.code || e.message}（已禁用 raw docker.sock 回退）`,
          ),
        );
      });
    };
    connect();
  });
}

// 取消一个在跑的 job：向 ffmpeg 服务发 {type:'cancel', id}，服务 SIGTERM 子进程，
// 进程退出后回报 cancelled 终态（与原 submit 连接共享同一终态回报流）。
export function cancelJob({ id, sock = DEFAULT_SOCK, retries = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ status: result.status, events, ...result });
    };
    let attempt = 0;
    const connect = () => {
      const socket = net.connect(sock);
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('connect', () => {
        socket.write(JSON.stringify({ type: 'cancel', id }) + '\n');
      });
      socket.on('data', (chunk) => {
        const { lines, remainder } = splitNdjson(chunk, buf);
        buf = remainder;
        for (const line of lines) {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          events.push(msg);
          if (msg.status === 'cancelled' || msg.status === 'error') {
            socket.destroy();
            finish(msg);
          }
        }
      });
      socket.on('error', (e) => {
        socket.destroy();
        if (attempt < retries) {
          attempt += 1;
          setTimeout(connect, 200);
          return;
        }
        reject(
          new Error(
            `无法连接 ffmpeg 服务 socket (${sock}): ${e.code || e.message}（已禁用 raw docker.sock 回退）`,
          ),
        );
      });
    };
    connect();
  });
}

// 查询某 job 状态：向 ffmpeg 服务发 {type:'query', id}，返回 registry 中该 job 的当前状态对象。
// R3：ffmpeg 返回非约定消息（parse 失败）或连接后无响应时，原实现 promise 会永久挂起；
//   现加整体超时 timeoutMs（默认 FFMPEG_QUERY_TIMEOUT_MS / 5000），超时 reject，避免调用方积压。
export function queryJob({ id, sock = DEFAULT_SOCK, retries = 0, timeoutMs } = {}) {
  const effTimeout = timeoutMs ?? Number(process.env.FFMPEG_QUERY_TIMEOUT_MS || 5000);
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let settled = false;
    let socket;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(to);
      fn(val);
    };
    const to = setTimeout(() => {
      finish(reject, new Error(`queryJob 超时（>${effTimeout}ms 未收到响应）: ${id}`));
      try { socket?.destroy(); } catch { /* 已超时，忽略销毁错误 */ }
    }, effTimeout);
    const connect = () => {
      socket = net.connect(sock);
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('connect', () => {
        socket.write(JSON.stringify({ type: 'query', id }) + '\n');
      });
      socket.on('data', (chunk) => {
        const { lines, remainder } = splitNdjson(chunk, buf);
        buf = remainder;
        for (const line of lines) {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          socket.destroy();
          finish(resolve, msg);
          return;
        }
      });
      socket.on('error', (e) => {
        if (attempt < retries) {
          attempt += 1;
          setTimeout(connect, 200);
          return;
        }
        finish(reject, new Error(`无法连接 ffmpeg 服务 socket (${sock}): ${e.code || e.message}（已禁用 raw docker.sock 回退）`));
      });
    };
    connect();
  });
}

// 查询 ffmpeg 服务能力（硬件加速列表等）：向服务发 {type:'capabilities'}，
// 返回服务回报的消息对象（通常含 {id:'capabilities', hwaccels:[...]}）。
// 服务不可达时 reject（由调用方决定回退本地探测，AD-7 仍禁用 raw docker.sock 回退）。
export function getCapabilities({ sock = DEFAULT_SOCK, retries = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const connect = () => {
      const socket = net.connect(sock);
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('connect', () => {
        socket.write(JSON.stringify({ type: 'capabilities' }) + '\n');
      });
      socket.on('data', (chunk) => {
        const { lines, remainder } = splitNdjson(chunk, buf);
        buf = remainder;
        for (const line of lines) {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          socket.destroy();
          resolve(msg);
          return;
        }
      });
      socket.on('error', (e) => {
        socket.destroy();
        if (attempt < retries) {
          attempt += 1;
          setTimeout(connect, 200);
          return;
        }
        reject(
          new Error(
            `无法连接 ffmpeg 服务 socket (${sock}): ${e.code || e.message}（已禁用 raw docker.sock 回退）`,
          ),
        );
      });
    };
    connect();
  });
}

// 健康检查：探 ffmpeg 服务 socket 可达（替代 pingDocker，FR-4.4 / AC-8）。
// 返回 { ok, error? }；不可达时 ok:false（不抛错，供 health 端点判定降级）。
export function checkFfmpegService({ sock = DEFAULT_SOCK, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(sock);
    const to = setTimeout(() => {
      socket.destroy();
      resolve({ ok: false, error: 'timeout' });
    }, timeoutMs);
    socket.on('connect', () => {
      clearTimeout(to);
      socket.destroy();
      resolve({ ok: true });
    });
    socket.on('error', () => {
      clearTimeout(to);
      socket.destroy();
      resolve({ ok: false, error: 'unreachable' });
    });
  });
}
