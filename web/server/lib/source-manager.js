// 拉源管理 - 调 ZLM addStreamProxy 拉取外部流
// 支持: RTSP / RTMP / HLS / UDP(ZLM用addFFmpegSource兜底)
import { createCrudStore } from './store.js';
import * as zlm from './zlm-client.js';

const store = createCrudStore('sources.json', []);

// 根据源类型选择拉流方式
async function startProxy(source) {
  const { type, url, app, stream } = source;
  // RTSP/RTMP/HLS: 用原生 addStreamProxy
  if (type === 'rtsp' || type === 'rtmp' || type === 'hls') {
    const rtpType = type === 'rtsp' ? (source.rtpType ?? 0) : undefined; // 0=tcp
    const res = await zlm.addStreamProxy({
      app,
      stream,
      url,
      ...(rtpType !== undefined ? { rtp_type: rtpType } : {}),
    });
    return { proxyKey: res.data?.key, method: 'streamProxy' };
  }
  // UDP/UDP组播: ZLM原生不支持, 用 addFFmpegSource 兜底
  if (type === 'udp' || type === 'udp_multicast') {
    const dst = `rtmp://127.0.0.1:1935/${app}/${stream}`;
    // ffmpeg 拉 UDP 推 RTMP
    const ffmpegUrl = `"ffmpeg -i '${url}' -c copy -f flv ${dst}"`;
    const res = await zlm.addFFmpegSource({
      src_url: url,
      dst_url: dst,
      timeout_ms: 10000,
    });
    return { proxyKey: res.data?.key, method: 'ffmpegSource' };
  }
  throw new Error(`不支持的源类型: ${type}`);
}

export const sources = {
  list: () => store.list(),
  get: (id) => store.get(id),
  // 创建拉源配置（不立即启动）
  add: ({ name, type, url, app = 'live', stream, rtpType = 0, remark = '' } = {}) => {
    if (!stream) stream = `src_${Date.now().toString(36)}`;
    if (!['rtsp', 'rtmp', 'hls', 'udp', 'udp_multicast'].includes(type)) {
      throw new Error(`不支持的源类型: ${type}`);
    }
    return store.add({
      name: name || stream,
      type, url, app, stream, rtpType, remark,
      active: false, proxyKey: null, method: null,
    });
  },
  update: (id, patch) => store.update(id, patch),
  remove: async (id) => {
    const s = store.get(id);
    if (s?.active && s.proxyKey) {
      // 停止 ZLM 端的代理
      try {
        if (s.method === 'ffmpegSource') await zlm.delFFmpegSource(s.proxyKey);
        else await zlm.delStreamProxy(s.proxyKey);
      } catch (e) { /* 忽略删除失败 */ }
    }
    return store.remove(id);
  },
  // 启动拉源
  start: async (id) => {
    const s = store.get(id);
    if (!s) throw new Error('源不存在');
    if (s.active) return s;
    const result = await startProxy(s);
    return store.update(id, { active: true, ...result });
  },
  // 停止拉源
  stop: async (id) => {
    const s = store.get(id);
    if (!s || !s.active) return s;
    if (s.proxyKey) {
      try {
        if (s.method === 'ffmpegSource') await zlm.delFFmpegSource(s.proxyKey);
        else await zlm.delStreamProxy(s.proxyKey);
      } catch (e) { /* 忽略 */ }
    }
    return store.update(id, { active: false, proxyKey: null });
  },
};
