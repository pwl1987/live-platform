// 转码管理 - 外挂 ffmpeg 容器做多码率转码
// ZLM 开源版不含转码（专业版才有），这里用 ffmpeg 容器实现
// Story 3-1：转码命令集中为可配置项（TRANSCODE_*，见 lib/tuning.js），
//   支持硬件加速探测（vaapi/nvenc）失败回退软件 x264，GOP/超低延迟/CRF/码率控制。
import { createCrudStore } from './store.js';
import { dispatchJob, cancelJobDispatch, queryJobStatus, useJobSubmit } from './job-dispatch.js';
import { getCapabilities } from './ffmpeg-client.js';
import { buildOverlayFilter } from './overlay-manager.js';
import { getTuning } from './tuning.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const store = createCrudStore('transcodes.json', []);

// ===== 纯函数：构建 ffmpeg 转码命令参数（便于单测，不触达 docker.sock / ffmpeg）=====
// 软件编码：libx264 + preset + tune=zerolatency，VBV 码率控制或 CRF 模式。
// 硬件编码：h264_nvenc / h264_vaapi，自动注入对应 -hwaccel；失败回退由调用方决定。
// 智能缩放：保留宽高比，不足处填充黑边，统一 yuv420p，兼容播放器。
export function buildTranscodeArgs(params = {}) {
  const {
    srcUrl, dstUrl,
    preset = 'veryfast', vbitrate = 1000, abitrate = 64,
    resolution = '1280x720', fps = 25, gopMult = 2,
    tune = 'zerolatency', maxrate = 0, bufsize = 0, crf = 0,
    hwEncoder = null, profile = null, threads = 0, acodec = 'aac', ar = 0,
  } = params;

  if (!srcUrl || !dstUrl) throw new Error('srcUrl 与 dstUrl 必填');

  const gop = Math.max(1, Math.round(Number(fps) * Number(gopMult)));
  const args = ['-re', '-i', srcUrl];

  // 硬件加速解码侧
  if (hwEncoder === 'h264_vaapi') {
    args.push('-hwaccel', 'vaapi', '-vaapi_device', '/dev/dri/renderD128');
  } else if (hwEncoder === 'h264_nvenc') {
    args.push('-hwaccel', 'cuda');
  }

  // 编码侧
  args.push('-c:v', hwEncoder || 'libx264');
  if (!hwEncoder) {
    args.push('-preset', preset, '-tune', tune);
    if (profile) args.push('-profile:v', profile);
  } else if (hwEncoder === 'h264_nvenc') {
    args.push('-preset', preset, '-tune', 'll');
  }
  // h264_vaapi 不支持 preset/tune，跳过

  // 码率 / 质量
  if (crf > 0) {
    args.push('-crf', String(crf));
  } else {
    args.push('-b:v', `${vbitrate}k`);
    const mr = maxrate > 0 ? maxrate : Math.round(vbitrate * 1.2);
    const bs = bufsize > 0 ? bufsize : Math.round(vbitrate * 2);
    args.push('-maxrate', `${mr}k`, '-bufsize', `${bs}k`);
  }

  // 智能缩放 + 像素格式
  const [w, h] = String(resolution).toLowerCase().split('x');
  args.push('-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`);
  args.push('-r', String(fps), '-g', String(gop), '-pix_fmt', 'yuv420p');
  if (threads > 0) args.push('-threads', String(threads));

  // 音频
  args.push('-c:a', acodec, '-b:a', `${abitrate}k`);
  if (ar > 0) args.push('-ar', String(ar));
  args.push('-f', 'flv', dstUrl);
  return args;
}

// ===== 硬件加速可用性探测（失败/不可用时回退 null = 软件 x264）=====
// 仅在真实需要且 ffmpeg 可用时返回编码器名；任何异常都保守回退软件，避免阻塞播出。
async function hasHwaccel(name) {
  try {
    const { stdout } = await execFileP('ffmpeg', ['-hide_banner', '-hwaccels'], { timeout: 5000 });
    return stdout.split('\n').some((l) => l.trim().toLowerCase() === name);
  } catch {
    return false; // 无 ffmpeg 或探测失败 → 回退软件
  }
}

// 单测可经 __setCapabilities 注入，验证 detectHwAccel 服务侧探测（无需真实 socket）。
let _getCapabilities = getCapabilities;
export function __setCapabilities(fn) {
  _getCapabilities = fn || getCapabilities;
}

export async function detectHwAccel(preferred = 'auto') {
  if (!preferred || preferred === 'none') return null;
  // 显式指定：信任操作人员配置（容器内置 ffmpeg 即具备对应能力）
  if (preferred === 'nvenc') return 'h264_nvenc';
  if (preferred === 'vaapi') return 'h264_vaapi';
  // auto：探测「真正执行 ffmpeg 的容器」硬件加速能力（R3）。
  // 服务路径优先问服务侧能力；服务不可达回退本地探测，保证 docker 回退路径行为等价。
  if (useJobSubmit()) {
    try {
      const caps = await _getCapabilities({ retries: 0 });
      const list = Array.isArray(caps?.hwaccels) ? caps.hwaccels : [];
      if (list.includes('cuda')) return 'h264_nvenc';
      if (list.includes('vaapi')) return 'h264_vaapi';
      return null;
    } catch {
      // 服务不可达：落入下方本地探测回退
    }
  }
  if (await hasHwaccel('cuda')) return 'h264_nvenc';
  if (await hasHwaccel('vaapi')) return 'h264_vaapi';
  return null;
}

// 解析全局 TRANSCODE_* 与任务级覆盖，构造启动参数
function resolveTranscodeParams(tc) {
  const t = getTuning().transcode;
  return {
    srcUrl: `rtmp://zlm:1935/${tc.app}/${tc.sourceStream}`,
    dstUrl: `rtmp://zlm:1935/${tc.app}/${tc.sourceStream}_${tc.suffix || 'transcode'}`,
    preset: tc.preset || t.TRANSCODE_PRESET,
    vbitrate: tc.vbitrate || t.TRANSCODE_VBITRATE,
    abitrate: tc.abitrate || t.TRANSCODE_ABITRATE,
    resolution: tc.resolution || t.TRANSCODE_RESOLUTION,
    fps: tc.fps || t.TRANSCODE_FPS,
    gopMult: t.TRANSCODE_GOP_MULT,
    tune: t.TRANSCODE_TUNE,
    maxrate: t.TRANSCODE_MAXRATE,
    bufsize: t.TRANSCODE_BUFSIZE,
    crf: t.TRANSCODE_CRF,
    threads: t.TRANSCODE_THREADS,
  };
}

// 启动转码容器
export async function startTranscode(tc) {
  const params = resolveTranscodeParams(tc);
  const hwEncoder = await detectHwAccel(getTuning().transcode.TRANSCODE_HWACCEL);
  const cmd = buildTranscodeArgs({ ...params, hwEncoder });
  // T9 角标最小接线：文字类角标随转码 job 携带（vf 模式追加到 -vf 链；logo 需图片输入，留后续 story）
  if (tc.overlays && tc.overlays.length) {
    const { videoFilter } = buildOverlayFilter(tc.overlays, { format: 'vf' });
    if (videoFilter) {
      const i = cmd.indexOf('-vf');
      if (i >= 0) cmd[i + 1] = `${cmd[i + 1]},${videoFilter}`;
    }
  }
  const result = await dispatchJob({ type: 'transcode', name: `transcode-${tc.id}`, cmd });
  return { containerId: result.id, containerName: result.containerName || result.id, outputStream: `${tc.sourceStream}_${tc.suffix || 'transcode'}`, hwEncoder };
}

export const transcodes = {
  list: () => store.list(),
  get: (id) => store.get(id),
  add: ({ name, app = 'live', sourceStream, suffix = '720p', vbitrate = 1000, resolution = '1280x720', fps = 25, abitrate = 64, preset = 'veryfast', remark = '' } = {}) => {
    if (!sourceStream) throw new Error('必须指定源流名');
    return store.add({ name, app, sourceStream, suffix, vbitrate, resolution, fps, abitrate, preset, remark, active: false, containerId: null, outputStream: null });
  },
  update: (id, patch) => store.update(id, patch),
  remove: async (id) => {
    const t = store.get(id);
    if (t?.active) await cancelJobDispatch(`transcode-${id}`);
    return store.remove(id);
  },
  start: async (id) => {
    const t = store.get(id);
    if (!t) throw new Error('转码任务不存在');
    if (t.active) return t;
    const result = await startTranscode(t);
    return store.update(id, { active: true, ...result });
  },
  stop: async (id) => {
    const t = store.get(id);
    if (!t || !t.active) return t;
    await cancelJobDispatch(`transcode-${id}`);
    return store.update(id, { active: false, containerId: null });
  },
  status: (id) => queryJobStatus(`transcode-${id}`),
};
