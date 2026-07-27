// ZLMediaKit REST API 客户端封装
// 文档: https://docs.zlmediakit.com/zh/guide/media_server/restful_api.html
import axios from 'axios';
import fs from 'fs';

const ZLM_HOST = process.env.ZLM_HOST || 'zlm';
const ZLM_API_PORT = process.env.ZLM_API_PORT || '80';
const BASE = `http://${ZLM_HOST}:${ZLM_API_PORT}/index/api`;

// ZLM 启动会自动生成随机 secret 并写回 config.ini，所以不能硬编码
// 从挂载的配置文件动态读取（web 容器挂载了 zlm/conf），并支持热加载（FR-16 / AD-2）
const ZLM_CONF_PATH = process.env.ZLM_CONF_INI_PATH || '/app/config/zlm-config.ini';
const SECRET_RELOAD_COOLDOWN_MS = 30000;

// 环境变量显式注入的 secret 优先，且不参与热加载（重启才生效）
const ZLM_SECRET_ENV = process.env.ZLM_SECRET || '';
let secretCache = ZLM_SECRET_ENV;
let lastReloadAt = 0;
let reloadPromise = null;

// 从挂载的 config.ini 读取 secret（ZLM 重启 / secret 轮换后写回）
function readSecretFromIni() {
  try {
    const ini = fs.readFileSync(ZLM_CONF_PATH, 'utf-8');
    const m = ini.match(/^secret=(.+)$/m);
    if (m) return m[1].trim();
  } catch {
    // 文件不存在或无权限时由调用方决定 fallback
  }
  return null;
}

// 初始装载：仅当环境变量未注入时才读配置文件（AD-2 懒重读起点）
if (!ZLM_SECRET_ENV) {
  const fromIni = readSecretFromIni();
  if (fromIni) {
    secretCache = fromIni;
    console.log(`[zlm-client] 从配置文件读取 secret: ${secretCache.slice(0, 8)}...`);
  } else {
    console.warn('[zlm-client] 未配置 ZLM_SECRET 且无法读取配置文件 secret，调用将带空 secret');
  }
}

// 当前生效的 secret（供测试 / 逃生舱读取）
export function getSecret() {
  return secretCache;
}

// 热加载：重新读取 config.ini 刷新 secret 缓存（FR-16 secret 热加载）
// 仅当 secret 来自配置文件（未用 env 注入）时才生效；冷却由 maybeReloadOn401 控制
export async function reloadSecret() {
  if (ZLM_SECRET_ENV) {
    return { reloaded: false, reason: 'env-injected' };
  }
  const fresh = readSecretFromIni();
  if (fresh === null) {
    return { reloaded: false, reason: 'read-failed' };
  }
  const changed = fresh !== secretCache;
  secretCache = fresh;
  lastReloadAt = Date.now();
  return { reloaded: true, changed, secret: secretCache.slice(0, 8) };
}

// 收到 ZLM 401 时带冷却地触发一次重读，避免并发 401 引发重读风暴（AD-2 节流）
async function maybeReloadOn401() {
  const now = Date.now();
  if (now - lastReloadAt < SECRET_RELOAD_COOLDOWN_MS) {
    return false; // 冷却期内不再重读
  }
  if (reloadPromise) {
    try { await reloadPromise; } catch { /* 复用在途重读结果 */ }
    return true;
  }
  reloadPromise = reloadSecret().finally(() => { reloadPromise = null; });
  try {
    await reloadPromise;
    return true;
  } catch {
    return false;
  }
}

// 统一的 GET 调用（自动带 secret）；遇 ZLM 401 冷却重读 secret 后重试一次（AD-2）
async function get(api, params = {}, isRetry = false) {
  try {
    const res = await axios.get(`${BASE}/${api}`, {
      params: { secret: secretCache, ...params },
      timeout: 8000,
    });
    // ZLM 返回 { code: 0, data: ... } 或 { code: 非0, msg: ... }
    if (res.data && res.data.code !== 0) {
      const err = new Error(`ZLM ${api} 失败: ${res.data.msg || JSON.stringify(res.data)}`);
      err.zlmCode = res.data.code;
      throw err;
    }
    return res.data;
  } catch (err) {
    if (!isRetry && err.response && err.response.status === 401) {
      const reloaded = await maybeReloadOn401();
      if (reloaded) {
        return get(api, params, true);
      }
    }
    throw err;
  }
}

// ============ 服务器/配置 ============
export const getServerConfig = () => get('getServerConfig');

// ============ A-2 能力探针：ZLM 多源 URL failover（FR-15 / 5-1）============
// PRD §8 标注 A-2（addStreamProxy 多源 url ';' 自动 failover）为"未定/待实测"。
// 默认保守：未确证前不乐观启用原生多源路径，由 web 侧软 failover 保证（降级安全）。
// 运维在确证 ZLM 版本支持后调用 setNativeMultiSourceSupported(true) 启用原生路径。
let nativeMultiSourceSupported = false;
export function setNativeMultiSourceSupported(v) { nativeMultiSourceSupported = !!v; }
export function isNativeMultiSourceSupported() { return nativeMultiSourceSupported; }
export async function probeNativeMultiSource() {
  // 真实能力以运维确证结果为准（默认 false 保守），避免依赖版本号猜测误启用导致无声失败。
  // 此处仅做连通性确认，不强行推断版本。
  try { await getServerConfig(); return nativeMultiSourceSupported; }
  catch { return false; }
}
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
export const addStreamProxy = (params = {}) => {
  const p = {
    vhost: '__defaultVhost__',
    app: 'live',
    enable_hls: 1,
    enable_mp4: 0,
    retry_count: -1,   // 无限重试
    ...params,
  };
  // A-2：多源 URL 用 ';' 连接交给 ZLM 原生 failover（FR-15）；单源/不支持时退化为单 url
  if (Array.isArray(p.url)) p.url = p.url.filter(Boolean).join(';');
  return get('addStreamProxy', p);
};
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
