// 内容级探针（Story 3.3 / FR-11）：黑场/静音/卡顿检测 + 解析
// 探测能力下沉 lib 层，经 ffmpeg-safe.runChild 执行（AD-7/AD-11/AD-14）；
// manager 不 import child_process，经 _detectContent 注入接缝调用。
import { runChild, validateStreamUrl } from './ffmpeg-safe.js';

// runChild 注入接缝（默认用 ffmpeg-safe.runChild；测试桩化避免真实 ffmpeg 进程，AD-14）
let _runChild = runChild;
export function __setRunChild(fn) { _runChild = fn; }
export function __resetRunChild() { _runChild = runChild; }

// 构造 ffmpeg 内容探测参数数组（纯函数，便于单测；参数数组化，无 shell 拼接，AD-11）
export function buildContentProbeArgs(url, opts = {}) {
  const durationSec = Math.max(1, Math.round((opts.durationMs ?? 3000) / 1000));
  const blackDuration = opts.blackDuration ?? 0.5;
  const blackPixTh = opts.blackPixThreshold ?? 0.10;
  const silenceDb = opts.silenceDb ?? -50;
  const silenceDuration = opts.silenceDuration ?? 0.5;
  const freezeDuration = opts.freezeDuration ?? 0.5;
  const freezeNoise = opts.freezeNoise ?? 0.003;
  return [
    '-i', url,
    '-t', String(durationSec),
    '-vf', `blackdetect=d=${blackDuration}:pix_th=${blackPixTh},freezedetect=d=${freezeDuration}:n=${freezeNoise}`,
    '-af', `silencedetect=n=${silenceDb}dB:d=${silenceDuration}`,
    '-f', 'null', '-',
  ];
}

// 解析 ffmpeg stderr，提取内容异常（纯函数，便于单测）。
// blackdetect/silencedetect/freezedetect 在检测到异常时输出 *_duration 行，
// 累加各类异常时长，汇总成 reasons 供排查（FR-11.4）。
export function parseDetectOutput(stderr = '') {
  const text = String(stderr);
  const durations = { black: 0, silence: 0, freeze: 0 };
  for (const m of text.matchAll(/black_duration:([\d.]+)/g)) durations.black += parseFloat(m[1]) || 0;
  for (const m of text.matchAll(/silence_duration:([\d.]+)/g)) durations.silence += parseFloat(m[1]) || 0;
  for (const m of text.matchAll(/freeze_duration:([\d.]+)/g)) durations.freeze += parseFloat(m[1]) || 0;
  const reasons = [];
  if (durations.black > 0) reasons.push(`blackout(${durations.black.toFixed(1)}s)`);
  if (durations.silence > 0) reasons.push(`silence(${durations.silence.toFixed(1)}s)`);
  if (durations.freeze > 0) reasons.push(`freeze(${durations.freeze.toFixed(1)}s)`);
  return {
    blackout: durations.black > 0,
    silence: durations.silence > 0,
    freeze: durations.freeze > 0,
    reasons,
    durations,
  };
}

// 检测内容级异常：拉流 durationMs 秒，解析 stderr。
// 探测失败（ffmpeg 报错 / 超时）由 runChild 抛错，调用方保守处理（FR-11.5 不触发切垫片）。
export async function detectContentAnomaly(rawUrl, opts = {}) {
  const url = validateStreamUrl(rawUrl);
  const args = buildContentProbeArgs(url, opts);
  const timeoutMs = opts.timeoutMs ?? (opts.durationMs ?? 3000) + 3000;
  const { stderr } = await _runChild('ffmpeg', args, { timeout: timeoutMs });
  return parseDetectOutput(stderr);
}
