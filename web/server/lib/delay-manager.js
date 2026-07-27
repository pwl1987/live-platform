// 直播延时播出（Timeshift）
// 方案：第一级 ffmpeg 把源流写成滑动窗口 HLS（落盘），第二级 ffmpeg 延时 N 秒后重新推流
// 延时秒数 ≈ hls_time × hls_list_size
import { dispatchJob, cancelJobDispatch } from './job-dispatch.js';
import { loadRuntime, saveRuntime, deleteRuntime } from './runtime-store.js';

const DELAY_DIR = '/record/timeshift'; // 容器内路径（挂载的 record 目录下）

// 启动延时播出
// roomStream: 房间流名（源流）
// delaySec: 延时秒数
// 输出到 {roomStream}_delay 流
export async function startDelay(roomStream, delaySec) {
  const hlsTime = 2; // 每段 2 秒
  const listSize = Math.max(2, Math.ceil(delaySec / hlsTime)); // 窗口大小
  const m3u8 = `${DELAY_DIR}/${roomStream}.m3u8`;
  const srcUrl = `rtmp://zlm:1935/live/${roomStream}`;
  const outUrl = `rtmp://zlm:1935/live/${roomStream}_delay`;

  // 第一级：源流 → 滑动窗口 HLS（落盘，保留最近 N 秒）
  // 注意：这级用 copy，不重编码
  const stage1 = await dispatchJob({
    type: 'delay',
    name: `delay-s1-${roomStream}`,
    cmd: ['-i', srcUrl, '-c', 'copy', '-f', 'hls',
      '-hls_time', String(hlsTime),
      '-hls_list_size', String(listSize),
      '-hls_flags', 'delete_segments+omit_endlist',
      m3u8],
  });

  // 第二级：延时后从 HLS 重新推流（-re 按真实速率消费）
  const stage2 = await dispatchJob({
    type: 'delay',
    name: `delay-s2-${roomStream}`,
    cmd: ['-re', '-i', m3u8, '-c', 'copy', '-f', 'flv', outUrl],
  });

  return { stage1Id: stage1.id, stage2Id: stage2.id, delaySec, hlsTime, listSize };
}

export async function stopDelay(roomStream) {
  await cancelJobDispatch(`delay-s1-${roomStream}`).catch(() => {});
  await cancelJobDispatch(`delay-s2-${roomStream}`).catch(() => {});
  // P5: 清理 runtime 状态
  const all = loadRuntime('delay', {});
  if (all[roomStream]) {
    delete all[roomStream];
    if (Object.keys(all).length === 0) deleteRuntime('delay');
    else saveRuntime('delay', all);
  }
}

// P5: 持久化延时配置（startDelay 返回前调用）
export function saveDelayState(roomStream, info) {
  const all = loadRuntime('delay', {});
  all[roomStream] = info;
  saveRuntime('delay', all);
}

// 动态调整延时（需重启第二级）
export async function adjustDelay(roomStream, delaySec) {
  await stopDelay(roomStream);
  return startDelay(roomStream, delaySec);
}
