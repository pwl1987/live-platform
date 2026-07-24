// ZLMediaKit REST API 客户端封装
// 文档: https://docs.zlmediakit.com/zh/guide/media_server/restful_api.html
import axios from 'axios';
import fs from 'fs';

const ZLM_HOST = process.env.ZLM_HOST || 'zlm';
const ZLM_API_PORT = process.env.ZLM_API_PORT || '80';
const BASE = `http://${ZLM_HOST}:${ZLM_API_PORT}/index/api`;

// ZLM 启动会自动生成随机 secret 并写回 config.ini，所以不能硬编码
// 从挂载的配置文件动态读取（web 容器挂载了 zlm/conf）
const ZLM_CONF_PATH = '/app/config/zlm-config.ini';
let ZLM_SECRET = process.env.ZLM_SECRET || '';

// 若未通过环境变量指定，则尝试从配置文件读取
if (!ZLM_SECRET) {
  try {
    const ini = fs.readFileSync(ZLM_CONF_PATH, 'utf-8');
    const m = ini.match(/^secret=(.+)$/m);
    if (m) ZLM_SECRET = m[1].trim();
    console.log(`[zlm-client] 从配置文件读取 secret: ${ZLM_SECRET.slice(0, 8)}...`);
  } catch (e) {
    console.warn('[zlm-client] 无法读取 ZLM 配置文件, 使用环境变量 secret');
  }
}

// 统一的 GET 调用（自动带 secret）
async function get(api, params = {}) {
  const res = await axios.get(`${BASE}/${api}`, {
    params: { secret: ZLM_SECRET, ...params },
    timeout: 8000,
  });
  // ZLM 返回 { code: 0, data: ... } 或 { code: 非0, msg: ... }
  if (res.data && res.data.code !== 0) {
    const err = new Error(`ZLM ${api} 失败: ${res.data.msg || JSON.stringify(res.data)}`);
    err.zlmCode = res.data.code;
    throw err;
  }
  return res.data;
}

// 统一的 POST 调用
async function post(api, params = {}) {
  const res = await axios.post(`${BASE}/${api}`, null, {
    params: { secret: ZLM_SECRET, ...params },
    timeout: 8000,
  });
  if (res.data && res.data.code !== 0) {
    const err = new Error(`ZLM ${api} 失败: ${res.data.msg || JSON.stringify(res.data)}`);
    err.zlmCode = res.data.code;
    throw err;
  }
  return res.data;
}

// ============ 服务器/配置 ============
export const getServerConfig = () => get('getServerConfig');
export const setServerConfig = (params) => get('setServerConfig', params);
export const getStatistic = () => get('getStatistic');
export const getThreadsLoad = () => get('getThreadsLoad');
export const getVersion = () => get('version');

// ============ 流/会话查询 ============
export const getMediaList = (params = {}) => get('getMediaList', params);
export const getMediaInfo = (params) => get('getMediaInfo', params);
export const isMediaOnline = (params) => get('isMediaOnline', params);
export const getMediaPlayerList = (params) => get('getMediaPlayerList', params);
export const getAllSession = () => get('getAllSession');
export const closeStreams = (params) => get('close_streams', params);
export const kickSession = (id) => get('kick_session', { id });

// ============ 拉流代理 (核心: 拉取 RTSP/RTMP/HLS/UDP 源) ============
// vhost/app/stream 定义输出流名; url 是源地址; rtp_type 仅RTSP有效(0=tcp,1=udp,2=组播)
export const addStreamProxy = (params) => get('addStreamProxy', {
  vhost: '__defaultVhost__',
  app: 'live',
  enable_hls: 1,
  enable_mp4: 0,
  retry_count: -1,   // 无限重试
  ...params,
});
export const delStreamProxy = (key) => get('delStreamProxy', { key });

// 兜底: 用 ffmpeg 拉任意源(ZLM 原生不支持的协议, 如 UDP 组播)
export const addFFmpegSource = (params) => get('addFFmpegSource', params);
export const delFFmpegSource = (key) => get('delFFmpegSource', { key });

// ============ 转推代理 (一源多推到外部平台) ============
export const addStreamPusherProxy = (params) => get('addStreamPusherProxy', {
  vhost: '__defaultVhost__',
  app: 'live',
  retry_count: -1,
  ...params,
});
export const delStreamPusherProxy = (key) => get('delStreamPusherProxy', { key });

// ============ 录制 (动态开/停, 按流控制) ============
// type: 0=HLS, 1=MP4
export const startRecord = (params) => get('startRecord', { type: 1, vhost: '__defaultVhost__', ...params });
export const stopRecord = (params) => get('stopRecord', { type: 1, vhost: '__defaultVhost__', ...params });
export const isRecording = (params) => get('isRecording', { type: 1, vhost: '__defaultVhost__', ...params });

// ============ 截图 ============
export const getSnap = (params) => get('getSnap', params);

// 健康检查
export const healthCheck = async () => {
  try {
    await get('getServerConfig');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
};
