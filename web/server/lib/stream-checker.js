// 拉流有效性检测 - 用 ffmpeg 实际拉流几秒验证
import { exec } from 'child_process';
import { promisify } from 'util';
const execAsync = promisify(exec);

// 检测拉流地址是否有效
// 返回 { valid, info, error }
export async function checkStream(url, timeoutMs = 8000) {
  // 用 ffprobe 探测（比 ffmpeg 轻），限时
  const cmd = `ffprobe -v error -show_entries stream=codec_type,codec_name,width,height,r_frame_rate,bit_rate -of json -rw_timeout ${timeoutMs * 1000} "${url}"`;
  try {
    const { stdout } = await execAsync(cmd, { timeout: timeoutMs + 3000 });
    const data = JSON.parse(stdout);
    const streams = data.streams || [];
    if (streams.length === 0) return { valid: false, error: '无媒体流' };
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    return {
      valid: true,
      info: {
        video: video ? { codec: video.codec_name, width: video.width, height: video.height, fps: video.r_frame_rate, bitrate: video.bit_rate } : null,
        audio: audio ? { codec: audio.codec_name, bitrate: audio.bit_rate } : null,
        streamCount: streams.length,
      },
    };
  } catch (e) {
    return { valid: false, error: e.message.split('\n')[0].slice(0, 100) };
  }
}
