// 性能调优统一旋钮（Story 3-5 / Epic 3）
// 集中 TRANSCODE_* / HLS_* / CACHE_* / CDN_* 命名空间，经 env 可改、restart 生效。
// 仅做"声明 + 解析 + 只读暴露"，业务消费留给 3-1/3-2/3-4。
// 性能度量对照见 docs/on-call.md §7 与 2.7 的 perf.<scope>.<metric> 基线。

function toNum(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function toBool(v, d) {
  if (v === undefined || v === null || v === '') return d;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function toStr(v, d) {
  if (v === undefined || v === null || v === '') return d;
  return String(v).trim();
}

function cast(def, raw) {
  switch (def.type) {
    case 'int': return toNum(raw, def.default);
    case 'bool': return toBool(raw, def.default);
    default: return toStr(raw, def.default);
  }
}

// 旋钮定义（含推荐值与说明，供端点与文档复用）
export const TUNING_SCHEMA = [
  // ===== 转码（3-1 消费）=====
  { env: 'TRANSCODE_PRESET', group: 'transcode', type: 'string', default: 'veryfast', recommended: 'veryfast', desc: 'x264 编码预设：越快 CPU 越低、压缩率略降' },
  { env: 'TRANSCODE_VBITRATE', group: 'transcode', type: 'int', default: 1000, min: 100, max: 20000, desc: '默认视频码率 (kbps)' },
  { env: 'TRANSCODE_ABITRATE', group: 'transcode', type: 'int', default: 64, min: 8, max: 512, desc: '默认音频码率 (kbps)' },
  { env: 'TRANSCODE_RESOLUTION', group: 'transcode', type: 'string', default: '1280x720', desc: '默认输出分辨率 WxH' },
  { env: 'TRANSCODE_FPS', group: 'transcode', type: 'int', default: 25, min: 1, max: 60, desc: '默认帧率' },
  { env: 'TRANSCODE_GOP_MULT', group: 'transcode', type: 'int', default: 2, min: 1, max: 10, desc: 'GOP = fps × GOP_MULT' },
  { env: 'TRANSCODE_TUNE', group: 'transcode', type: 'string', default: 'zerolatency', desc: 'x264 tune，超低延迟用 zerolatency' },
  { env: 'TRANSCODE_MAXRATE', group: 'transcode', type: 'int', default: 0, min: 0, max: 40000, desc: 'VBV 最大码率 kbps，0=自动(1.2×vbitrate)' },
  { env: 'TRANSCODE_BUFSIZE', group: 'transcode', type: 'int', default: 0, min: 0, max: 80000, desc: 'VBV 缓冲 kbps，0=自动(2×vbitrate)' },
  { env: 'TRANSCODE_HWACCEL', group: 'transcode', type: 'string', default: 'auto', desc: '硬件加速 auto / vaapi / nvenc / none' },
  { env: 'TRANSCODE_THREADS', group: 'transcode', type: 'int', default: 0, min: 0, max: 64, desc: '编码线程数，0=跟随 FFMPEG_CPU_LIMIT' },
  { env: 'TRANSCODE_CRF', group: 'transcode', type: 'int', default: 0, min: 0, max: 51, desc: 'CRF 恒定质量模式（0=关闭，用码率模式）' },
  // ===== HLS（3-2 消费）=====
  { env: 'HLS_SEGMENT_MS', group: 'hls', type: 'int', default: 2000, min: 200, max: 10000, desc: 'HLS 切片时长 (ms)' },
  { env: 'HLS_SEG_NUM', group: 'hls', type: 'int', default: 3, min: 1, max: 20, desc: '播放列表窗口切片数' },
  { env: 'HLS_FAST_START', group: 'hls', type: 'bool', default: true, desc: '分片 MP4 faststart' },
  { env: 'HLS_LOW_LATENCY', group: 'hls', type: 'bool', default: true, desc: '低延迟 HLS（LL-HLS）' },
  // ===== 缓存 / SQLite（3-4 消费）=====
  { env: 'CACHE_ROOMS_TTL', group: 'cache', type: 'int', default: 5, min: 0, max: 300, desc: 'rooms 配置缓存 TTL (s)，0=不缓存' },
  { env: 'CACHE_RUNTIME_TTL', group: 'cache', type: 'int', default: 2, min: 0, max: 300, desc: 'runtime 缓存 TTL (s)' },
  { env: 'SQLITE_WAL', group: 'cache', type: 'bool', default: true, desc: 'SQLite WAL 模式' },
  { env: 'SQLITE_BUSY_TIMEOUT', group: 'cache', type: 'int', default: 5000, min: 0, max: 60000, desc: 'SQLite busy_timeout (ms)' },
  { env: 'SQLITE_SYNCHRONOUS', group: 'cache', type: 'string', default: 'NORMAL', desc: 'SQLite synchronous: OFF / NORMAL / FULL' },
  // ===== CDN（3-3 消费）=====
  { env: 'CDN_BASE_URL', group: 'cdn', type: 'string', default: '', desc: 'CDN 回源基址，空=源站直出' },
  { env: 'CDN_NODES', group: 'cdn', type: 'string', default: '', desc: '边缘节点列表（逗号分隔），空=不分发' },
  { env: 'CDN_AUTH_PARAM', group: 'cdn', type: 'string', default: '', desc: '回源鉴权 query 参数名，空=不鉴权' },
];

// 分组后的当前调优值（键为原 env 名，便于与设置项一一对应）
export function getTuning() {
  const groups = {};
  for (const def of TUNING_SCHEMA) {
    const g = groups[def.group] || (groups[def.group] = {});
    const raw = process.env[def.env];
    g[def.env] = cast(def, raw === undefined ? def.default : raw);
  }
  return groups;
}

// 含元数据的明细（source 标记 default / env，便于前端展示"是否被覆盖"）
export function getTuningDetail() {
  return TUNING_SCHEMA.map((d) => {
    const raw = process.env[d.env];
    return { ...d, value: cast(d, raw === undefined ? d.default : raw), source: raw === undefined ? 'default' : 'env' };
  });
}

export default { TUNING_SCHEMA, getTuning, getTuningDetail };
