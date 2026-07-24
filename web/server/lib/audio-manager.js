// 音频处理：归一化 + 音量监控
// 归一化：loudnorm（EBU R128）/ dynaudnorm / compand，实时单遍模式
// 监控：ebur128 滤镜输出 → 解析 → SSE/WebSocket 推前端
// P2: 加重试 / 超时 / 容器存在检查 / keepalive
import { createAndStart, removeContainer } from './docker-orchestrator.js';
import { spawn } from 'child_process';
import { loadRuntime, saveRuntime, deleteRuntime } from './runtime-store.js';
import { exec } from 'child_process';
import { promisify } from 'util';
const execAsync = promisify(exec);

// 监控器配置
const MONITOR_CONFIG = {
  startTimeoutMs: 10 * 1000,   // 启动 10 秒还没数据视为失败
  noDataTimeoutMs: 30 * 1000,  // 30 秒没新数据视为断流
  keepaliveMs: 5 * 1000,       // 5 秒发一次心跳
  maxRetries: 3,               // 启动失败最多重试 3 次
  retryDelayMs: 3 * 1000,      // 重试间隔 3 秒
};

// 音频归一化配置
// mode: 'loudnorm' | 'dynaudnorm' | 'compand' | 'off'
export function buildAudioFilter(cfg) {
  if (!cfg || cfg.mode === 'off') return null;
  switch (cfg.mode) {
    case 'loudnorm':
      return `loudnorm=I=${cfg.I ?? -23}:TP=${cfg.TP ?? -1}:LRA=${cfg.LRA ?? 7}`;
    case 'dynaudnorm':
      return `dynaudnorm=f=${cfg.f ?? 150}:g=${cfg.g ?? 15}:p=${cfg.p ?? 0.9}`;
    case 'compand':
      return `compand=attacks=0:points=-80/-90|-45/-15|-27/-9|0/-7|20/-7:gain=${cfg.gain ?? 5}`;
    default: return null;
  }
}

// 检查流是否存在（ZLM getMediaList）
async function checkStreamExists(stream) {
  try {
    const { default: axios } = await import('axios');
    const zlmHost = process.env.ZLM_HOST || 'zlm';
    const zlmPort = process.env.ZLM_API_PORT || '80';
    const secret = process.env.ZLM_SECRET || '';
    const resp = await axios.post(`http://${zlmHost}:${zlmPort}/index/api/getMediaList?secret=${secret}`,
      {}, { timeout: 3000 });
    const streams = resp.data?.data || [];
    return streams.some((s) => s.app === 'live' && s.stream === stream && s.alive_ms > 0);
  } catch {
    return null; // 探测失败时返回 null（不阻塞）
  }
}

// 启动音频归一化（独立 ffmpeg 容器，拉源流→归一化→推回新流名）
export async function startAudioNormalize(roomStream, cfg) {
  const filter = buildAudioFilter(cfg);
  if (!filter) throw new Error('无效的音频归一化配置');
  const src = `rtmp://zlm:1935/live/${roomStream}`;
  const out = `rtmp://zlm:1935/live/${roomStream}_audio`;
  const cmd = ['-i', src, '-c:v', 'copy', '-af', filter,
    '-c:a', 'aac', '-ar', String(cfg.ar || 48000), '-ac', String(cfg.channels || 2),
    '-f', 'flv', out];
  const result = await createAndStart({ name: `audio-${roomStream}`, cmd });
  const all = loadRuntime('audio', {});
  all[roomStream] = { containerId: result.id, outputStream: `${roomStream}_audio`, config: cfg, startedAt: new Date().toISOString() };
  saveRuntime('audio', all);
  return { containerId: result.id, outputStream: `${roomStream}_audio` };
}

export async function stopAudioNormalize(roomStream) {
  await removeContainer(`audio-${roomStream}`).catch(() => { });
  const all = loadRuntime('audio', {});
  if (all[roomStream]) {
    delete all[roomStream];
    if (Object.keys(all).length === 0) deleteRuntime('audio');
    else saveRuntime('audio', all);
  }
}

// ============ 音量监控（ebur128 → SSE/WebSocket）============
const monitors = new Map();

// 启动音量监控（重试 + 超时 + keepalive）
// onLevel(level) 被实时调用；onStatus({state, message}) 用于状态变更通知
export function startAudioMonitor(roomStream, onLevel, onStatus) {
  stopAudioMonitor(roomStream);
  const state = {
    proc: null,
    onLevel: onLevel || (() => { }),
    onStatus: onStatus || (() => { }),
    buffer: '',
    retryCount: 0,
    noDataTimer: null,
    startTimer: null,
    keepaliveTimer: null,
    firstDataReceived: false,
    closed: false,
  };

  function startOnce() {
    if (state.closed) return;
    const src = `rtmp://zlm:1935/live/${roomStream}`;
    state.onStatus({ state: 'starting', message: `尝试连接 ${src}`, retry: state.retryCount });

    const proc = spawn('ffmpeg', [
      '-timeout', '10000000',         // 10 秒读超时（μs）
      '-i', src,
      '-af', 'ebur128=peak=true',
      '-f', 'null', '-',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    state.proc = proc;

    // 启动超时：10 秒没数据就杀死重试
    state.startTimer = setTimeout(() => {
      if (!state.firstDataReceived && !state.closed) {
        state.onStatus({ state: 'timeout', message: '启动超时（10s 无数据）', retry: state.retryCount });
        try { proc.kill('SIGKILL'); } catch { }
      }
    }, MONITOR_CONFIG.startTimeoutMs);

    // 无数据超时：30 秒没新数据视为断流
    state.noDataTimer = setTimeout(() => {
      if (!state.closed) {
        state.onStatus({ state: 'stalled', message: '流中断（30s 无新数据）', retry: state.retryCount });
        try { proc.kill('SIGKILL'); } catch { }
      }
    }, MONITOR_CONFIG.noDataTimeoutMs);

    // keepalive：每 5 秒发一次（让 SSE 连接不超时）
    state.keepaliveTimer = setInterval(() => {
      if (!state.closed) state.onStatus({ state: 'keepalive', message: '', retry: state.retryCount });
    }, MONITOR_CONFIG.keepaliveMs);

    proc.stderr.on('data', (data) => {
      state.buffer += data.toString();
      // 标记已收到数据
      if (!state.firstDataReceived) {
        state.firstDataReceived = true;
        state.onStatus({ state: 'running', message: '已连接到流', retry: state.retryCount });
        if (state.startTimer) { clearTimeout(state.startTimer); state.startTimer = null; }
      }
      // 重置无数据计时器
      if (state.noDataTimer) { clearTimeout(state.noDataTimer); state.noDataTimer = setTimeout(retriggerStall, MONITOR_CONFIG.noDataTimeoutMs); }

      const lines = state.buffer.split('\n');
      state.buffer = lines.pop() || '';
      for (const line of lines) {
        const m = line.match(/M:\s*(-?[\d.]+).*S:\s*(-?[\d.]+)/);
        if (m) {
          state.onLevel({
            momentary: parseFloat(m[1]),
            shortterm: parseFloat(m[2]),
            timestamp: Date.now(),
          });
        }
      }
    });

    function retriggerStall() {
      if (state.closed) return;
      state.onStatus({ state: 'stalled', message: '流中断（30s 无新数据）', retry: state.retryCount });
      try { proc.kill('SIGKILL'); } catch { }
    }

    proc.on('error', (err) => {
      state.onStatus({ state: 'error', message: err.message, retry: state.retryCount });
    });

    proc.on('close', (code) => {
      if (state.startTimer) { clearTimeout(state.startTimer); state.startTimer = null; }
      if (state.noDataTimer) { clearTimeout(state.noDataTimer); state.noDataTimer = null; }
      if (state.closed) return;
      // 非 0 退出码且未成功接收过数据 → 视为启动失败
      if (!state.firstDataReceived && state.retryCount < MONITOR_CONFIG.maxRetries) {
        state.retryCount++;
        state.onStatus({ state: 'retrying', message: `启动失败 (code=${code})，${MONITOR_CONFIG.retryDelayMs / 1000}s 后重试 (${state.retryCount}/${MONITOR_CONFIG.maxRetries})`, retry: state.retryCount });
        setTimeout(startOnce, MONITOR_CONFIG.retryDelayMs);
        return;
      }
      state.onStatus({ state: 'stopped', message: `进程退出 (code=${code})`, retry: state.retryCount });
      monitors.delete(roomStream);
    });
  }

  startOnce();
  monitors.set(roomStream, state);
  console.log(`[audio] 音量监控启动 ${roomStream}`);
}

export function stopAudioMonitor(roomStream) {
  const m = monitors.get(roomStream);
  if (!m) return;
  m.closed = true;
  if (m.startTimer) clearTimeout(m.startTimer);
  if (m.noDataTimer) clearTimeout(m.noDataTimer);
  if (m.keepaliveTimer) clearInterval(m.keepaliveTimer);
  try { m.proc?.kill('SIGKILL'); } catch { }
  monitors.delete(roomStream);
}

// 获取监控状态
export function getAudioMonitorStatus(roomStream) {
  const m = monitors.get(roomStream);
  if (!m) return { running: false };
  return { running: true, firstDataReceived: m.firstDataReceived, retry: m.retryCount };
}

// 停止所有监控
export function stopAllMonitors() {
  for (const [s] of monitors) stopAudioMonitor(s);
}

// 用于 SSE：流式输出音频电平
// 必须在路由里这样用：
//   res.setHeader('Content-Type', 'text/event-stream');
//   const { startAudioMonitor } = await import('../lib/audio-manager.js');
//   startAudioMonitor(roomStream,
//     (level) => res.write(`event: level\\ndata: ${JSON.stringify(level)}\\n\\n`),
//     (status) => res.write(`event: status\\ndata: ${JSON.stringify(status)}\\n\\n`),
//   );
//   req.on('close', () => stopAudioMonitor(roomStream));