// 房间管理（核心）- 四状态机播出引擎
// pending(未开始) → ready(预直播/推垫片) → live(直播中) → ended(已结束)
import { createCrudStore } from './store.js';
import * as zlm from './zlm-client.js';
import { dispatchJob, cancelJobDispatch, adoptJob, queryJobStatus, listActiveJobs } from './job-dispatch.js';
import { checkFfmpegService, sendCommand } from './ffmpeg-client.js';
import { buildTranscodeArgs, detectHwAccel } from './transcode-manager.js';
import { getTuning } from './tuning.js';
import { stopDelay, startDelay } from './delay-manager.js';
import { stopAudioNormalize, stopAudioMonitor, startAudioNormalize } from './audio-manager.js';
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
let _sendCommand = sendCommand;
export function __setDeps(deps = {}) {
  if (deps.zlm) _zlm = deps.zlm;
  if (deps.dispatchJob) _dispatchJob = deps.dispatchJob;
  if (deps.cancelJobDispatch) _cancelJobDispatch = deps.cancelJobDispatch;
  if (deps.probeStream) _probeStream = deps.probeStream;
  if (deps.detectContent) _detectContent = deps.detectContent;
  if (deps.adoptJob) _adoptJob = deps.adoptJob;
  if (deps.queryJobStatus) _queryJobStatus = deps.queryJobStatus;
  if (deps.checkFfmpegService) _checkFfmpegService = deps.checkFfmpegService;
  if (deps.sendCommand) _sendCommand = deps.sendCommand;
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
  _sendCommand = sendCommand;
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
    source: null,         // { mode:'push'|'pull', type, url, urls?[], failover?, activeUrl?, usingBackup? }（FR-15 多源）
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
    // PGM 合成层运行时（垫片和推流共存，对外统一输出 live/<stream>）
    pgmContainer: null,
    pgmActive: false,
    pgmMap: 1,             // 0=主源(_src) 1=垫片(_filler)；PGM 当前对外输出
    pgmLock: 'auto',       // 信号锁定：auto=跟随主源在线自动切源(默认) | filler=锁定垫片 | src=锁定主源(主源离线时安全降级垫片)
    primaryOnline: false,  // 主源(_src)是否在线，供前端判断信号选择器可见性与当前输出标签
  };
}

// ============ 状态查询（供 hook 鉴权用）============
export function getRoomStatus(stream) {
  const list = store.list();
  const room = list.find((r) => r.stream === stream);
  return room ? room.status : null;
}
export function getRoomByStream(stream) {
  // 识别 PGM 衍生流名：<stream>_src（主源推流）、<stream>_filler（垫片）、<stream>_pgm（切播），
  // 统一映射到房间 <stream>，使 hook 能正确放行/归属推拉流。
  const base = String(stream || '').replace(/_(src|filler|pgm)$/, '');
  return store.list().find((r) => r.stream === base);
}

// ============ 垫片推送 ============
async function startFiller(room) {
  if (!room.filler) return {};
  const out = `rtmp://zlm:1935/live/${room.stream}_filler`;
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

// 动态设置/更新 filler 后，依据房间状态维护 filler job 生命周期（FR-9：ready 房间常驻垫片）。
// - 清除 filler（ready 且无活动兜底）：停掉 filler job，释放流名。
// - 设置 filler 且房间为 ready：立即派发垫片，使预览即有流（修复「ready 事后设 filler 不推流」）。
// - live 状态：垫片仅由断源兜底(fallbackToFiller)负责，不在此主动推，避免与主源冲突。
export async function refreshFiller(id) {
  const room = store.get(id);
  if (!room) throw new Error('房间不存在');
  if (!room.filler) {
    if (room.status === 'ready' && !room.fillerActive) {
      await stopFiller(room).catch(() => { });
      store.update(id, { fillerContainer: null, fillerActive: false });
    }
    return store.get(id);
  }
  if (room.status === 'ready' && !room.fillerActive) {
    const extra = await startFiller(room);
    store.update(id, { ...extra });
  }
  return store.get(id);
}

// ============ PGM 合成层（垫片和推流共存，对外统一输出 live/<stream>）============
// 内容源推/拉到 live/<stream>_src（主源），垫片常驻 live/<stream>_filler；
// 一路 ffmpeg 同时拉两路，streamselect 合成输出 live/<stream>（PGM）。
//   - 预直播(ready)：主源未推，map=1(垫片)，观众见垫片
//   - 直播(live)：主源到达后 map=0(主源)，观众见推流
//   - 主源断开：map=1(垫片) 兜底，不黑屏；恢复后 map=0
// 仅当房间配置 filler 时启用（filler 是 map=1 的稳定输入，避免无输入崩溃/黑屏）。
const PGM_FFMPEG_TYPE = 'pgm';
const PGM_MONITOR_INTERVAL_MS = Number(process.env.PGM_SWITCH_INTERVAL_MS || 3000);
const pgmMonitors = new Map();
// PGM 切源去抖：记录每个房间最近判定想要的 map 及连续稳定次数（hysteresis），避免 _src 抖动导致频繁重启合成 job。
const pgmStreaks = new Map();
// 每房间 PGM 启动互斥锁：防止 reconcile 重派与 _src 抖动触发的 applyPgmMap 并发重复派发，
// 避免同一房间出现两个 PGM ffmpeg 抢同一 ZLM 发布权（Already publishing → exit 69 死循环）。
const pgmLocks = new Map();
async function withPgmLock(id, fn) {
  const prev = pgmLocks.get(id) || Promise.resolve();
  let release;
  const tail = new Promise((res) => { release = res; });
  pgmLocks.set(id, prev.then(() => tail).catch(() => tail));
  await prev.catch(() => { });
  try { return await fn(); }
  finally { release(); }
}
// 派发 PGM 前等待 ZLM 释放上一实例的发布槽（publisher 断开后 ZLN 仍按 continue_push_ms 保留发布槽约 15s），
// 否则新进程推流会被 'Already publishing' 拒绝（exit 187）并陷入重派死循环。
// 超时须 > ZLN continue_push_ms（默认 15000ms），否则槽未释放就派发会稳定撞槽。可用 PGM_OUTPUT_OFFLINE_TIMEOUT_MS 覆盖。
async function waitPgmOutputOffline(room, timeoutMs = Number(process.env.PGM_OUTPUT_OFFLINE_TIMEOUT_MS || 20000)) {
  const app = room.app || 'live';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await _zlm.isMediaOnline({ schema: 'rtmp', vhost: '__defaultVhost__', app, stream: room.stream });
      if (!(r && r.online)) return true;
    } catch { /* 查询失败时按"未知"，继续等待 */ }
    await new Promise((res) => setTimeout(res, 400));
  }
  console.warn(`[pgm] ${room.stream} 等待输出流下线超时，仍尝试发布`);
  return false;
}

function pgmStreams(room) {
  const src = `${room.stream}_src`;
  const filler = `${room.stream}_filler`;
  return {
    src, filler, out: room.stream,
    srcUrl: `rtmp://zlm:1935/live/${src}`,
    fillerUrl: `rtmp://zlm:1935/live/${filler}`,
    outUrl: `rtmp://zlm:1935/live/${room.stream}`,
  };
}

// 主源(_src) 是否在线
async function isPrimaryOnline(room) {
  const { src } = pgmStreams(room);
  return isMediaOnline(room.app || 'live', src);
}

// PGM 对外输出流（room.stream）是否在 ZLM 上线：由 ZLM 代理发布。
async function isPgmOutputOnline(room) {
  return isMediaOnline(room.app || 'live', room.stream);
}

// 通用：流是否在 ZLM 上线
async function isMediaOnline(app, stream) {
  try {
    const r = await _zlm.isMediaOnline({ schema: 'rtmp', vhost: '__defaultVhost__', app, stream });
    return !!(r && r.online);
  } catch { return false; }
}

// 通用：等待流上架（轮询 isMediaOnline）
async function waitForStreamOnline(app, stream, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isMediaOnline(app, stream)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

// PGM 的 _filler 输入（输入0）因 ffmpeg reconnect 限制无法加重连，必须等其已在 ZLM 上架后再启动 PGM，
// 否则 PGM 进程会因打不开 _filler 立即退出。冷启动/重建 zlm·ffmpeg 时尤为关键。
async function waitForFiller(room, timeoutMs = 20000) {
  const app = room.app || 'live';
  const filler = `${room.stream}_filler`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await _zlm.isMediaOnline({ schema: 'rtmp', vhost: '__defaultVhost__', app, stream: filler });
      if (r && r.online) return true;
    } catch { /* 还没上架，重试 */ }
    await new Promise((res) => setTimeout(res, 1000));
  }
  console.warn(`[pgm] 等待 ${app}/${filler} 上架超时，仍尝试启动 PGM`);
  return false;
}

async function startPgm(room, { initialMap = 1 } = {}) {
  const { srcUrl, fillerUrl, outUrl } = pgmStreams(room);
  const ssmap = initialMap === 0 ? 1 : 0;
  // Strategy A 归一化：每路输入在切播前强制对齐到 1280x720@25 yuv420p + 音频 48k stereo。
  // 外部编码器 GOP/分辨率不可控，只有自身转码把规格钉死，streamselect 才接受（要求各输入
  // 参数完全一致，否则初始化失败 exitCode=8 导致 PGM 起不来）。预留 delayMs 注入点（硬切不依赖）。
  const vnorm = 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,fps=25';
  const anorm = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
  const filter = `[0:v]${vnorm}[iv0];[1:v]${vnorm}[iv1];[iv0][iv1]streamselect@vsel=inputs=2:map=${ssmap}[v];[0:a]${anorm}[ia0];[1:a]${anorm}[ia1];[ia0][ia1]astreamselect@asel=inputs=2:map=${ssmap}[a]`;
  // reconnect 必须作为 rtmp URL 的 query 参数传入：ffmpeg 6.x 的 rtmp 协议私有选项
  // 不能作为独立 -reconnect 标志放在 -i 之前，否则报 "Option reconnect not found"，导致 PGM
  // 打不开 _src 输入而立即退出（单测 mock 命令故漏检，运行态必现）。仅对主源(_src)加重连；
  // 垫片 _filler 由 waitForFiller 保证上架后再启动 PGM，不加重连（ffmpeg reconnect 限制）。
  const srcUrlReconnect = `${srcUrl}?reconnect=1&reconnect_streamed=1&reconnect_delay_max=2&reconnect_on_network_error=1&reconnect_on_http_error=1`;
  const cmd = ['-i', fillerUrl,
    '-i', srcUrlReconnect,
    '-filter_complex', filter,
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '50',
    '-c:a', 'aac', '-f', 'flv', outUrl,
  ];
  const name = `pgm-${room.id}`;
  return withPgmLock(room.id, async () => {
    const cur = await _queryJobStatus(name).catch(() => 'unknown');
    if (cur === 'running' || await isPgmOutputOnline(room).catch(() => false)) return { pgmContainer: name, reused: cur === 'running' };
    await _cancelJobDispatch(name).catch(() => { });
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await _dispatchJob({ type: PGM_FFMPEG_TYPE, name, cmd });
      if (result.status !== 'error') return { pgmContainer: result.id || name };
      lastErr = result.error || `exitCode=${result.exitCode}`;
      console.warn(`[pgm] ${room.stream} 派发失败(尝试 ${attempt}/3): ${lastErr}`);
      if (attempt < 3) {
        await _cancelJobDispatch(name).catch(() => { });
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        await _zlm.closeStreams({ app: room.app || 'live', stream: room.stream }).catch(() => {});
      }
    }
    throw new Error(`PGM 派发失败（已重试3次）: ${room.stream} - ${lastErr}`);
  });
}

async function stopPgm(id) {
  await _cancelJobDispatch(`pgm-${id}`).catch(() => { });
  stopPgmMonitor(id);
}

function startPgmMonitor(id) {
  stopPgmMonitor(id);
  const STABLE_NEEDED = Number(process.env.PGM_SWITCH_STABLE_COUNT || 2); // 连续稳定次数（每次间隔 PGM_MONITOR_INTERVAL_MS）
  const timer = setInterval(async () => {
    const room = store.get(id);
    if (!room || !room.pgmActive) { stopPgmMonitor(id); pgmStreaks.delete(id); return; }
    // PGM 输出流已在 ZLN 上线（含 continue_push_ms 保留期）→ 已有发布者占槽，绝不重复派发，
    // 避免 monitor/reconcile 与保留期内的旧槽抢同一流名（Already publishing → exit 187 死循环）。
    // 仅当输出流离线时才考虑重派/切源。
    const outputOnline = await isPgmOutputOnline(room).catch(() => false);
    if (outputOnline) {
      // 输出流在线：仍可在此做主/垫去抖切源（applyPgmMap 会先释放槽再重启，不会撞槽）。
  const primary = await isPrimaryOnline(room).catch(() => false);
  if (room.primaryOnline !== primary) store.update(id, { primaryOnline: primary });
  // 信号锁定：filler=强制垫片；src=优先主源(主源离线时安全降级垫片)；auto=跟随主源在线
  const lock = room.pgmLock || 'auto';
  const want = lock === 'filler' ? 1 : (primary ? 0 : 1);
      const last = pgmStreaks.get(id) || { want: null, count: 0 };
      if (last.want === want) last.count += 1; else { last.want = want; last.count = 1; }
      pgmStreaks.set(id, last);
      if (room.pgmMap !== want && last.count >= STABLE_NEEDED) {
        console.log(`[pgm] ${room.stream} 主源${primary ? '在线' : '离线'}且稳定 ${last.count} 次，PGM 切到 ${want === 0 ? '主源' : '垫片'}`);
        try { await applyPgmMap(id, want); } catch (e) { console.error('[pgm] applyPgmMap error:', e.message); }
      }
      return;
    }
    // 输出流离线：保活重派。registry job 仍在播则跳过（避免重复 dispatch），否则派发。
    const pgmStatus = await _queryJobStatus(`pgm-${id}`).catch(() => 'unknown');
    if (pgmStatus !== 'running') {
      console.log(`[pgm] ${room.stream} PGM 输出流离线且 job 状态=${pgmStatus}，重派保活`);
      try { await startPgm(room, { initialMap: room.pgmMap || 1 }); } catch (e) { console.error('[pgm] 重派失败:', e.message); }
    }
  }, PGM_MONITOR_INTERVAL_MS);
  timer.unref?.(); // 不阻止测试/进程退出
  pgmMonitors.set(id, timer);
}
function stopPgmMonitor(id) { const t = pgmMonitors.get(id); if (t) clearInterval(t), pgmMonitors.delete(id); }

// PGM 零容忍切换：仅向常驻 PGM ffmpeg 进程发送 streamselect/astreamselect map 命令，
// 在进程内部翻 map。publisher 身份全程不变、ZLM 发布槽不释放，输出流不断流、不黑屏、不重启。
// 控制线：web 的 sendCommand → ffmpeg 服务 handleCommand → 直跑 ffmpeg 的 stdin → 翻 map。
// 命令格式须符合 ffmpeg 命令接口（见 ffmpeg-client.js 注释）：
//   "@vsel -1 map N"  切换视频（N: 0=输入0=垫片, 1=输入1=主源）
//   "@asel -1 map N"  切换音频
// 四段：<target> <time=-1 立即> <command=map> <arg=N>；缺 time 字段或 target 写法不对会被
// ffmpeg 拒绝（"at least 3 arguments were expected"）。target 用标签引用 @vsel/@asel（filter
// 声明里的 streamselect@vsel 的 @vsel 部分），不可用 streamselect@vsel 全串。
// 切流失败不回退重启（重启即断流，违背零容忍）；仅记录，由 monitor/reconcile 在 PGM 进程
// 真正死亡时保活重启（此时断流不可避免，但属异常态而非切换常态）。
async function applyPgmMap(id, map) {
  const room = store.get(id);
  if (!room || !room.pgmActive) return;
  const pgmId = `pgm-${id}`;

  // 已在目标 map：幂等跳过，避免重复发命令
  if (room.pgmMap === map) {
    console.log(`[pgm] ${room.stream} 已在 map=${map}，跳过`);
    return;
  }

  // streamselect 输入序：0=垫片(filler), 1=主源(src)；map 值与之同义（room.pgmMap: 0=主源,1=垫片）
  const command = `@vsel -1 map ${map}\n@asel -1 map ${map}`;
  try {
    await _sendCommand({ id: pgmId, command });
    store.update(id, { pgmMap: map });
    console.log(`[pgm] ${room.stream} 零重启切到 ${map === 0 ? '主源' : '垫片'}`);
  } catch (e) {
    console.error(`[pgm] ${room.stream} 零重启切流失败: ${e.message}（不重启，等 monitor/reconcile 保活）`);
  }
}

// 供内容异常探测(contentProbe)调用：异常→切垫片(1)，恢复→若主源在线则切主源(0)
export async function setPgmMap(id, map) { return applyPgmMap(id, map); }

// 设置 PGM 信号锁定（auto/filler/src）。锁定后立即按锁定值重切输出（若 PGM 在运行）。
export async function setPgmLock(id, lock) {
  const room = store.get(id);
  if (!room) throw new Error('房间不存在');
  if (!['auto', 'filler', 'src'].includes(lock)) throw new Error('无效的信号锁定：' + lock);
  store.update(id, { pgmLock: lock });
  if (room.pgmActive) {
    const primary = await isPrimaryOnline(room).catch(() => false);
    const target = lock === 'filler' ? 1 : (primary ? 0 : 1); // filler 强制垫片；src 优先主源、离线降级垫片
    if (room.pgmMap !== target) await applyPgmMap(id, target);
  }
  return store.get(id);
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

  // 一次性拉取 ZLM 实际流列表，供 filler 僵尸检测（FR-12.3 补强：ffmpeg 报 running 但 ZLM 无流须重派）
  let mediaList = [];
  try {
    const r = await _zlm.getMediaList();
    mediaList = Array.isArray(r?.data) ? r.data : [];
  } catch { mediaList = []; }
  const actualKeys = new Set(mediaList.map((m) => _streamKey(m.app || 'live', m.stream)));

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
          }, { expectStreamKey: _streamKey('live', `${room.stream}_filler`), actualKeys });
        }
        // PGM 合成层恢复（垫片和推流共存，对外统一输出 live/<stream>）
        // 按 filler 判定：legacy 房间缺 pgmActive 字段，只要配了 filler（PGM 必启用）就恢复
        if (room.filler) {
          await waitForFiller(room); // 确保 _filler 已上架，避免 PGM 输入0无重连而冷启动即退
          await restoreJob(`pgm-${room.id}`, 'pgm', async () => {
            const extra = await startPgm(room, { initialMap: room.pgmMap || 1 });
            store.update(room.id, { pgmActive: true, pgmMap: room.pgmMap || 1, ...extra });
          });
          store.update(room.id, { pgmActive: true, pgmMap: room.pgmMap || 1 });
          startPgmMonitor(room.id);
        }
      } else if (room.status === 'ready' && room.filler) {
        // ready 房间：垫片应在 ffmpeg 服务运行（FR-12.3）
        await restoreJob(`filler-${room.id}`, 'fake-live', async () => {
          const extra = await startFiller(room);
          store.update(room.id, extra);
        }, { expectStreamKey: _streamKey('live', `${room.stream}_filler`), actualKeys });
    // PGM 合成层恢复：按 filler 判定（legacy 房间缺 pgmActive 也需恢复）
    if (room.filler) {
      await waitForFiller(room); // 确保 _filler 已上架，避免 PGM 输入0无重连而冷启动即退
      await restoreJob(`pgm-${room.id}`, 'pgm', async () => {
        const extra = await startPgm(room, { initialMap: room.pgmMap || 1 });
        store.update(room.id, { pgmActive: true, pgmMap: room.pgmMap || 1, ...extra });
      });
      // 无论 adopt 还是 re-dispatch，都确保 PGM 激活态落地（legacy 房间缺 pgmActive 字段）
      store.update(room.id, { pgmActive: true, pgmMap: room.pgmMap || 1 });
      startPgmMonitor(room.id);
    }
      }
    } catch (e) {
      // 单房间恢复异常隔离：绝不影响其他房间与 web 启动（FR-12.7）
      console.error(`[room] restoreRooms 恢复房间 ${room.id} 失败: ${e.message}`);
    }
  }
}

// 单个 ffmpeg job 的恢复：先探活在跑与否，在跑则 adopt（不重复派发），否则 re-dispatch 续播。
// ffmpeg 服务不可达时降级跳过（不阻塞启动，留待 Story 4.2 reconcile 兜底）。
async function restoreJob(name, type, reDispatchFn, opts = {}) {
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
  // 僵尸保护（filler）：ffmpeg 报 running 但 ZLM 无对应流，说明进程已死/被抢占，
  // 不能 adopt，必须取消后重派，否则垫片静默消失（FR-12.3 补强）。
  if (st === 'running' && opts.expectStreamKey && opts.actualKeys && !opts.actualKeys.has(opts.expectStreamKey)) {
    console.warn(`[room] restoreJob ${name}: 报 running 但 ZLM 无流 ${opts.expectStreamKey}，视为僵尸，取消重派`);
    await _cancelJobDispatch(name).catch(() => { });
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

// ============ Story 4.2：reconcile 实际态↔声明态对账（FR-13 / AD-13）============
// 复用 4.1 的 restoreJob / adoptJob / addStreamProxy 重挂基座；本模块只做"对账 + 保守清理 + 报告"，
// 不重复实现 ffmpeg kill 裁定（留 4.3）。默认对孤儿流只标记不杀（NFR-AVAIL-01 优先于回收）。
// 系统垫片流（切播彩条/信号中断）受保护，永不清理。
const RECONCILE_SYSTEM_STREAMS = new Set(['live/screen', 'live/pad']);

let _lastReconcileReport = null;

function _streamKey(app, stream) {
  return `${app}/${stream}`;
}

// 解析 ZLM 流 key（支持 vhost/app/stream 或 app/stream）为 app/stream
function _parseZlmKey(key) {
  if (!key) return null;
  const parts = String(key).split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const stream = parts.pop();
  const app = parts.pop();
  return _streamKey(app, stream);
}

// 孤儿流删除：按 originType 选 delStreamPusherProxy（推流/转推）或通用 delStreamProxy（拉流代理）
async function _killOrphanStream(m) {
  const key = m.key || _streamKey(m.app, m.stream);
  const ot = m.originType;
  if (ot === 1 || ot === 2) {
    await _zlm.delStreamPusherProxy({ key });
  } else {
    await _zlm.delStreamProxy({ key });
  }
}

// ffmpeg job id 前缀 → 功能类型（用于孤儿 adopt-not-kill 裁定，4-3）
const JOB_ID_FEATURE = [
  ['filler-', 'fake-live'],
  ['pgm-', 'pgm'],
  ['switcher-', 'switch'],
  ['transcode-', 'transcode'],
  ['tc-', 'transcode'],
  ['insert-', 'insert'],
  ['overlay-', 'overlay'],
  ['delay-', 'delay'],
  ['audio-', 'audio'],
  ['playlist-', 'playlist'],
];

// 解析 ffmpeg job id → { roomId, type }（房间 uuid 在 prefix 之后）
function _parseJobId(id) {
  if (typeof id !== 'string') return null;
  for (const [prefix, type] of JOB_ID_FEATURE) {
    if (id.startsWith(prefix)) {
      const roomId = id.slice(prefix.length);
      if (roomId) return { roomId, type };
    }
  }
  return null;
}

// 孤儿 job 恢复：把运行中的 job 重新关联回房间声明态（仅当该 feature 当前未声明）。
// 目的：让下次 reconcile 该 job 进入 declaredNames，不再被判孤儿；同时校正房间状态反映真实运行。
function _recoverRoomFeature(room, parsed, jobId) {
  if (parsed.type === 'fake-live') {
    if ((room.status === 'live' || room.status === 'ready') && !room.fillerActive) {
      store.update(room.id, { fillerActive: true, fillerContainer: jobId });
    }
  } else if (parsed.type === 'transcode') {
    if (!room.transcode?.active) {
      store.update(room.id, { transcode: { ...room.transcode, active: true, containerId: jobId } });
    }
  }
  // switch / insert / overlay / delay / audio / playlist：仅 adopt 注册，不强制改写房间声明态
}

// 依据房间持久化状态推导"声明应存在"的 ZLM 入流集合（app/stream -> 元数据）
function buildExpectedStreams() {
  const expected = new Map();
  for (const room of store.list()) {
    const isLive = room.status === 'live';
    const isReady = room.status === 'ready';
    if (!isLive && !isReady) continue;
    // 主源(_src)：pull 代理输出到 _src；push 编码器推到 _src
    if (isLive && room.source) {
      const srcKey = _streamKey('live', `${room.stream}_src`);
      if (room.source.mode === 'pull') {
        expected.set(srcKey, { roomId: room.id, kind: 'pull-proxy', scope: 'source', room });
      } else {
        expected.set(srcKey, { roomId: room.id, kind: 'push-source', scope: 'source', room });
      }
    }
    // 垫片(_filler)：ready 房间常驻；live 房间 PGM 始终拉它作为地图1
    if (room.filler && !expected.has(_streamKey('live', `${room.stream}_filler`))) {
      expected.set(_streamKey('live', `${room.stream}_filler`), { roomId: room.id, kind: 'filler', scope: 'filler', room });
    }
    // 转码输出基于 PGM 成品 live/<stream>（_tc 输出）
    if (isLive && room.transcode?.active) {
      expected.set(_streamKey('live', `${room.stream}_tc`), { roomId: room.id, kind: 'transcode', scope: 'transcode', room });
    }
    // 转发(pusher-proxy)出版 live/<stream> 或 live/<stream>_tc，纳入期望避免激进模式误杀（F3）
    for (const fk of (room.forwardKeys || [])) {
      const fkey = _parseZlmKey(fk.key);
      if (fkey) expected.set(fkey, { roomId: room.id, kind: 'pusher-proxy', scope: 'forward', room });
    }
    // PGM 成品输出 live/<stream>（ffmpeg 推流，标识为 pgm 成品，避免被孤儿检测误判）
    if (room.pgmActive) {
      expected.set(_streamKey('live', room.stream), { roomId: room.id, kind: 'pgm-output', scope: 'pgm', room });
    }
  }
  return expected;
}

// ZLM 侧对账：重挂缺失的声明流（幂等），检测孤儿流（保守清理）。
// actual / actualKeys 由 reconcile() 统一拉取，避免重复调用 ZLM。
async function reconcileZlm(expected, actualKeys, actual) {
  const missing = [];
  const reattached = [];
  const orphan = [];
  const orphanKilled = [];
  const aggressive = process.env.RECONCILE_AGGRESSIVE_CLEANUP === 'true';

  // 期望存在但 ZLM 没有 → 幂等重挂（复用 4.1 基座）
  for (const [key, info] of expected) {
    if (actualKeys.has(key)) continue;
    if (info.kind === 'pull-proxy') {
      try {
        const { type, url } = info.room.source;
        const rtpType = type === 'rtsp' ? (info.room.source.rtpType ?? 0) : undefined;
        await _zlm.addStreamProxy({
          app: 'live', stream: `${info.room.stream}_src`, url,
          ...(rtpType !== undefined ? { rtp_type: rtpType } : {}),
        });
        reattached.push(key);
      } catch (e) {
        missing.push({ key, kind: info.kind, error: e.message });
      }
    } else if (info.kind === 'transcode') {
      // 转码是 ffmpeg job，统一交由 reconcileFfmpeg 派发，避免 ZLM 轴+ffmpeg 轴双派发（F4）
      missing.push({ key, kind: info.kind, scope: 'transcode', type: 'drift', severity: 'medium', note: '由 ffmpeg 轴补发' });
    } else {
      // push-source / filler 等缺失：无自动重挂手段，记 drift（severity 标记供报告/前端）
      missing.push({ key, kind: info.kind, scope: info.scope || 'stream', type: 'drift', severity: 'medium' });
    }
  }

  // ZLM 实际存在但不在期望集合（且非系统流 / 非其他 app）→ 孤儿
  for (const m of actual) {
    const key = _streamKey(m.app, m.stream);
    if (expected.has(key)) continue;
    if (RECONCILE_SYSTEM_STREAMS.has(key)) continue;
    if (m.app && m.app !== 'live') continue; // 仅管 live app，避免误伤其他 app 的流
    // ZLM 字段为 camelCase（见 monitor.js:85-87），错误字段名会导致 readers 恒为 0 / kind 误判（F1/F2）
    const readers = m.readerCount ?? m.totalReaderCount ?? 0;
    const ot = m.originType;
    const kind = (ot === 3 || ot === 4 || ot === 5) ? 'pull-proxy' // rtmp/rtsp/hls 拉流代理
      : (ot === 1 || ot === 2) ? 'push' // rtmp/rtsp 推流（外部编码器 / 转推）
      : 'unknown';
    const entry = { key, kind, readers, scope: 'zlm', severity: readers > 0 ? 'high' : 'medium' };
    if (readers > 0) {
      orphan.push(entry); // 有观看者，默认只标记不杀（NFR-AVAIL-01 零黑屏）
    } else if (aggressive) {
      try {
        await _killOrphanStream(m);
        orphanKilled.push(key);
      } catch (e) {
        entry.error = e.message;
        orphan.push(entry);
      }
    } else {
      orphan.push(entry); // 保守：reader=0 也只标记不杀
    }
  }
  return { actual: actual.length, missing, reattached, orphan, orphanKilled };
}

// ffmpeg 侧对账：确保声明 job 在跑（复用 4.1 adopt-aware），未声明 job 按 4.3 adopt-not-kill 裁定
async function reconcileFfmpeg(aggressive = false, actualKeys = new Set()) {
  const declared = [];
  for (const room of store.list()) {
    if (room.transcode?.active) declared.push({ name: `tc-${room.id}`, type: 'transcode', room });
    if (room.switcher) declared.push({ name: `switcher-${room.id}`, type: 'switch', room });
    if ((room.status === 'ready' && room.filler) || (room.fillerActive && room.filler)) {
      declared.push({ name: `filler-${room.id}`, type: 'fake-live', room });
    }
    // PGM 合成层：只要 ready/live 且配了 filler 就保活（legacy 房间缺 pgmActive 字段，按 filler 判定）
    if ((room.status === 'ready' || room.status === 'live') && room.filler) declared.push({ name: `pgm-${room.id}`, type: 'pgm', room });
  }
  const declaredNames = new Set(declared.map((d) => d.name));
  const notRunning = [];
  const redispatched = [];
  for (const d of declared) {
    try {
      let st = await _queryJobStatus(d.name);
      const streamKey = d.type === 'fake-live'
        ? _streamKey('live', `${d.room.stream}_filler`)
        : _streamKey('live', d.room.stream);
      // 僵尸保护（filler）：ffmpeg 报 running 但 ZLM 无对应流 → 取消并重派，避免垫片静默消失
      if (d.type === 'fake-live' && st === 'running' && !actualKeys.has(streamKey)) {
        console.warn(`[room] reconcileFfmpeg ${d.name}: 报 running 但 ZLM 无流 ${streamKey}，取消重派`);
        await _cancelJobDispatch(d.name).catch(() => { });
        st = 'unknown';
      }
      if (st === 'running') {
        _adoptJob(d.name, d.type); // 在跑则 adopt，避免重复派发
        // adopt 时回填 fillerContainer，保证前端预览态正确（不覆盖已正确的值）
        if (d.type === 'fake-live' && !d.room.fillerContainer) {
          store.update(d.room.id, { fillerContainer: d.name });
        }
      } else {
        await restoreJob(d.name, d.type, async () => {
          if (d.type === 'transcode') {
            const t = await startTranscode(d.room);
            store.update(d.room.id, { transcode: { ...d.room.transcode, active: true, ...t } });
          } else if (d.type === 'switch') {
            await startSwitcher(d.room, d.room.switcher);
          } else if (d.type === 'fake-live') {
            const extra = await startFiller(d.room);
            store.update(d.room.id, extra);
          } else if (d.type === 'pgm') {
            const extra = await startPgm(d.room, { initialMap: d.room.pgmMap || 1 });
            store.update(d.room.id, extra);
          }
        }, { expectStreamKey: streamKey, actualKeys });
        redispatched.push(d.name);
      }
    } catch (e) {
      notRunning.push({ name: d.name, error: e.message });
    }
  }
  // 孤儿 ffmpeg job：adopt-not-kill 裁定（4-3 / NFR-AVAIL-01 零黑屏）
  // 默认不杀运行中 job；解析 job id → 房间/功能，能恢复房间声明态则 adopt 重关联，
  // 不能（房间已删/无法解析）则保守保留待运维裁定；仅 RECONCILE_AGGRESSIVE_CLEANUP 才清理无主孤儿。
  const activeJobs = listActiveJobs();
  const orphan = [];
  const orphanKilled = [];
  const adopted = [];
  for (const j of activeJobs) {
    if (declaredNames.has(j.id)) continue;
    const parsed = _parseJobId(j.id);
    if (!parsed) {
      // 无法识别（如系统/质量探针），保守保留，不杀
      orphan.push({ id: j.id, type: j.type, note: '无法解析 job id，保守保留' });
      continue;
    }
    const room = store.get(parsed.roomId);
    if (room) {
      try {
        _adoptJob(j.id, parsed.type); // 注册进 activeJobs，避免重复派发
        _recoverRoomFeature(room, parsed, j.id); // 校正房间声明态（仅当对应 feature 当前未声明）
        adopted.push({ id: j.id, type: parsed.type, roomId: parsed.roomId });
        continue;
      } catch (e) {
        orphan.push({ id: j.id, type: parsed.type, roomId: parsed.roomId, note: 'adopt 失败', error: e.message });
        continue;
      }
    }
    // 房间不存在 → 无主孤儿 job：adopt-not-kill 默认保留，仅标记；aggressive 才清理
    const entry = { id: j.id, type: parsed.type, roomId: parsed.roomId, note: '无主孤儿 job，保守保留（adopt-not-kill）' };
    if (aggressive) {
      try {
        await _cancelJobDispatch(j.id);
        orphanKilled.push(j.id);
        continue;
      } catch (e) {
        entry.error = e.message;
      }
    }
    orphan.push(entry);
  }
  return { declared, running: declared.length - redispatched.length - notRunning.length, redispatched, notRunning, orphan, adopted, orphanKilled };
}

// 录制对账（D1/F7）：确保录制态=声明态。live+record.active 应确保录制中；非 live 录制中则停录。
// 录制不产生独立 ZLM 流，故不入 expected 集合，单独对账。
async function reconcileRecords() {
  const ensured = [];
  const stopped = [];
  const failures = [];
  for (const room of store.list()) {
    const rec = room.record;
    const wantRec = room.status === 'live' && rec?.active;
    try {
      const st = await _zlm.isRecording({ app: 'live', stream: room.stream });
      const recording = !!(st && st.data && st.data.recording);
      if (wantRec && !recording) {
        await _zlm.startRecord({ app: 'live', stream: room.stream });
        ensured.push(room.stream);
        if (!rec.recording) store.update(room.id, { record: { ...rec, recording: true } });
      } else if (!wantRec && recording) {
        await _zlm.stopRecord({ app: 'live', stream: room.stream });
        stopped.push(room.stream);
        if (rec && rec.recording) store.update(room.id, { record: { ...rec, recording: false } });
      }
    } catch (e) {
      failures.push({ stream: room.stream, error: e.message });
    }
  }
  return { ensured, stopped, failures };
}

// 主入口：对账 + 报告。幂等、可重复调用（FR-13 / NFR-REC-01）。
let _reconciling = false;
export async function reconcile() {
  if (_reconciling) {
    // 重入保护（R3 缓解）：周期对账与手动触发可能重叠，避免双派发
    return _lastReconcileReport;
  }
  _reconciling = true;
  try {
    const aggressive = process.env.RECONCILE_AGGRESSIVE_CLEANUP === 'true';
    // 统一拉取 ZLM 实际流列表，供 ZLM/ffmpeg 两侧对账复用（含 filler 僵尸检测）
    let mediaList = [];
    try {
      const r = await _zlm.getMediaList();
      mediaList = Array.isArray(r?.data) ? r.data : [];
    } catch { mediaList = []; }
    const actualKeys = new Set(mediaList.map((m) => _streamKey(m.app || 'live', m.stream)));
    const expected = buildExpectedStreams();
    const zlm = await reconcileZlm(expected, actualKeys, mediaList);
    const ffmpeg = await reconcileFfmpeg(aggressive, actualKeys);
    const records = await reconcileRecords();
    const report = {
      timestamp: new Date().toISOString(),
      intervalMs: Number(process.env.RECONCILE_INTERVAL_MS || 30000),
      aggressive: process.env.RECONCILE_AGGRESSIVE_CLEANUP === 'true',
      zlm: {
        expected: expected.size,
        ...zlm,
      },
      ffmpeg,
      records,
    };
    _lastReconcileReport = report;
    return report;
  } finally {
    _reconciling = false;
  }
}

export function getReconcileReport() {
  return _lastReconcileReport;
}

let _reconcileTimer = null;
// 周期对账（默认 30s）。幂等：HMR / 多次调用不会叠加定时器。
export function startReconcileLoop(intervalMs) {
  if (_reconcileTimer) return;
  const ms = intervalMs ?? Number(process.env.RECONCILE_INTERVAL_MS || 30000);
  _reconcileTimer = setInterval(() => {
    reconcile().catch((e) => console.error('[reconcile] 周期对账失败:', e.message));
  }, ms);
  if (typeof _reconcileTimer.unref === 'function') _reconcileTimer.unref();
}
export function stopReconcileLoop() {
  if (_reconcileTimer) { clearInterval(_reconcileTimer); _reconcileTimer = null; }
}

// ============ 拉源/假直播/转推/转码 启停（沿用现有逻辑）============
// ============ 多源 failover 辅助（FR-15 / 5-1）============
// 取房间可拉源列表（主→备…），兼容旧单源 `url`
export function getSourceUrls(room) {
  const s = room.source;
  if (!s) return [];
  if (Array.isArray(s.urls)) return s.urls.filter(Boolean);
  if (s.url) return [s.url];
  return [];
}
// failover 策略：'auto'（跟随探针，默认）| 'native'（强制 ZLM 原生多源）| 'soft'（web 软切）
function failoverStrategy(room) { return room.source?.failover?.strategy || 'auto'; }
// failover 是否启用：需显式 enabled 且配置了 >1 个源
export function isFailoverEnabled(room) { return !!(room.source?.failover?.enabled) && getSourceUrls(room).length > 1; }
// 当前 activeUrl 之后是否还有未尝试的备源
function hasMoreBackup(room) {
  const urls = getSourceUrls(room);
  const cur = room.source?.activeUrl || urls[0];
  return urls.indexOf(cur) < urls.length - 1;
}
// 主源恢复是否自动回切（默认开启）
function autoRevertEnabled(room) { return room.source?.failover?.autoRevert !== false; }

// 启动拉源；多源 failover 下按策略决定"原生多源一次拉"或"先主源、断流软切"
export async function startSource(room) {
  if (!room.source || room.source.mode !== 'pull') return {};
  const { type } = room.source;
  const urls = getSourceUrls(room);
  if (!urls.length) return {};
  // activeUrl 优先（软 failover 后切回/切换到备源时沿用，保证幂等重挂 FR-12.4）
  const primary = (room.source.activeUrl && urls.includes(room.source.activeUrl)) ? room.source.activeUrl : urls[0];
  const rtpType = type === 'rtsp' ? (room.source.rtpType ?? 0) : undefined;
  const useNative = failoverStrategy(room) === 'native'
    && typeof _zlm.isNativeMultiSourceSupported === 'function'
    && _zlm.isNativeMultiSourceSupported();
  if (['rtsp', 'rtmp', 'hls'].includes(type)) {
    // A-2：ZLM 原生多源 failover——一次 addStreamProxy 传 ';' 连接的多个源；否则仅主源（软 failover）
    const urlArg = (useNative && urls.length > 1) ? urls : primary;
    const res = await _zlm.addStreamProxy({ app: 'live', stream: `${room.stream}_src`, url: urlArg, ...(rtpType !== undefined ? { rtp_type: rtpType } : {}) });
    return {
      proxyKey: res.data?.key,
      method: (useNative && urls.length > 1) ? 'streamProxyMulti' : 'streamProxy',
      activeUrl: primary,
      usingBackup: primary !== urls[0],
    };
  }
  if (type === 'udp' || type === 'udp_multicast') {
    // UDP 兜底不支持 ZLM 原生多源，退化为软 failover（仅主源，断流切备）
    const res = await _zlm.addFFmpegSource({ src_url: primary, dst_url: `rtmp://zlm:1935/live/${room.stream}_src`, timeout_ms: 10000 });
    return { proxyKey: res.data?.key, method: 'ffmpeg', activeUrl: primary, usingBackup: primary !== urls[0] };
  }
  return {};
}

// 软 failover：主源断开后切到下一个可用备源（FR-15）
// 兜底策略：有 filler 时先启垫片保证零黑屏（NFR-AVAIL-01），再切换代理；无 filler 直接切（可能短暂中断）
export async function failoverToBackup(id) {
  const room = store.get(id);
  if (!room || room.status !== 'live' || !isFailoverEnabled(room)) return;
  const urls = getSourceUrls(room);
  const cur = room.source.activeUrl || urls[0];
  const next = urls[urls.indexOf(cur) + 1];
  if (!next) return; // 无更多备源
  if (room.filler && !room.fillerActive) {
    await fallbackToFiller(id).catch(() => { });
  }
  await stopSource(room);
  const type = room.source.type;
  const rtpType = type === 'rtsp' ? (room.source.rtpType ?? 0) : undefined;
  let proxyKey;
  try {
    if (['rtsp', 'rtmp', 'hls'].includes(type)) {
      const res = await _zlm.addStreamProxy({ app: 'live', stream: `${room.stream}_src`, url: next, ...(rtpType !== undefined ? { rtp_type: rtpType } : {}) });
      proxyKey = res.data?.key;
    } else if (type === 'udp' || type === 'udp_multicast') {
      const res = await _zlm.addFFmpegSource({ src_url: next, dst_url: `rtmp://zlm:1935/live/${room.stream}_src`, timeout_ms: 10000 });
      proxyKey = res.data?.key;
    } else return;
  } catch (e) {
    console.error(`[room] ${room.stream} 切备源(${next})失败: ${e.message}`);
    return;
  }
  store.update(id, { source: { ...room.source, proxyKey, activeUrl: next, usingBackup: true } });
  console.log(`[room] ${room.stream} 主源(${cur})断开，已切备源(${next})`);
}

// 主源恢复自动回切（autoRevert）：停备源代理，重启主源
export async function revertToMain(id) {
  const room = store.get(id);
  if (!room || room.status !== 'live' || !room.source?.usingBackup) return;
  await stopSource(room);
  if (room.filler && !room.fillerActive) await fallbackToFiller(id).catch(() => { });
  const urls = getSourceUrls(room);
  const type = room.source.type;
  const rtpType = type === 'rtsp' ? (room.source.rtpType ?? 0) : undefined;
  let proxyKey;
  try {
    if (['rtsp', 'rtmp', 'hls'].includes(type)) {
      const res = await _zlm.addStreamProxy({ app: 'live', stream: `${room.stream}_src`, url: urls[0], ...(rtpType !== undefined ? { rtp_type: rtpType } : {}) });
      proxyKey = res.data?.key;
    } else if (type === 'udp' || type === 'udp_multicast') {
      const res = await _zlm.addFFmpegSource({ src_url: urls[0], dst_url: `rtmp://zlm:1935/live/${room.stream}_src`, timeout_ms: 10000 });
      proxyKey = res.data?.key;
    } else return;
  } catch (e) {
    console.error(`[room] ${room.stream} 切回主源失败: ${e.message}`);
    return;
  }
  store.update(id, { source: { ...room.source, proxyKey, activeUrl: urls[0], usingBackup: false } });
  if (room.fillerActive) await resumeFromFiller(id).catch(() => { });
  console.log(`[room] ${room.stream} 主源恢复，已从备源切回`);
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
    // 先落定 ready 状态：filler/pgm 派发会立即推流并触发 ZLM on_publish，
    // 必须等房间状态变为 ready 后 hook 才放行；否则竞态（派发在前、状态更新在后）
    // 会导致 filler 推流被拒、PGM 拉不到输入而输出离线（新建房间必现，老房间靠 restore 时已是 live 才幸免）。
    store.update(id, { status: 'ready', pgmActive: !!room.filler, pgmMap: 1 });
    let extra = {};
    if (room.filler) extra = await startFiller(room); // 推 _filler
    // PGM 合成层：预直播主源(_src)未推，出垫片(map=1)，观众见垫片
    let pgm = {};
    if (room.filler) { pgm = await startPgm(room, { initialMap: 1 }); startPgmMonitor(id); }
    store.update(id, { ...extra, ...pgm });
    return store.get(id);
  },

  // ready → live（启动直播）
  start: async (id) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (room.status !== 'ready' && room.status !== 'ended') throw new Error(`当前状态 ${room.status} 不能启动`);
    // 直播期保留 filler（PGM 地图1 输入），不再 stopFiller——垫片和推流共存、切换不黑屏
    store.update(id, { status: 'live', fillerActive: false, liveStartedAt: new Date().toISOString() });
    // 启动各功能（源输出到 _src，PGM 自动合成）
    try {
      if (room.source?.mode === 'pull') store.update(id, { source: { ...room.source, ...(await startSource(store.get(id))) } });
      if (room.transcode) store.update(id, { transcode: { ...room.transcode, active: true, ...(await startTranscode(store.get(id))) } });
      if (room.forwards?.length) store.update(id, { forwardKeys: (await startForwards(store.get(id))).proxyKeys || [] });
      if (room.record?.mode === 'live') await _zlm.startRecord({ app: 'live', stream: room.stream }).catch(() => { });
    } catch (e) { console.error('[room] start features error:', e.message); }
    // PGM：配置了 filler 时确保合成层在跑；主源(_src)已在线→map=0(推流)，否则 map=1(垫片)
    if (room.filler) {
      const online = await isPrimaryOnline(store.get(id)).catch(() => false);
      if (room.pgmActive) {
        if (room.pgmMap !== (online ? 0 : 1)) await applyPgmMap(id, online ? 0 : 1);
      } else {
        const pgm = await startPgm(store.get(id), { initialMap: online ? 0 : 1 });
        store.update(id, { pgmActive: true, pgmMap: online ? 0 : 1, ...pgm });
        startPgmMonitor(id);
      }
    }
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
    if (room.pgmActive) await stopPgm(id);
    store.update(id, { status: 'ended', liveStartedAt: null, pgmActive: false, pgmMap: 1, pgmContainer: null });
    return store.get(id);
  },

  // ended → ready（重新准备）
  reset: async (id) => {
    const room = store.get(id);
    if (!room || room.status !== 'ended') throw new Error('仅已结束状态可重新准备');
    let extra = {};
    if (room.filler) extra = await startFiller(room);
    let pgm = {};
    if (room.filler) { pgm = await startPgm(room, { initialMap: 1 }); startPgmMonitor(id); }
    store.update(id, { status: 'ready', pgmActive: !!room.filler, pgmMap: 1, ...extra, ...pgm });
    return store.get(id);
  },

  // live → ready（回退到预直播：停播但保留房间配置与垫片，可再次开播）
  rollbackToReady: async (id) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (room.status !== 'live') throw new Error(`当前状态 ${room.status} 不能回退到就绪`);
    // 停掉全部直播期功能（与 stop 同口径）
    stopSourceMonitor(id);
    clearFallbackTimer(id);
    await stopFiller(room);
    await stopSource(room);
    await stopForwards(room);
    await _cancelJobDispatch(`tc-${id}`).catch(() => { });
    await stopDelay(room.stream).catch(() => { });
    await stopAudioNormalize(room.stream).catch(() => { });
    stopAudioMonitor(room.stream);
    await stopSwitcher(room.id).catch(() => { });
    try { await _zlm.stopRecord({ app: 'live', stream: room.stream }); } catch { }
    if (room.pgmActive) await stopPgm(id);
    // 重推垫片（若配置了），重启 PGM(map=1)，回到 ready 预直播态
    let extra = {};
    if (room.filler) extra = await startFiller(room);
    let pgm = {};
    if (room.filler) { pgm = await startPgm(room, { initialMap: 1 }); startPgmMonitor(id); }
    store.update(id, {
      status: 'ready',
      liveStartedAt: null,
      source: room.source ? { ...room.source, active: false, proxyKey: null, usingBackup: false } : null,
      transcode: room.transcode ? { ...room.transcode, active: false } : null,
      forwardKeys: [],
      fillerContainer: null,
      fillerActive: false,
      switcher: null,
      pgmActive: !!room.filler,
      pgmMap: 1,
      pgmContainer: null,
      ...extra,
      ...pgm,
    });
    return store.get(id);
  },

  // ready → pending（回退到未开始：清掉常驻垫片，房间回到初始待配置态）
  rollbackToPending: async (id) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (room.status !== 'ready') throw new Error(`当前状态 ${room.status} 不能回退到未开始`);
    await stopFiller(room);
    if (room.pgmActive) await stopPgm(id);
    store.update(id, { status: 'pending', fillerContainer: null, fillerActive: false, pgmActive: false, pgmMap: 1, pgmContainer: null });
    return store.get(id);
  },

  // 动态设置/更新 filler 后维护 filler job 生命周期（fix: ready 房间事后设 filler 需立即派发）
  refreshFiller: (id) => refreshFiller(id),

  // 设置 PGM 信号锁定（auto/filler/src）：覆盖自动切换策略
  setPgmLock: (id, lock) => setPgmLock(id, lock),
  // 直接设置 PGM 输出地图（0=主源, 1=垫片）
  setPgmMap: (id, map) => setPgmMap(id, map),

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

  // 统一开关：房间首页一键开启/关闭各功能（FR：所有功能首页可点击开关）
  // runtime 型功能做真实 start/stop；配置型(insert/epg/overlays)置 enabled 标记，由各自既有流程生效。
  toggleFeature: async (id, feature, enabled) => {
    const room = store.get(id);
    if (!room) throw new Error('房间不存在');
    if (enabled) {
      switch (feature) {
        case 'filler':
          if (room.filler && !room.fillerActive) { const e = await startFiller(room); store.update(id, e); }
          break;
        case 'source':
          if (room.source?.mode === 'pull') { const e = await startSource(room); store.update(id, { source: { ...room.source, ...e } }); }
          break;
        case 'forwards':
          if (room.forwards?.length) { const e = await startForwards(room); store.update(id, { forwardKeys: e.forwardKeys || [] }); }
          break;
        case 'transcode':
          if (room.transcode) { const e = await startTranscode(room); store.update(id, { transcode: { ...room.transcode, active: true, ...e } }); }
          break;
        case 'record':
          if (room.record?.mode === 'live') { await _zlm.startRecord({ app: room.app || 'live', stream: room.stream }).catch(() => { }); store.update(id, { record: { ...room.record, active: true } }); }
          break;
        case 'delay':
          { const e = await startDelay(room.stream, room.delay?.delaySec || 30); store.update(id, { delay: { active: true, ...e } }); }
          break;
        case 'audio':
          { const e = await startAudioNormalize(room.stream, room.audio?.config || { mode: 'loudnorm' }); store.update(id, { audio: { active: true, ...e, config: room.audio?.config } }); }
          break;
        case 'switcher':
          if (room.switcher) await startSwitcher(room, room.switcher);
          else throw new Error('切播未配置，请先在「紧急切播」页设置主/备路');
          break;
        case 'insert': store.update(id, { insert: { ...room.insert, enabled: true } }); break;
        case 'epg': store.update(id, { epg: { ...room.epg, enabled: true } }); break;
        case 'overlays': store.update(id, { overlays: (room.overlays || []).map((o) => ({ ...o, enabled: true })) }); break;
        default: break;
      }
    } else {
      switch (feature) {
        case 'filler': await stopFiller(room); store.update(id, { fillerActive: false, fillerContainer: null }); break;
        case 'source': await stopSource(room); store.update(id, { source: { ...room.source, active: false, proxyKey: null } }); break;
        case 'forwards': await stopForwards(room); store.update(id, { forwardKeys: [] }); break;
        case 'transcode': await _cancelJobDispatch(`tc-${id}`).catch(() => { }); store.update(id, { transcode: { ...room.transcode, active: false } }); break;
        case 'record': await _zlm.stopRecord({ app: room.app || 'live', stream: room.stream }).catch(() => { }); store.update(id, { record: { ...room.record, active: false } }); break;
        case 'delay': await stopDelay(room.stream); store.update(id, { delay: null }); break;
        case 'audio': await stopAudioNormalize(room.stream); store.update(id, { audio: null }); break;
        case 'switcher': await stopSwitcher(id); break;
        case 'insert': store.update(id, { insert: { ...room.insert, enabled: false } }); break;
        case 'epg': store.update(id, { epg: { ...room.epg, enabled: false } }); break;
        case 'overlays': store.update(id, { overlays: (room.overlays || []).map((o) => ({ ...o, enabled: false })) }); break;
        default: break;
      }
    }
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
export function startSourceMonitor(id) {
  stopSourceMonitor(id);
  const timer = setInterval(() => probeAndDecide(id), Number(process.env.FILLER_MONITOR_INTERVAL_MS || 10000));
  sourceMonitors.set(id, timer);
}
export function stopSourceMonitor(id) {
  const t = sourceMonitors.get(id);
  if (t) clearInterval(t), sourceMonitors.delete(id);
  clearFallbackTimer(id);
  clearContentAnomaly(id);
}
function clearFallbackTimer(id) {
  const f = fallbackTimers.get(id);
  if (f) clearTimeout(f), fallbackTimers.delete(id);
}
export async function probeAndDecide(id) {
  const room = store.get(id);
  if (!room || room.status !== 'live') { stopSourceMonitor(id); return; }
  let online = false;
  try {
    const res = await _zlm.isMediaOnline({ schema: 'rtmp', vhost: '__defaultVhost__', app: 'live', stream: `${room.stream}_src` });
    online = !!res.online;
  } catch { /* getMediaInfo 失败视为离线，online 保持初始 false */ }
  if (!online) {
    // 主源离线（FR-9.2）：清内容异常累积，进入流级断源去抖兜底
    clearContentAnomaly(id);
    if (room.pgmMap === 1 && room.fillerActive) return; // PGM 已在垫片且 filler 已激活，静默保持
    if (!fallbackTimers.has(id)) {
      const onTimeout = () => {
        fallbackTimers.delete(id);
        const r = store.get(id);
        if (!r || r.status !== 'live') return;
        // 多源 failover：优先切备源（FR-15），失败/无备源再降级垫片或停播
        if (isFailoverEnabled(r) && hasMoreBackup(r)) {
          failoverToBackup(id).catch((e) => console.error('[room] failover error:', e.message));
        } else if (r.filler) {
          fallbackToFiller(id).catch((e) => console.error('[room] fallback error:', e.message));
        } else {
          rooms.stop(id).catch(() => { }); // 无垫片：保留旧语义（断源结束）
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
  // 软 failover 已切备源：备源在线时，若开启 autoRevert 且主源探测恢复，则切回主源（FR-15）
  if (room.source?.usingBackup && autoRevertEnabled(room) && failoverStrategy(room) !== 'native') {
    const now = Date.now();
    const lastProbe = room.source?.lastMainProbeAt || 0;
    const probeEvery = Number(process.env.FAILOVER_REVERT_PROBE_MS || 15000);
    if (now - lastProbe > probeEvery) {
      store.update(id, { source: { ...room.source, lastMainProbeAt: now } });
      try {
        const urls = getSourceUrls(room);
        const out = await _probeStream(urls[0]);
        if (out) { await revertToMain(id); return; }
      } catch { /* 主源仍不可达，保守不切回 */ }
    }
  }
  if (room.pgmMap === 1) {
    // PGM 已在垫片：流级切回由 PGM monitor 自动完成；内容级兜底保持垫片，
    // 仅当无内容异常记录（纯流级断源）时由主源在线恢复切回
    if (!room.lastContentProbe) await resumeFromFiller(id);
    return;
  }
  if (!isContentProbeEnabled(room)) return;
  try {
    const anomaly = await _detectContent(`rtmp://zlm:1935/live/${room.stream}_src`, {
      durationMs: Number(process.env.CONTENT_PROBE_DURATION_MS || 3000),
    });
    if (!anomaly.reasons.length) { clearContentAnomaly(id); return; }
    // 内容异常：去抖窗口内累积，达阈值才切垫片（FR-11.3，避免抖动误切）
    if (!contentAnomalyTimers.has(id)) contentAnomalyTimers.set(id, { since: Date.now() });
    const elapsed = Date.now() - contentAnomalyTimers.get(id).since;
    if (elapsed >= Number(process.env.CONTENT_PROBE_DEBOUNCE_MS || 8000)) {
      clearContentAnomaly(id);
      // 锁定主源(src)时尊重运营选择，内容异常也不自动降级垫片；auto/filler 仍走兜底
      if (room.pgmLock !== 'src') {
        await fallbackToFiller(id, { reason: 'content', causes: anomaly.reasons, durations: anomaly.durations });
      }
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

// 断源/内容异常兜底：PGM 切到垫片(map=1)。filler 常驻在 _filler 作为 PGM 地图1 输入，
// 无需 republish 到主输出流（FR-9.2/9.6 / FR-11，垫片和推流共存、切换不黑屏）。
export async function fallbackToFiller(id, meta = {}) {
  const room = store.get(id);
  if (!room || room.status !== 'live' || !room.pgmActive) return;
  // FR-9.3：兜底期间暂停转码，避免垫片被转码读回形成反馈环
  if (room.transcode?.active) {
    await _cancelJobDispatch(`tc-${id}`).catch(() => { });
    store.update(id, { transcode: { ...room.transcode, active: false } });
  }
  // 确保 filler 在跑（PGM 地图1 输入）
  let extra = {};
  if (room.filler && !room.fillerContainer) extra = await startFiller(room).catch(() => ({}));
  const patch = { ...extra, pgmMap: 1, fillerActive: true };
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
  if (room.pgmMap !== 1) await setPgmMap(id, 1).catch(() => {});
  console.log(`[room] ${room.stream} 源断开/内容异常，PGM 已切到垫片${meta.reason ? ' 原因=' + (meta.causes || []).join(',') : ''}`);
}

// 主源恢复：PGM 切回主源(map=0)。filler 仍常驻作为 PGM 地图1 备用，不再停 filler（垫片和推流共存）
export async function resumeFromFiller(id) {
  const room = store.get(id);
  if (!room || !room.pgmActive || room.status !== 'live') return;
  if (room.pgmLock === 'filler') return; // 已锁定垫片，主源恢复也不切回主源
  // FR-11.4：恢复时清理内容探测记录
  // 主源在线才切回（避免切回一个不存在的主源导致黑屏）；PGM monitor 也会自动切回
  const online = await isPrimaryOnline(room).catch(() => false);
  if (online && room.pgmMap !== 0) await setPgmMap(id, 0).catch(() => {});
  // 恢复转码（兜底期间被暂停，垫片和推流共存下不再停 filler）
  if (room.transcode && !room.transcode.active) {
    try { store.update(id, { transcode: { ...room.transcode, active: true, ...(await startTranscode(room)) } }); } catch (e) { console.error('[room] resume transcode error:', e.message); }
  }
  store.update(id, { fillerActive: false, lastContentProbe: null });
  console.log(`[room] ${room.stream} 主源恢复，PGM 已切回主源`);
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
