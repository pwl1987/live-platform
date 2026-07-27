// 紧急切播 + 备用信号 + 垫片自动切换
// 架构：常驻 ffmpeg 进程，输入3路（主路/备路/垫片），用 streamselect+zmq 动态切换
// zmqsend 发命令切换 map: 0=主路 1=备路 2=垫片
import { dispatchJob, cancelJobDispatch } from './job-dispatch.js';
import { safeProbeStream, escapeFilterText, validateRoomStreamName } from './ffmpeg-safe.js';
import { loadRuntime, saveRuntime, deleteRuntime } from './runtime-store.js';

// 切播目标枚举（禁止外部直接传原始参数，先映射校验）
const SWITCH_TARGETS = { MAIN: 0, BACKUP: 1, SLATE: 2 };
const SWITCH_TARGET_VALUES = new Set(Object.values(SWITCH_TARGETS));

// 当前各房间的切播状态
const switcherStates = new Map(); // roomStream → { current: 0|1|2, autoFailover: bool, monitor }

// 生成垫片信号（彩条 + "信号中断" 文字 + 1kHz 测试音）
function buildSlateFilter(text = '信号中断 SIGNAL LOST') {
  // 返回 lavfi 输入的 filter 描述；统一走 escapeFilterText（转义顺序正确，覆盖反斜杠）
  const safeText = escapeFilterText(text);
  return {
    video: `smptebars=size=1280x720:rate=25,drawtext=text='${safeText}':fontsize=48:fontcolor=white:box=1:boxcolor=black@0.6:x=(w-text_w)/2:y=(h-text_h)/2`,
    audio: 'sine=frequency=1000:sample_rate=48000',
  };
}

// 启动切播编排器
// mainUrl: 主路流地址
// backupUrl: 备路流地址（可选）
// slateText: 垫片文字
// outStream: 输出流名
export async function startSwitcher(roomStream, opts = {}) {
  validateRoomStreamName(roomStream); // 输出流名/容器名白名单
  const { mainUrl, backupUrl, slateText, autoFailover = true, initialMap = 0 } = opts;
  if (!mainUrl) throw new Error('需要主路地址');
  const outUrl = `rtmp://zlm:1935/live/${roomStream}_pgm`; // 节目输出流
  const slate = buildSlateFilter(slateText);

  // 构建 ffmpeg 命令（多输入 + streamselect + zmq）
  const inputs = [
    ['-i', mainUrl],                              // 输入0: 主路
    backupUrl ? ['-i', backupUrl] : ['-f', 'lavfi', '-i', `nullsrc=s=1280x720:r=25`], // 输入1: 备路（或空）
    ['-f', 'lavfi', '-i', slate.video],           // 输入2: 垫片视频
    ['-f', 'lavfi', '-i', slate.audio],           // 输入3: 垫片音频
  ];

  // streamselect 切换（视频用2或3输入，音频对应）
  // 视频输入数：主0 + 备1 + 垫2 = 3路
  // 音频输入数：主0 + 备1 + 垫3 = 3路
  const hasBackup = !!backupUrl;
  const vInputs = hasBackup ? 3 : 2;
  // initialMap：初始选路（0=主路 1=备路 2=垫片），由 startSwitcher 接收；动态切换通过重启 job 改 map（R1）
  const filter = hasBackup
    ? `[0:v][1:v][2:v]streamselect@vsel=inputs=${vInputs}:map=${initialMap}[v];[0:a][1:a][3:a]astreamselect@asel=inputs=3:map=${initialMap}[a]`
    : `[0:v][2:v]streamselect@vsel=inputs=2:map=${initialMap}[v];[0:a][3:a]astreamselect@asel=inputs=2:map=${initialMap}[a]`;

  const cmd = [
    ...inputs.flat(),
    '-filter_complex', filter,
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '50',
    '-c:a', 'aac', '-f', 'flv', outUrl,
  ];

  const result = await dispatchJob({ type: 'switch', name: `switch-${roomStream}`, cmd });
  const state = { current: initialMap, autoFailover, mainUrl, backupUrl, outStream: `${roomStream}_pgm` };
  switcherStates.set(roomStream, state);

  // 启动自动故障切换监控
  if (autoFailover) startFailoverMonitor(roomStream);
  return { containerId: result.id, ...state };
}

// 去 docker 后无 zmq（无 docker exec）：动态切换降级为「重启切播 job 用新 map」（R1）
// 移除 zmqSwitch 的 docker.exec 依赖，统一用开关选路（job-dispatch → ffmpeg 服务或 docker 回退）
async function applySwitch(roomStream, target) {
  const num = Number(target);
  if (!SWITCH_TARGET_VALUES.has(num)) throw new Error(`非法的切播目标: ${num}`);
  const state = switcherStates.get(roomStream);
  if (!state) throw new Error('切播未运行');
  const { mainUrl, backupUrl, slateText, autoFailover } = state;
  await stopSwitcher(roomStream);
  await startSwitcher(roomStream, { mainUrl, backupUrl, slateText, autoFailover, initialMap: num });
  console.log(`[switcher] ${roomStream} 切到 ${['主路', '备路', '垫片'][num]}`);
  return getSwitcherState(roomStream);
}

export async function switchTo(roomStream, target) {
  return applySwitch(roomStream, target);
}

// 主路健康检查 + 自动故障切换
function startFailoverMonitor(roomStream) {
  const state = switcherStates.get(roomStream);
  if (!state) return;
  const timer = setInterval(async () => {
    try {
      // 用 ffprobe 探测主路是否存活（走统一加固封装：校验+原生超时+SSRF 防护）
      await safeProbeStream(state.mainUrl, { timeoutMs: 5000 });
      // 主路恢复，切回主路
      if (state.current !== 0) {
        console.log(`[switcher] ${roomStream} 主路恢复，切回主路`);
        await applySwitch(roomStream, 0);
      }
    } catch {
      // 主路异常，切到备路或垫片
      if (state.current === 0) {
        const target = state.backupUrl ? 1 : 2;
        console.log(`[switcher] ${roomStream} 主路异常，切到 ${['', '备路', '垫片'][target]}`);
        await applySwitch(roomStream, target);
      }
    }
  }, 10000); // 每10秒检查
  state.monitor = timer;
}

export async function stopSwitcher(roomStream) {
  const state = switcherStates.get(roomStream);
  if (state?.monitor) clearInterval(state.monitor);
  await cancelJobDispatch(`switch-${roomStream}`).catch(() => { });
  switcherStates.delete(roomStream);
  // 从 runtime 中删除该房间的条目
  const all = loadRuntime('switcher', {});
  if (all[roomStream]) {
    delete all[roomStream];
    if (Object.keys(all).length === 0) deleteRuntime('switcher');
    else saveRuntime('switcher', all);
  }
}

export function getSwitcherState(roomStream) {
  const s = switcherStates.get(roomStream);
  if (!s) return null;
  // 排除 monitor（Timer 对象不可序列化）
  const { monitor: _monitor, ...rest } = s;
  return rest;
}

// P5: 启动时恢复（保留 monitor 字段需在 switcherStates Map 中重新创建 monitor timer）
// 实际策略：只恢复状态查询，监控 timer 需用户在 UI 上重新"启动切播"以激活
export function restoreSwitchers() {
  const all = loadRuntime('switcher', {});
  for (const [stream, state] of Object.entries(all)) {
    // 只放回内存 Map（不重启 ffmpeg 容器，假定容器仍存活或已被 docker-orchestrator 清理）
    switcherStates.set(stream, { ...state, monitor: null });
    console.log(`[switcher] 恢复状态: ${stream} current=${state.current}`);
  }
}
