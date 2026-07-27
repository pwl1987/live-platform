// NDJSON 行帧解析：把流数据缓冲切分为完整行（跳过空行），返回剩余未成行缓冲。
// server.js 与跨进程 ffmpeg 协议共用，抽出避免重复（评审去重）。
// @param {string|Buffer} chunk 新到的数据块
// @param {string} [remainder] 上一次遗留的半行
// @returns {{lines: string[], remainder: string}}
export function splitNdjson(chunk, remainder = '') {
  const text = remainder + chunk.toString();
  const lines = [];
  let buf = text;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.trim()) lines.push(line);
  }
  return { lines, remainder: buf };
}
