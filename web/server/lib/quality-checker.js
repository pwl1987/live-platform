// 一键信号质检（Story 5-1 / FR-F-11）
// 复用 docker-orchestrator（在 ffmpeg 容器内跑 ffprobe），输出经挂载卷回传，
// 随后做五项质检：码流参数 / 视频量化 / 音频补全 / 质检探针 / 报告汇总。
import fs from 'node:fs';
import path from 'node:path';
import { runOnce } from './docker-orchestrator.js';

const QUALITY_DIR = path.join(process.env.CONFIG_PATH || '/app/config', 'runtime', 'quality');
const QUALITY_HOST_DIR = path.join(
  process.env.HOST_CONFIG_PATH || '/home/ubuntu/live-platform/config',
  'runtime',
  'quality'
);

function reportPath(roomId) {
  return path.join(QUALITY_DIR, `${roomId}.json`);
}

function ensureDirs() {
  fs.mkdirSync(QUALITY_DIR, { recursive: true });
  fs.mkdirSync(QUALITY_HOST_DIR, { recursive: true });
}

// 内部 ZLM RTMP 拉流地址（ffmpeg 容器与 zlm 同网络）
export function getProbeUrl(room) {
  const port = process.env.ZLM_RTMP_PORT || '1935';
  const app = room.app || 'live';
  return `rtmp://zlm:${port}/${app}/${room.stream}`;
}

function parseRate(r) {
  if (!r || typeof r !== 'string') return parseFloat(r) || 0;
  if (!r.includes('/')) return parseFloat(r) || 0;
  const [a, b] = r.split('/').map(Number);
  return b ? a / b : a;
}

function buildReport(room, url, raw, execStatus) {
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

export async function runQualityCheck(room) {
  ensureDirs();
  const url = getProbeUrl(room);
  const name = `q-${room.id}`;
  const outFile = `/out/${name}.json`;
  const cmd = `ffprobe -v error -print_format json -show_format -show_streams -show_error -of json "${url}" > "${outFile}" 2>&1`;

  let execStatus = 'ok';
  let raw = null;
  try {
    const { status } = await runOnce({ name, cmd, timeoutMs: 30000 });
    execStatus = status === 'exited' ? 'ok' : status; // 'dead' | 'gone' | 'error'
    const hostFile = path.join(QUALITY_HOST_DIR, `${name}.json`);
    try {
      raw = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
    } catch {
      raw = null;
    }
    fs.rmSync(hostFile, { force: true });
  } catch (e) {
    execStatus = 'error';
    raw = null;
  }

  const report = buildReport(room, url, raw, execStatus);
  fs.writeFileSync(reportPath(room.id), JSON.stringify(report, null, 2));
  return report;
}

export function getReport(roomId) {
  try {
    return JSON.parse(fs.readFileSync(reportPath(roomId), 'utf8'));
  } catch {
    return null;
  }
}
