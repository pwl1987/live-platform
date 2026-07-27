// 房间管理（核心）- 四状态机播出引擎
// pending(未开始) → ready(预直播/推垫片) → live(直播中) → ended(已结束)
import { createCrudStore } from './store.js';
import * as zlm from './zlm-client.js';
import { dispatchJob, cancelJobDispatch, adoptJob, queryJobStatus } from './job-dispatch.js';
import { checkFfmpegService } from './ffmpeg-client.js';
import { buildTranscodeArgs, detectHwAccel } from './transcode-manager.js';
import { getTuning } from './tuning.js';
import { stopDelay } from './delay-manager.js';
import { stopAudioNormalize, stopAudioMonitor } from './audio-manager.js';
import { safeProbeStream, escapeFilterText, validateRoomStreamName } from './ffmpeg-safe.js';
import { detectContentAnomaly } from './content-probe.js';
import { assertCronSource, assertCronConfig } from './cron-utils.js';
import fs from 'fs';
import path from 'path';

const store = createCrudStore('rooms.json', []);
const LIST_DIR = process.env.CONFIG_PATH ? path.join(process.env.CONFIG_PATH, 'playlists') : '/tmp/lp-lists';
if (!fs.existsSync(LIST_DIR)) fs.mkdirSync(LIST_DIR, { recursive: true });

// 源监控定时器（房间id → setTimeout）
const sourceMonitors = new Map();
// 兜底 debounce 定时器（房间id → setTimeout），断源去抖后触发 fallback
const fallbackTimers = new Map();
// 内容异常去抖定时器（房间id → {since}），内容级探测持续异常达阈值才触发 fallback（FR-11.3）
const contentAnomalyTimers = new Map();
function clearContentAnomaly(id) {
  const t = contentAnomalyTimers.get(id);
  if (t) contentAnomalyTimers.delete(id);
}

// ---- 注入接缝：便于单测经 __setDeps 隔离 zlm / ffmpeg 服务派发 / docker 编排 ----
let _zlm = zlm;
let _dispatchJob = dispatchJob;
let _cancelJobDispatch = cancelJobDispatch;
let _probeStream = safeProbeStream;
let _detectContent = detectContentAnomaly;
let _adoptJob = adoptJob;
let _queryJobStatus = queryJobStatus;
let _checkFfmpegService = checkFfmpegService;
export function __setDeps(deps = {}) {
  if (deps.zlm) _zlm = deps.zlm;
  if (deps.dispatchJob) _dispatchJob = deps.dispatchJob;
  if (deps.cancelJobDispatch) _cancelJobDispatch = deps.cancelJobDispatch;
  if (deps.probeStream) _probeStream = deps.probeStream;
  if (deps.detectContent) _detectContent = deps.detectContent;
  if (deps.adoptJob) _adoptJob = deps.adoptJob;
  if (deps.queryJobStatus) _queryJobStatus = deps.queryJobStatus;
  if (deps.checkFfmpegService) _checkFfmpegService = deps.checkFfmpegService;
}
export function __resetDeps() {
  _zlm = zlm;
  _dispatchJob = dispatchJob;
  _cancelJobDispatch = cancelJobDispatch;
  _probeStream = safeProbeStream;
  _detectContent = detectContentAnomaly;
  _adoptJob = adoptJob;
  _queryJobStatus = queryJobStatus;
  _checkFfmpegService = checkFfmpegService;
}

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
    switcher: null,       // { current:0|1|2, autoFailover, mainUrl, backupUrl, slateText, outStream }（FR-10.1）
    contentProbe: null,   // { enabled?, blackDuration?, silenceDb?, freezeDuration? }（FR-11，内容级探测配置；有 filler 默认启用）
    // 运行时
    liveStartedAt: null,
    fillerContainer: null,
    fillerActive: false,   // 断源兜底中（观众看到的是垫片而非主源）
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
  if (!room.filler) return {};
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
  // FR-9.1：垫片经 ffmpeg 常驻服务派发（替代 docker createAndStart），与其他功能同源（AD-7）
  const result = await _dispatchJob({ type: 'filler', name: `filler-${room.id}`, cmd });
  return { fillerContainer: result.id || `filler-${room.id}` };
}

async function stopFiller(room) {
  if (room.fillerContainer) await _cancelJobDispatch(`filler-${room.id}`).catch(() => { });
}

// ============ 切播内建状态机（FR-10 / AD-13）============
// 取代旧 switcher-manager：切播状态单一归属 room.switcher，room-manager 是唯一可变更者。
const SWITCH_TARGETS = { MAIN: 0, BACKUP: 1, SLATE: 2 };
const SWITCH_TARGET_VALUES = new Set(Object.values(SWITCH_TARGETS));
// 切播监控定时器（roomId → setInterval），仅内存持有（不可序列化）
const switchMonitors = new Map();

// 生成垫片信号（彩条 + "信号中断" 文字 + 1kHz 测试音），统一走 escapeFilterText 转义
function buildSlateFilter(text = '信号中断 SIGNAL LOST') {
  const safeText = escapeFilterText(text);
  return {
    video: `smptebars=size=1280x720:rate=25,drawtext=text='${safeText}':fontsize=48:fontcolor=white:box=1:boxcolor=black@0.6:x=(w-text_w)/2:y=(h-text_h)/2`,
    audio: 'sine=frequency=1000:sample_rate=48000',
  };
}

// 启动切播编排：主路/备路/垫片三选一，输出到 live/<stream>_pgm（节目流）
async function startSwitcher(room, opts = {}) {
  validateRoomStreamName(room.stream);
  const { mainUrl, backupUrl, slateText, autoFailover = true, initialMap = 0 } = opts;
  if (!mainUrl) throw new Error('需要主路地址');
  const outStream = `${room.stream}_pgm`;
  const outUrl = `rtmp://zlm:1935/live/${outStream}`;
  const slate = buildSlateFilter(slateText);
  const hasBackup = !!backupUrl;
  const vInputs = hasBackup ? 3 : 2;
  const filter = hasBackup
    ? `[0:v][1:v][2:v]streamselect@vsel=inputs=${vInputs}:map=${initialMap}[v];[0:a][1:a][3:a]astreamselect@asel=inputs=3:map=${initialMap}[a]`
    : `[0:v][2:v]streamselect@vsel=inputs=2:map=${initialMap}[v];[0:a][3:a]astreamselect@asel=inputs=2:map=${initialMap}[a]`;
  const inputs = [
    ['-i', mainUrl],
    backupUrl ? ['-i', backupUrl] : ['-f', 'lavfi', '-i', `nullsrc=s=1280x720:r=25`],
    ['-f', 'lavfi', '-i', slate.video],
    ['-f', 'lavfi', '-i', slate.audio],
  ];
  const cmd = [
    ...inputs.flat(),
    '-filter_complex', filter,
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '50',
    '-c:a', 'aac', '-f', 'flv', outUrl,
  ];
  // FR-10.3：切播 ffmpeg 经 dispatchJob（type:'switch'），与 Epic 2 同源（AD-7）
  const result = await _dispatchJob({ type: 'switch', name: `switch-${room.stream}`, cmd });
  const state = { current: initialMap, autoFailover, mainUrl, backupUrl, slateText, outStream };
  stopFailoverMonitor(room.id);
  store.update(room.id, { switcher: state });
  if (autoFailover) startFailoverMonitor(room.id);
  return { containerId: result.id, ...state };
}

// 动态切换（去 docker/zmq）：重启切播 job 改 map（R1）
async function applySwitch(room, target) {
  const num = Number(target);
  if (!SWITCH_TARGET_VALUES.has(num)) throw new Error(`非法的切播目标: ${num}`);
  if (!room.switcher) throw new Error('切播未运行');
  const { mainUrl, backupUrl, slateText, autoFailover } = room.switcher;
  await stopSwitcher(room.id);
  const fresh = store.get(room.id);
  await startSwitcher(fresh, { mainUrl, backupUrl, slateText, autoFailover, initialMap: num });
  console.log(`[switcher] ${room.stream} 切到 ${['主路', '备路', '垫片'][num]}`);
  return store.get(room.id)?.switcher;
}

// 主路健康检查 + 自动故障切换（FR-10.5）：探测走 libs 层 ffmpeg-safe（AD-14）
function startFailoverMonitor(id) {
  stopFailoverMonitor(id);
  const timer = setInterval(async () => {
    const room = store.get(id);
    if (!room || !room.switcher) { stopFailoverMonitor(id); return; }
    try {
      await _probeStream(room.switcher.mainUrl, { timeoutMs: 5000 });
      if (room.switcher.current !== 0) {
        console.log(`[switcher] ${room.stream} 主路恢复，切回主路`);
        await applySwitch(room, 0);
      }
    } catch {
      if (room.switcher.current === 0) {
        const target = room.switcher.backupUrl ? 1 : 2;
        console.log(`[switcher] ${room.stream} 主路异常，切到 ${['', '备路', '垫片'][target]}`);
        await applySwitch(room, target);
      }
    }
  }, Number(process.env.SWITCH_FAILOVER_INTERVAL_MS || 10000));
  switchMonitors.set(id, timer);
}
function stopFailoverMonitor(id) {
  const t = switchMonitors.get(id);
  if (t) clearInterval(t), switchMonitors.delete(id);
}

async function stopSwitcher(id) {
  const room = store.get(id);
  if (!room) return;
  stopFailoverMonitor(id);
  await _cancelJobDispatch(`switch-${room.stream}`).catch(() => { });
  store.update(id, { switcher: null });
}

function getSwitcherState(id) {
  const room = store.get(id);
  return room?.switcher || null;
}

// 启动恢复：仅恢复状态查询，监控 timer 需重新激活（与旧 restoreSwitchers 行为一致）
export function restoreSwitchers() {
  for (const r of store.list()) {
    if (r.switcher && r.switcher.autoFailover) {
      startFailoverMonitor(r.id);
      console.log(`[switcher] 恢复状态: ${r.stream} current=${r.switcher.current}`);
    }
  }
}

// Story 4.1：web 重启后恢复房间状态机并 adopt-aware 续播（FR-12.1~12.7）
// - restoreSwitchers 先重挂切播 failover（FR-12.5）
// - live 房间重挂源断开监控（startSourceMonitor）与 ZLM 侧幂等资源（FR-12.1/12.4）
// - 对 ffmpeg job（transcode/switch/filler）先查 ffmpeg 服务：在跑则 adopt（不重复派发），否则 re-dispatch 续播（衔接 4.3 宁 adopt 不 kill）
export async function restoreRooms() {
  // 切播 failover 监控先恢复（FR-12.5）
  restoreSwitchers();

  for (const room of store.list()) {
    try {
      if (room.status === 'live') {
        // 重挂源断开兜底监控（FR-12.1 / NFR-AVAIL-01）
        startSourceMonitor(room.id);

        // ZLM 侧幂等资源重挂（FR-12.4）：ZLM 按 stream key 幂等，重复调用安全
        if (room.source?.mode === 'pull') {
          try {
            const src = await startSource(room);
            if (src?.proxyKey) store.update(room.id, { source: { ...room.source, proxyKey: src.proxyKey } });
          } catch (e) {
            console.warn(`[room] restoreRooms 房间 ${room.id} 恢复源代理失败: ${e.message}`);
          }
        }
        if (Array.isArray(room.forwards) && room.forwards.length) {
          try {
            const fwd = await startForwards(room);
            if (fwd?.forwardKeys) store.update(room.id, { forwardKeys: fwd.forwardKeys });
          } catch (e) {
            console.warn(`[room] restoreRooms 房间 ${room.id} 恢复转推失败: ${e.message}`);
          }
        }
        if (room.record?.mode === 'live') {
          try {
            await _zlm.startRecord({ app: 'live', stream: room.stream });
          } catch (e) {
            console.warn(`[room] restoreRooms 房间 ${room.id} 恢复录制失败: ${e.message}`);
          }
        }

        // ffmpeg job adopt-aware（FR-12.3）
        if (room.transcode?.active) {
          await restoreJob(`tc-${room.id}`, 'transcode', async () => {
            const t = await startTranscode(room);
            store.update(room.id, { transcode: { ...room.transcode, active: true, ...t } });
          });
        }
        if (room.switcher) {
          await restoreJob(`switch-${room.stream}`, 'switch', async () => {
            const s = room.switcher;
            await startSwitcher(room, {
              mainUrl: s.mainUrl, backupUrl: s.backupUrl, slateText: s.slateText,
              autoFailover: s.autoFailover, initialMap: s.current,
            });
          });
        }
        // 断源兜底中：filler 仍在 ffmpeg 服务运行，adopt 或 redispatch（FR-12.3）
        if (room.fillerActive && room.filler) {
          await restoreJob(`filler-${room.id}`, 'fake-live', async () => {
            const extra = await startFiller(room);
            store.update(room.id, extra);
          });
        }
      } else if (room.status === 'ready' && room.filler) {
        // ready 房间：垫片应在 ffmpeg 服务运行（FR-12.3）
        await restoreJob(`filler-${room.id}`, 'fake-live', async () => {
          const extra = await startFiller(room);
          store.update(room.id, extra);
        });
      }
    } catch (e) {
      // 单房间恢复异常隔离：绝不影响其他房间与 web 启动（FR-12.7）
      console.error(`[room] restoreRooms 恢复房间 ${room.id} 失败: ${e.message}`);
    }
  }
}

// 单个 ffmpeg job 的恢复：先探活在跑与否，在跑则 adopt（不重复派发），否则 re-dispatch 续播。
// ffmpeg 服务不可达时降级跳过（不阻塞启动，留待 Story 4.2 reconcile 兜底）。
async function restoreJob(name, type, reDispatchFn) {
  let up;
  try {
    const svc = await _checkFfmpegService();
    up = !!(svc && svc.ok);
  } catch {
    up = false;
  }
  if (!up) {
    console.warn(`[room] restoreJob ${name}: ffmpeg 服务不可达，跳过 adopt/续播（降级，留待 reconcile）`);
    return;
  }
  let st;
  try {
    st = await _queryJobStatus(name);
  } catch {
    st = 'unknown';
  }
  if (st === 'running') {
    _adoptJob(name, type);
    console.log(`[room] restoreJob ${name}: adopt 在跑 job（type=${type}）`);
  } else {
    try {
      await reDispatchFn();
      console.log(`[room] restoreJob ${name}: 重新派发续播（原状态=${st}）`);
    } catch (e) {
      console.error(`[room] restoreJob ${name}: 重新派发失败: ${e.message}`);
    }
  }
}

// ============ 拉源/假直播/转推/转码 启停（沿用现有逻辑）============
async function startSource(room) {
  if (!room.source || room.source.mode !== 'pull') return {};
  const { type, url } = room.source;
  if (['rtsp', 'rtmp', 'hls'].includes(type)) {
    const rtpType = type === 'rtsp' ? (room.source.rtpType ?? 0) : undefined;
    const res = await _zlm.addStreamProxy({ app: 'live', stream: room.stream, url, ...(rtpType !== undefined ? { rtp_type: rtpType } : {}) });
    return { proxyKey: res.data?.key };
  }
  if (type === 'udp' || type === 'udp_multicast') {
    const res = await _zlm.addFFmpegSource({ src_url: url, dst_url: `rtmp://zlm:1935/live/${room.stream}`, timeout_ms: 10000 });
    return { proxyKey: res.data?.key, method: 'ffmpeg' };
  }
  return {};
}
async function stopSource(room) {
  if (room.source?.proxyKey) {
    try { room.source.method === 'ffmpeg' ? await _zlm.delFFmpegSource(room.source.proxyKey) : await _zlm.delStreamProxy(room.source.proxyKey); } catch { }
  }
}

async function startForwards(room) {
  const keys = [];
  for (const t of room.forwards) {
    if (!t.url) continue;
    const stream = t.useTranscode && room.transcode?.active ? `${room.stream}_tc` : room.stream;
    const res = await _zlm.addStreamPusherProxy({ app: 'live', stream, schema: t.schema || 'rtmp', dst_url: t.url });
    keys.push({ url: t.url, name: t.name, key: res.data?.key });
  }
  return { forwardKeys: keys };
}
async function stopForwards(room) {
  for (const k of (room.forwardKeys || [])) { try { await _zlm.delStreamPusherProxy(k.key); } catch { } }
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
  const result = await _dispatchJob({ type: 'transcode', name: `tc-${room.id}`, cmd });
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
    store.update(id, { status: 'live', fillerContainer: null, fillerActive: false, liveStartedAt: new Date().toISOString() });
    // 启动各功能
    try {
      if (room.source?.mode === 'pull') store.update(id, { source: { ...room.source, ...(await startSource(store.get(id))) } });
      if (room.transcode) store.update(id, { transcode: { ...room.transcode, active: true, ...(await startTranscode(store.get(id))) } });
      if (room.forwards?.length) store.update(id, { forwardKeys: (await startForwards(store.get(id))).proxyKeys || [] });
      if (room.record?.mode === 'live') await _zlm.startRecord({ app: 'live', stream: room.stream }).catch(() => { });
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
    else if (feature === 'transcode') await _cancelJobDispatch(`tc-${id}`).catch(() => { }), store.update(id, { transcode: { ...room.transcode, active: false } });
    else if (feature === 'record') await _zlm.stopRecord({ app: 'live', stream: room.stream }).catch(() => { });
    return store.get(id);
  },

  // ====== 切播内建（FR-10 / AD-13）======
  // room-manager 是唯一可变更切播状态的模块；路由/其他 manager 仅经这些方法触发，不得自行写 room.switcher。
  startSwitcher: async (id, opts) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    return startSwitcher(room, opts); // 内部已写 room.switcher
  },
  switchTo: async (id, target) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    return applySwitch(room, target);
  },
  stopSwitcher: async (id) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    await stopSwitcher(id);
    return { ok: true };
  },
  getSwitcherState: (id) => getSwitcherState(id),
};

// 源断开监控：live 状态探测主源，断源自动兜底垫片 / 恢复自动切回（FR-9 / NFR-AVAIL-01）
function startSourceMonitor(id) {
  stopSourceMonitor(id);
  const timer = setInterval(() => probeAndDecide(id), Number(process.env.FILLER_MONITOR_INTERVAL_MS || 10000));
  sourceMonitors.set(id, timer);
}
function stopSourceMonitor(id) {
  const t = sourceMonitors.get(id);
  if (t) clearInterval(t), sourceMonitors.delete(id);
  clearFallbackTimer(id);
  clearContentAnomaly(id);
}
function clearFallbackTimer(id) {
  const f = fallbackTimers.get(id);
  if (f) clearTimeout(f), fallbackTimers.delete(id);
}
async function probeAndDecide(id) {
  const room = store.get(id);
  if (!room || room.status !== 'live') { stopSourceMonitor(id); return; }
  let online = false;
  try {
    const res = await _zlm.getMediaInfo({ app: 'live', stream: room.stream, schema: 'rtmp' });
    online = !!res.data?.online;
  } catch { /* getMediaInfo 失败视为离线，online 保持初始 false */ }
  if (!online) {
    // 主源离线（FR-9.2）：清内容异常累积，进入流级断源去抖兜底
    clearContentAnomaly(id);
    if (room.fillerActive) return; // 已在兜底，静默保持
    if (!fallbackTimers.has(id)) {
      const onTimeout = () => {
        fallbackTimers.delete(id);
        const r = store.get(id);
        if (r && r.status === 'live') {
          if (r.filler) fallbackToFiller(id).catch((e) => console.error('[room] fallback error:', e.message));
          else rooms.stop(id).catch(() => { }); // 无垫片：保留旧语义（断源结束）
        }
      };
      const delay = room.filler
        ? Number(process.env.FILLER_FALLBACK_DEBOUNCE_MS || 3000)
        : Number(process.env.SOURCE_END_DEBOUNCE_MS || 60000);
      fallbackTimers.set(id, setTimeout(onTimeout, delay));
    }
    return;
  }
  // 主源在线：处理兜底恢复 / 内容级探测
  clearFallbackTimer(id);
  if (room.fillerActive) {
    // 已在兜底：流级兜底（无 contentProbe 记录）主源在线即恢复；内容级兜底保持垫片
    // （探测对象是 live/<stream> 此时已是垫片流，无法判定主源内容是否恢复，探测无意义会引发振荡），
    // 等待人工 resume 或流重连重建（FR-11 已知降级）
    if (!room.lastContentProbe) await resumeFromFiller(id);
    return;
  }
  if (!isContentProbeEnabled(room)) return;
  try {
    const anomaly = await _detectContent(`rtmp://zlm:1935/live/${room.stream}`, {
      durationMs: Number(process.env.CONTENT_PROBE_DURATION_MS || 3000),
    });
    if (!anomaly.reasons.length) { clearContentAnomaly(id); return; }
    // 内容异常：去抖窗口内累积，达阈值才切垫片（FR-11.3，避免抖动误切）
    if (!contentAnomalyTimers.has(id)) contentAnomalyTimers.set(id, { since: Date.now() });
    const elapsed = Date.now() - contentAnomalyTimers.get(id).since;
    if (elapsed >= Number(process.env.CONTENT_PROBE_DEBOUNCE_MS || 8000)) {
      clearContentAnomaly(id);
      await fallbackToFiller(id, { reason: 'content', causes: anomaly.reasons, durations: anomaly.durations });
    }
  } catch (e) {
    // 探测失败保守：不触发、不清累积（下次成功再判定），避免误切（FR-11.5）
    console.warn(`[room] ${room.stream} 内容探测失败，保守不切垫片: ${e && e.message}`);
  }
}

// 内容探测启用条件：需有兜底能力（filler），或显式开启 contentProbe.enabled（FR-11.2）
function isContentProbeEnabled(room) {
  return !!(room.contentProbe?.enabled ?? room.filler);
}

// 断源/内容异常兜底：把垫片 republish 到 live/<stream>（主源已无发布者/被判定异常，无冲突），观众零黑屏（FR-9.2/9.6 / FR-11）
export async function fallbackToFiller(id, meta = {}) {
  const room = store.get(id);
  if (!room || room.status !== 'live' || room.fillerActive) return;
  // FR-9.3：兜底期间暂停转码，避免垫片被转码读回形成反馈环
  if (room.transcode?.active) {
    await _cancelJobDispatch(`tc-${id}`).catch(() => { });
    store.update(id, { transcode: { ...room.transcode, active: false } });
  }
  const extra = await startFiller(room);
  const patch = { ...extra, fillerActive: true };
  // FR-11.4：内容异常触发时记录原因，供排查；流级断源触发则不含 lastContentProbe
  if (meta.reason) {
    patch.lastContentProbe = {
      reason: meta.reason,
      causes: meta.causes || [],
      durations: meta.durations || {},
      at: new Date().toISOString(),
    };
  }
  store.update(id, patch);
  console.log(`[room] ${room.stream} 源断开/内容异常，已自动兜底垫片${meta.reason ? ' 原因=' + (meta.causes || []).join(',') : ''}`);
}

// 主源恢复：先停垫片再重启主源/转码，避免双发布（NFR-AVAIL-01）
export async function resumeFromFiller(id) {
  const room = store.get(id);
  if (!room || !room.fillerActive || room.status !== 'live') return;
  await stopFiller(room);
  try {
    if (room.source?.mode === 'pull') store.update(id, { source: { ...room.source, ...(await startSource(room)) } });
    if (room.transcode) store.update(id, { transcode: { ...room.transcode, active: true, ...(await startTranscode(room)) } });
  } catch (e) { console.error('[room] resume error:', e.message); }
  // FR-11.4：恢复时清理内容探测记录（双发布期间内容探测应静默，由 filler 内容判断自洽）
  store.update(id, { fillerContainer: null, fillerActive: false, lastContentProbe: null });
  console.log(`[room] ${room.stream} 主源恢复，已自动切回`);
}

async function stopAll(room) {
  stopSourceMonitor(room.id);
  clearFallbackTimer(room.id);
  await stopFiller(room);
  await stopSource(room);
  await stopForwards(room);
  await _cancelJobDispatch(`tc-${room.id}`).catch(() => { });
  // 清理延时/音频/切播编排容器
  await stopDelay(room.stream).catch(() => { });
  await stopAudioNormalize(room.stream).catch(() => { });
  stopAudioMonitor(room.stream);
  await stopSwitcher(room.id).catch(() => { });
  try { await _zlm.stopRecord({ app: 'live', stream: room.stream }); } catch { }
}
