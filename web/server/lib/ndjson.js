// NDJSON 行帧解析：把流数据缓冲切分为完整行（跳过空行），返回剩余未成行缓冲。
// ffmpeg-client.js 与 ffmpeg 服务协议共用，抽出避免重复（评审去重）。
// 注意：本模块与 ffmpeg/service/ndjson.js 为同一逻辑的独立拷贝，因二者分属不同可部署服务。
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
