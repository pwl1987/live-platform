// 房间管理（核心）- 四状态机播出引擎
// pending(未开始) → ready(预直播/推垫片) → live(直播中) → ended(已结束)
import { createCrudStore } from './store.js';
import * as zlm from './zlm-client.js';
import { createAndStart, removeContainer } from './docker-orchestrator.js';
import { buildTranscodeArgs, detectHwAccel } from './transcode-manager.js';
import { getTuning } from './tuning.js';
import { stopDelay } from './delay-manager.js';
import { stopAudioNormalize, stopAudioMonitor } from './audio-manager.js';
import { stopSwitcher } from './switcher-manager.js';
import { assertCronSource, assertCronConfig } from './cron-utils.js';
import fs from 'fs';
import path from 'path';

const store = createCrudStore('rooms.json', []);
const LIST_DIR = process.env.CONFIG_PATH ? path.join(process.env.CONFIG_PATH, 'playlists') : '/tmp/lp-lists';
if (!fs.existsSync(LIST_DIR)) fs.mkdirSync(LIST_DIR, { recursive: true });

// 源监控定时器（房间id → setTimeout）
const sourceMonitors = new Map();

function defaultRoom({ name, stream, remark }) {
  const id = `room_${Date.now().toString(36)}`;
  return {
    id,
    name: name || `直播间 ${id.slice(-4)}`,
    stream: stream || id,
    remark,
    status: 'pending',   // pending | ready | live | ended
    createdAt: new Date().toISOString(),
    // 定时
    schedule: null,       // { startCron, stopCron }
    // 垫片（预直播用）
    filler: null,         // { type:'image'|'video', file, text }
    // 各功能配置
    source: null,         // { mode:'push'|'pull', type, url, active }
    epg: null,            // { programs:[], loop:'none'|'daily'|'weekly', active }
    forwards: [],         // [{ name, url, schema, useTranscode, transcodeId }]
    record: null,         // { mode:'manual'|'live'|'single'|'daily'|'weekly', startCron, stopCron, rename, useTranscode }
    insert: null,         // { adFile, mode, schedule, active }
    transcode: null,      // { codec, profile, gop, vbitrate, resolution, fps, acodec, ar, preset, customArgs, active }
    overlays: [],         // 角标 [{ id, type, config, enabled }]
    // 运行时
    liveStartedAt: null,
    fillerContainer: null,
  };
}

// ============ 状态查询（供 hook 鉴权用）============
export function getRoomStatus(stream) {
  const list = store.list();
  const room = list.find((r) => r.stream === stream);
  return room ? room.status : null;
}
export function getRoomByStream(stream) {
  return store.list().find((r) => r.stream === stream);
}

// ============ 垫片推送 ============
async function startFiller(room) {
  if (!room.filler) return;
  const out = `rtmp://zlm:1935/live/${room.stream}`;
  let cmd;
  if (room.filler.type === 'image') {
    // 图片垫片：循环 + 可选水印文字
    const text = room.filler.text ? `,drawtext=text='${room.filler.text}':fontsize=48:fontcolor=white:box=1:boxcolor=black@0.5:x=(w-text_w)/2:y=(h-text_h)/2` : '';
    cmd = ['-re', '-loop', '1', '-i', room.filler.file,
      '-vf', `scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black${text}`,
      '-r', '25', '-g', '50', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-c:a', 'aac', '-shortest', '-f', 'flv', out];
  } else {
    // 视频垫片：循环播放宣传片
    cmd = ['-re', '-stream_loop', '-1', '-i', room.filler.file, '-c', 'copy', '-f', 'flv', out];
  }
  const result = await createAndStart({ name: `filler-${room.id}`, cmd });
  return { fillerContainer: result.id };
}

async function stopFiller(room) {
  if (room.fillerContainer) await removeContainer(`filler-${room.id}`).catch(() => { });
}

// ============ 拉源/假直播/转推/转码 启停（沿用现有逻辑）============
async function startSource(room) {
  if (!room.source || room.source.mode !== 'pull') return {};
  const { type, url } = room.source;
  if (['rtsp', 'rtmp', 'hls'].includes(type)) {
    const rtpType = type === 'rtsp' ? (room.source.rtpType ?? 0) : undefined;
    const res = await zlm.addStreamProxy({ app: 'live', stream: room.stream, url, ...(rtpType !== undefined ? { rtp_type: rtpType } : {}) });
    return { proxyKey: res.data?.key };
  }
  if (type === 'udp' || type === 'udp_multicast') {
    const res = await zlm.addFFmpegSource({ src_url: url, dst_url: `rtmp://zlm:1935/live/${room.stream}`, timeout_ms: 10000 });
    return { proxyKey: res.data?.key, method: 'ffmpeg' };
  }
  return {};
}
async function stopSource(room) {
  if (room.source?.proxyKey) {
    try { room.source.method === 'ffmpeg' ? await zlm.delFFmpegSource(room.source.proxyKey) : await zlm.delStreamProxy(room.source.proxyKey); } catch { }
  }
}

async function startForwards(room) {
  const keys = [];
  for (const t of room.forwards) {
    if (!t.url) continue;
    const stream = t.useTranscode && room.transcode?.active ? `${room.stream}_tc` : room.stream;
    const res = await zlm.addStreamPusherProxy({ app: 'live', stream, schema: t.schema || 'rtmp', dst_url: t.url });
    keys.push({ url: t.url, name: t.name, key: res.data?.key });
  }
  return { forwardKeys: keys };
}
async function stopForwards(room) {
  for (const k of (room.forwardKeys || [])) { try { await zlm.delStreamPusherProxy(k.key); } catch { } }
}

async function startTranscode(room) {
  if (!room.transcode) return {};
  const tc = room.transcode;
  // 复用 transcode-manager 的优化命令模板（Story 3-1）：TRANSCODE_* 调参 + 硬件加速探测
  const tun = getTuning().transcode;
  const fps = tc.fps || tun.TRANSCODE_FPS;
  const gopMult = tc.gop ? tc.gop / fps : tun.TRANSCODE_GOP_MULT;
  const hwEncoder = await detectHwAccel(tun.TRANSCODE_HWACCEL);
  const cmd = buildTranscodeArgs({
    srcUrl: `rtmp://zlm:1935/live/${room.stream}`,
    dstUrl: `rtmp://zlm:1935/live/${room.stream}_tc`,
    preset: tc.preset || tun.TRANSCODE_PRESET,
    vbitrate: tc.vbitrate || tun.TRANSCODE_VBITRATE,
    abitrate: tun.TRANSCODE_ABITRATE,
    resolution: tc.resolution || tun.TRANSCODE_RESOLUTION,
    fps,
    gopMult,
    tune: tun.TRANSCODE_TUNE,
    maxrate: tun.TRANSCODE_MAXRATE,
    bufsize: tun.TRANSCODE_BUFSIZE,
    crf: tun.TRANSCODE_CRF,
    threads: tun.TRANSCODE_THREADS,
    hwEncoder,
    profile: tc.profile,
    acodec: tc.acodec || 'aac',
    ar: tc.ar || 0,
  });
  if (tc.customArgs) cmd.push(...tc.customArgs.split(' ').filter(Boolean));
  const result = await createAndStart({ name: `tc-${room.id}`, cmd });
  return { containerId: result.id, hwEncoder };
}

// ============ 状态转换 ============
// 6-3 cron 表达式校验：房间 schedule / record 含 startCron/stopCron，
// 在写入层统一校验（之前仅 record-scheduler 校验，房间侧缺失，无效 cron 被静默忽略）。
function validateCron(data) {
  if (!data || typeof data !== 'object') return;
  assertCronSource(data.schedule, '定时(schedule)');
  if (data.record && typeof data.record === 'object') assertCronConfig(data.record, '录制(record)');
}

export const rooms = {
  list: () => store.list(),
  get: (id) => store.get(id),
  add: (data) => { validateCron(data); return store.add(defaultRoom(data)); },
  update: (id, patch) => { validateCron(patch); return store.update(id, patch); },
  remove: async (id) => { const r = store.get(id); if (r) await stopAll(r); return store.remove(id); },

  // 设置功能配置
  setFeature: (id, feature, config) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (feature === 'schedule') assertCronSource(config, '定时(schedule)');
    if (feature === 'record') assertCronConfig(config, '录制(record)');
    return store.update(id, { [feature]: config });
  },

  // ====== 状态转换 ======
  // pending → ready（就绪，推垫片）
  ready: async (id) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (room.status !== 'pending' && room.status !== 'ended') throw new Error(`当前状态 ${room.status} 不能就绪`);
    let extra = {};
    if (room.filler) extra = await startFiller(room);
    store.update(id, { status: 'ready', ...extra });
    return store.get(id);
  },

  // ready → live（启动直播）
  start: async (id) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (room.status !== 'ready' && room.status !== 'ended') throw new Error(`当前状态 ${room.status} 不能启动`);
    // 停垫片
    await stopFiller(room);
    store.update(id, { status: 'live', fillerContainer: null, liveStartedAt: new Date().toISOString() });
    // 启动各功能
    try {
      if (room.source?.mode === 'pull') store.update(id, { source: { ...room.source, ...(await startSource(store.get(id))) } });
      if (room.transcode) store.update(id, { transcode: { ...room.transcode, active: true, ...(await startTranscode(store.get(id))) } });
      if (room.forwards?.length) store.update(id, { forwardKeys: (await startForwards(store.get(id))).proxyKeys || [] });
      if (room.record?.mode === 'live') await zlm.startRecord({ app: 'live', stream: room.stream }).catch(() => { });
    } catch (e) { console.error('[room] start features error:', e.message); }
    // 启动源监控
    startSourceMonitor(id);
    return store.get(id);
  },

  // live → ended（结束直播）
  stop: async (id) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (room.status !== 'live') throw new Error(`当前状态 ${room.status} 不能结束`);
    stopSourceMonitor(id);
    await stopAll(room);
    store.update(id, { status: 'ended', liveStartedAt: null });
    return store.get(id);
  },

  // ended → ready（重新准备）
  reset: async (id) => {
    const room = store.get(id);
    if (!room || room.status !== 'ended') throw new Error('仅已结束状态可重新准备');
    let extra = {};
    if (room.filler) extra = await startFiller(room);
    store.update(id, { status: 'ready', ...extra });
    return store.get(id);
  },

  // 停止某功能（手动控制用）
  stopFeature: async (id, feature) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (feature === 'source') await stopSource(room), store.update(id, { source: { ...room.source, active: false, proxyKey: null } });
    else if (feature === 'forwards') await stopForwards(room), store.update(id, { forwardKeys: [] });
    else if (feature === 'transcode') await removeContainer(`tc-${id}`).catch(() => { }), store.update(id, { transcode: { ...room.transcode, active: false } });
    else if (feature === 'record') await zlm.stopRecord({ app: 'live', stream: room.stream }).catch(() => { });
    return store.get(id);
  },
};

// 源断开监控：live 状态无流超 60 秒自动 ended
function startSourceMonitor(id) {
  stopSourceMonitor(id);
  const timer = setInterval(async () => {
    const room = store.get(id);
    if (!room || room.status !== 'live') { stopSourceMonitor(id); return; }
    try {
      const res = await zlm.getMediaInfo({ app: 'live', stream: room.stream, schema: 'rtmp' });
      const online = res.data?.online;
      if (!online) {
        console.log(`[room] ${room.stream} 源断开，60秒后自动结束`);
        setTimeout(() => {
          const r = store.get(id);
          if (r && r.status === 'live') rooms.stop(id).catch(() => { });
        }, 60000);
        stopSourceMonitor(id);
      }
    } catch { }
  }, 30000);
  sourceMonitors.set(id, timer);
}
function stopSourceMonitor(id) {
  const t = sourceMonitors.get(id);
  if (t) clearInterval(t), sourceMonitors.delete(id);
}

async function stopAll(room) {
  await stopFiller(room);
  await stopSource(room);
  await stopForwards(room);
  await removeContainer(`tc-${room.id}`).catch(() => { });
  // 清理延时/音频/切播编排容器
  await stopDelay(room.stream).catch(() => { });
  await stopAudioNormalize(room.stream).catch(() => { });
  stopAudioMonitor(room.stream);
  await stopSwitcher(room.stream).catch(() => { });
  try { await zlm.stopRecord({ app: 'live', stream: room.stream }); } catch { }
}
