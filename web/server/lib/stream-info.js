// 流综合信息查询：某路流是否在线、可用拉流协议(schemas)、逐轨编码/帧率/码率。
// 供三类场景复用：仪表盘活跃流明细、内容源推流检测、预览拉流协议连通性检测。
// 注意：ZLM getMediaInfo 多数版本逐轨不含 bit_rate，视频码率回退到流总码率 bytesSpeed。
import * as zlm from './zlm-client.js';

const VHOST = '__defaultVhost__';

// 浏览器可原生渲染的拉流协议（其余 RTMP/RTSP/SRT 在网页里出不了画面，只能做连通性检测）
export const BROWSER_PLAYABLE = new Set(['http-flv', 'hls', 'webrtc']);

// 返回某路流(app/stream)的综合信息
export async function getStreamDetail(app = 'live', stream) {
  app = app || 'live';
  let list = [];
  try {
    const r = await zlm.getMediaList({ app, stream });
    list = Array.isArray(r?.data) ? r.data : [];
  } catch {
    list = [];
  }
  const online = list.some((s) => (s.aliveSecond || 0) > 0);
  const schemas = [...new Set(list.map((s) => s.schema).filter(Boolean))];
  // 取首个存活的 schema（没有则取任意一个，便于给出编码信息）
  const pick = list.find((s) => (s.aliveSecond || 0) > 0) || list[0];
  // getMediaList 的条目多数版本已自带 tracks（含 codec/fps/分辨率/采样率），直接复用，省一次 API。
  // 仅当条目不含 tracks 时回退 getMediaInfo；getMediaInfo 返回扁平 body（tracks 在顶层，无 data 包裹）
  // 也兼容部分版本用 data 包裹的情况。
  let info = pick || null;
  if (pick && (!pick.tracks || pick.tracks.length === 0)) {
    try {
      const ri = await zlm.getMediaInfo({ schema: pick.schema, vhost: VHOST, app, stream });
      if (ri && ri.code === 0) info = (ri.data && Object.keys(ri.data).length) ? ri.data : ri;
    } catch {
      /* 拉详情失败不致命，online/schemas 仍可用 */
    }
  }
  const tracks = info?.tracks || [];
  const v = tracks.find((t) => t.codec_type === 0);
  const a = tracks.find((t) => t.codec_type === 1);
  return {
    online,
    schemas,
    originType: info?.originType ?? null,
    originTypeStr: info?.originTypeStr ?? null,
    aliveSecond: info?.aliveSecond ?? null,
    bytesSpeed: info?.bytesSpeed ?? null,
    videoCodec: v?.codec_id_name ?? null,
    audioCodec: a?.codec_id_name ?? null,
    fps: v?.fps ?? null,
    width: v?.width ?? null,
    height: v?.height ?? null,
    audioSampleRate: a?.sample_rate ?? null,
    audioChannels: a?.channels ?? null,
    // 逐轨码率：ZLM 多数版本不含，回退总码率
    videoBitrate: v?.bit_rate ?? info?.bytesSpeed ?? null,
    audioBitrate: a?.bit_rate ?? null,
  };
}
