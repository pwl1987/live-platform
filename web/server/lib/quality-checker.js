// 一键信号质检（Story 5-1 / FR-F-11）
// 复用 ffmpeg 服务（在 ffmpeg 容器内跑 ffprobe），输出经挂载卷回传，
// 随后做五项质检：码流参数 / 视频量化 / 音频补全 / 质检探针 / 报告汇总。
import fs from 'node:fs';
import path from 'node:path';
import { dispatchJob, queryJobStatus } from './job-dispatch.js';
import { HOST_RECORD_PATH, CONFIG_QUALITY_DIR } from './host-paths.js';

// 容器内落盘目录统一由 host-paths.js 的 CONFIG_QUALITY_DIR 提供（AI-3 收敛，单一真相源）。
const QUALITY_DIR = CONFIG_QUALITY_DIR;
const QUALITY_HOST_DIR = path.join(HOST_RECORD_PATH, 'quality');

const HISTORY_CAP = 50; // 每个房间最多保留最近 50 次质检快照

function reportPath(roomId) {
  return path.join(QUALITY_DIR, `${roomId}.json`);
}

function historyPath(roomId) {
  return path.join(QUALITY_DIR, `${roomId}.history.json`);
}

function ensureDirs() {
  fs.mkdirSync(QUALITY_DIR, { recursive: true });
  fs.mkdirSync(QUALITY_HOST_DIR, { recursive: true });
}

// Story 2.1：质检探针改经常驻 ffmpeg 服务一次性 job（AD-7 禁 raw docker.sock）。
// 替代原 docker-orchestrator.runOnce：派发 type:'probe' job，轮询至终态（done/error），
// 输出落点改为 ffmpeg 服务可写挂载 /record/quality（规避 /config:ro，R1）。
async function runOnceImpl({ name, cmd, timeoutMs = 30000 } = {}) {
  const shellCmd = Array.isArray(cmd) ? cmd : ['sh', '-c', cmd];
  const res = await dispatchJob({ type: 'probe', name, cmd: shellCmd, env: [], timeoutMs });
  const id = res.id;
  const deadline = Date.now() + timeoutMs;
  let status = res.status;
  while (status !== 'done' && status !== 'error' && status !== 'cancelled') {
    if (Date.now() > deadline) return { status: 'error' };
    await new Promise((r) => setTimeout(r, 500));
    try {
      status = await queryJobStatus(id);
    } catch {
      return { status: 'error' };
    }
  }
  return { status: status === 'done' ? 'exited' : 'error' };
}

// 历史趋势：每次质检后追加精简快照（时间/综合态/健康分），上限 HISTORY_CAP
export function appendHistory(roomId, snapshot) {
  let list;
  try { list = getHistory(roomId); } catch { list = []; }
  list.push(snapshot);
  if (list.length > HISTORY_CAP) list = list.slice(list.length - HISTORY_CAP);
  fs.writeFileSync(historyPath(roomId), JSON.stringify(list, null, 2));
  return list;
}

export function getHistory(roomId) {
  try {
    return JSON.parse(fs.readFileSync(historyPath(roomId), 'utf8'));
  } catch {
    return [];
  }
}

// 内部 ZLM RTMP 拉流地址（ffmpeg 容器与 zlm 同网络）
export function getProbeUrl(room) {
  const port = process.env.ZLM_RTMP_PORT || '1935';
  const app = room.app || 'live';
  return `rtmp://zlm:${port}/${app}/${room.stream}`;
}

// 解析 (avg_)frame_rate 类 "30000/1001" 或纯数字 → 数值 fps
export function parseRate(r) {
  if (!r || typeof r !== 'string') return parseFloat(r) || 0;
  if (!r.includes('/')) return parseFloat(r) || 0;
  const [a, b] = r.split('/').map(Number);
  return b ? a / b : a;
}

export function buildReport(room, url, raw, execStatus) {
  const checks = [];
  const fmt = raw && raw.format;
  const streams = (raw && raw.streams) || [];
  const errBlock = raw && raw.error;
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  // 1) 码流参数
  let streamStatus = 'fail';
  let streamMsg = '无法探测到流，可能未开播或地址不可达';
  if (fmt && streams.length) {
    streamStatus = 'pass';
    streamMsg = `格式 ${fmt.format_name || '?'}，共 ${streams.length} 路流`;
  } else if (errBlock) {
    streamMsg = `探测失败：${errBlock.string || 'ffprobe 返回错误'}`;
  }
  checks.push({
    key: 'stream',
    label: '码流参数',
    status: streamStatus,
    message: streamMsg,
    detail: fmt
      ? { format_name: fmt.format_name, duration: fmt.duration, bit_rate: fmt.bit_rate, nb_streams: streams.length }
      : null,
  });

  // 2) 视频量化
  if (video) {
    const w = video.width || 0;
    const h = video.height || 0;
    const fps = parseRate(video.r_frame_rate);
    const vbit = parseInt(video.bit_rate || '0', 10) || 0;
    const pix = video.pix_fmt;
    const res = `${w}x${h}`;
    const warns = [];
    if (w < 1280 || h < 720) warns.push('分辨率低于 720p');
    const minBit = Math.round(w * h * 0.4); // 经验下限 ~0.4 bpp
    if (vbit && vbit < minBit) warns.push('视频码率偏低（画质可能不足）');
    if (pix && pix !== 'yuv420p') warns.push(`像素格式 ${pix}（非 yuv420p，部分终端兼容性差）`);
    const vStatus = warns.length ? 'warn' : 'pass';
    checks.push({
      key: 'video',
      label: '视频量化',
      status: vStatus,
      message: warns.length ? warns.join('；') : `视频参数正常（${res} @ ${fps.toFixed(2)}fps, ${(vbit / 1000).toFixed(0)}kbps）`,
      detail: {
        codec: video.codec_name,
        resolution: res,
        fps: Number(fps.toFixed(2)),
        bit_rate: vbit,
        pix_fmt: pix,
        profile: video.profile,
        level: video.level,
      },
    });
  } else {
    checks.push({ key: 'video', label: '视频量化', status: 'warn', message: '未检测到视频流', detail: null });
  }

  // 3) 音频补全
  if (audio) {
    const abit = parseInt(audio.bit_rate || '0', 10) || 0;
    const sr = parseInt(audio.sample_rate || '0', 10) || 0;
    const warns = [];
    if (sr && sr < 32000) warns.push('采样率偏低');
    if (abit && abit < 64000) warns.push('音频码率偏低');
    const aStatus = warns.length ? 'warn' : 'pass';
    checks.push({
      key: 'audio',
      label: '音频补全',
      status: aStatus,
      message: warns.length ? warns.join('；') : `音频正常（${audio.codec_name}, ${(sr / 1000).toFixed(1)}kHz, ${audio.channels}ch）`,
      detail: { codec: audio.codec_name, sample_rate: sr, channels: audio.channels, bit_rate: abit },
    });
  } else {
    checks.push({ key: 'audio', label: '音频补全', status: 'warn', message: '未检测到音频流（纯视频，可能影响播出合规）', detail: null });
  }

  // 4) 质检探针（深度）
  const pwarns = [];
  if (fmt && fmt.duration && parseFloat(fmt.duration) > 0 && parseFloat(fmt.duration) < 1) {
    pwarns.push('时长异常（<1s）');
  }
  if (video && video.r_frame_rate && video.avg_frame_rate && video.r_frame_rate !== video.avg_frame_rate) {
    pwarns.push('帧率不稳定（r_frame_rate≠avg_frame_rate）');
  }
  if (!fmt || !fmt.bit_rate) pwarns.push('缺少总码率信息');
  checks.push({
    key: 'probe',
    label: '质检探针',
    status: pwarns.length ? 'warn' : 'pass',
    message: pwarns.length ? pwarns.join('；') : '深度探针无异常',
    detail: { duration: fmt && fmt.duration, nb_streams: streams.length },
  });

  // 5) 报告汇总
  const order = { pass: 0, warn: 1, fail: 2 };
  const overall = checks.reduce(
    (acc, c) => (order[c.status] > order[acc] ? c.status : acc),
    'pass'
  );
  let score = 100;
  checks.forEach((c) => {
    if (c.status === 'warn') score -= 15;
    if (c.status === 'fail') score -= 60;
  });
  score = Math.max(0, score);
  checks.push({
    key: 'summary',
    label: '综合评估',
    status: overall,
    message: `综合判定：${overall === 'pass' ? '通过' : overall === 'warn' ? '告警' : '不通过'}（健康分 ${score}/100）`,
    detail: { score },
  });

  return {
    roomId: room.id,
    roomName: room.name,
    stream: room.stream,
    url,
    checkedAt: new Date().toISOString(),
    execStatus,
    overall,
    score,
    checks,
    raw: raw || null,
  };
}

// onProgress({ stage, message, percent }) 用于 SSE 实时推送
// 第三参数 opts.runOnceImpl 为可选依赖注入点（默认真实 runOnceImpl，经 ffmpeg 服务派发）：
// 仅测试用，用于在不依赖 docker 守护进程的情况下验证端到端流程（命令构造→输出回传解析→落盘→降级）。
export async function runQualityCheck(room, onProgress, opts = {}) {
  const injectedRunOnce = opts.runOnceImpl || runOnceImpl; // 注入点（默认真实 runOnceImpl）
  const emit = (stage, message, percent) => {
    if (onProgress) onProgress({ stage, message, percent });
  };
  ensureDirs();
  emit('queued', `已加入质检队列：${room.name || room.id}`, 10);
  const url = getProbeUrl(room);
  const name = `q-${room.id}-${Date.now().toString(36)}`;
  const outFile = `/record/quality/${name}.json`;
  const cmd = `ffprobe -v error -print_format json -show_format -show_streams -show_error -of json "${url}" > "${outFile}" 2>&1`;

  let report;
  try {
    emit('probing', '正在 ffmpeg 容器内执行 ffprobe 探测…', 40);
    const { status } = await injectedRunOnce({ name, cmd, timeoutMs: 30000 });
    const execStatus = status === 'exited' ? 'ok' : status; // 'dead' | 'gone' | 'error'
    emit('parsing', '探测完成，正在解析五项指标…', 80);
    const hostFile = path.join(QUALITY_HOST_DIR, `${name}.json`);
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
    } catch {
      raw = null;
    }
    fs.rmSync(hostFile, { force: true });
    report = buildReport(room, url, raw, execStatus);
  } catch {
    report = buildReport(room, url, null, 'error');
  }
  emit('saving', '正在落盘报告并追加历史…', 95);
  fs.writeFileSync(reportPath(room.id), JSON.stringify(report, null, 2));
  appendHistory(room.id, {
    checkedAt: report.checkedAt,
    overall: report.overall,
    score: report.score,
  });
  emit('done', `质检完成：${report.overall}`, 100);
  return report;
}

export function getReport(roomId) {
  try {
    return JSON.parse(fs.readFileSync(reportPath(roomId), 'utf8'));
  } catch {
    return null;
  }
}

// 报告 + 历史打包，供 GET 接口一次返回
export function getQualityBundle(roomId) {
  const report = getReport(roomId);
  return {
    report,
    history: getHistory(roomId),
  };
}

// 批量巡检：对多个房间并发执行（受并发上限约束），onProgress 可接收聚合事件
export async function runQualityBatch(rooms, { concurrency = 4, onProgress } = {}) {
  const results = [];
  let done = 0;
  const total = rooms.length;
  const summary = { pass: 0, warn: 0, fail: 0, error: 0, none: 0 };

  const worker = async (room) => {
    try {
      const report = await runQualityCheck(room, (ev) => {
        if (onProgress) onProgress({ roomId: room.id, ...ev });
      });
      results.push({
        roomId: room.id,
        roomName: room.name,
        overall: report.overall,
        score: report.score,
        checkedAt: report.checkedAt,
      });
      summary[report.overall] = (summary[report.overall] || 0) + 1;
    } catch (e) {
      results.push({ roomId: room.id, roomName: room.name, overall: 'error', score: 0, error: e.message });
      summary.error += 1;
    } finally {
      done += 1;
      if (onProgress) onProgress({ stage: 'batch', done, total });
    }
  };

  // 简单并发池
  const queue = [...rooms];
  const runners = [];
  for (let i = 0; i < Math.min(concurrency, total); i += 1) {
    runners.push(
      (async () => {
        while (queue.length) {
          const room = queue.shift();
          if (room) await worker(room);
        }
      })()
    );
  }
  await Promise.all(runners);

  results.sort((a, b) => b.score - a.score);
  return { total, results, summary };
}
