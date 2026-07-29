// API 封装（四状态机 + 角标 + EPG）
import axios, { type InternalAxiosRequestConfig } from 'axios';
const http = axios.create({ baseURL: '/api', withCredentials: true, timeout: 15000 });
// 响应拦截器：401 跳登录；不解包 res.data（返回完整 AxiosResponse，调用方按需取 .data，类型即 any）
http.interceptors.response.use((res) => res, (err) => {
  if (err.response?.status === 401 && !err.config?.url?.includes('/me')) window.location.hash = '#/login';
  return Promise.reject(err);
});

// A4 CSRF：写请求自动携带 double-submit token（与后端 /api/csrf-token 配套）
let csrfToken: string | null = null;
async function ensureCsrf(): Promise<void> {
  if (csrfToken) return;
  try {
    const r = await http.get<{ token?: string }>('/csrf-token');
    csrfToken = r.data.token ?? null;
  } catch {
    csrfToken = null;
  }
}
http.interceptors.request.use(async (config: InternalAxiosRequestConfig) => {
  const method = (config.method || 'get').toLowerCase();
  if (['post', 'put', 'patch', 'delete'].includes(method)) {
    const url = config.url || '';
    if (!url.includes('/login') && !url.includes('/csrf-token')) {
      await ensureCsrf();
      if (csrfToken) config.headers.set('x-csrf-token', csrfToken);
    }
  }
  return config;
});

export const api = {
  login: (p: string) => { csrfToken = null; return http.post('/login', { password: p }); },
  login2fa: (code: string, recovery = false) => http.post('/login/2fa', recovery ? { recoveryCode: code } : { code }),
  logout: () => http.post('/logout'),
  me: () => http.get('/me'),
  dashboard: () => http.get('/dashboard'),
  health: () => http.get('/health'),
  streams: () => http.get('/streams'),
  auth: { get: () => http.get('/auth'), update: (d: object) => http.put('/auth', d), changePassword: (newPwd: string) => http.post('/change-password', { newPassword: newPwd }) },
  // 两步验证（2FA）
  twoFactor: {
    status: () => http.get('/2fa/status'),
    setup: (label?: string) => http.post('/2fa/setup', label ? { label } : {}),
    confirm: (token: string) => http.post('/2fa/confirm', { token }),
    disable: (token: string) => http.post('/2fa/disable', { token }),
    regenerate: (token: string) => http.post('/2fa/recovery/regenerate', { token }),
  },
  // 审计日志（F-08）
  audit: {
    list: (params: object = {}) => http.get('/audit', { params }),
    clear: (before?: string) => http.post('/audit/clear', { before }),
  },
  urls: (a: string, s: string, t?: string, pgm?: boolean) => http.get('/urls', { params: { app: a, stream: s, token: t, ...(pgm ? { pgm: 'true' } : {}) } }),
  // 单流详情 + 拉流协议连通性检测（预览里 RTMP/RTSP/SRT 用其确认可用性）
  streamDetail: (app: string, stream: string) => http.get(`/streams/${app}/${stream}`),
  media: {
    list: (t = 'all') => http.get('/media', { params: { type: t } }),
    upload: (file: File, type?: string, onProgress?: (p: number) => void) => {
      const fd = new FormData(); fd.append('file', file); if (type) fd.append('type', type);
      return http.post('/media/upload', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: (e) => onProgress?.(e.total ? Math.round((e.loaded / e.total) * 100) : 0) });
    },
  },
  // 房间
  rooms: {
    list: (params?: { page?: number; limit?: number }) => http.get('/rooms', { params }), get: (id: string) => http.get(`/rooms/${id}`),
    add: (d: object) => http.post('/rooms', d), update: (id: string, d: object) => http.put(`/rooms/${id}`, d), remove: (id: string) => http.delete(`/rooms/${id}`),
    setFeature: (id: string, f: string, c: object) => http.post(`/rooms/${id}/${f}`, c),
    ready: (id: string) => http.post(`/rooms/${id}/ready`),
    start: (id: string) => http.post(`/rooms/${id}/start`),
    stop: (id: string) => http.post(`/rooms/${id}/stop`),
    reset: (id: string) => http.post(`/rooms/${id}/reset`),
    rollbackReady: (id: string) => http.post(`/rooms/${id}/rollback-ready`),
    rollbackPending: (id: string) => http.post(`/rooms/${id}/rollback-pending`),
    setPgmLock: (id: string, lock: 'auto' | 'filler' | 'src') => http.post(`/rooms/${id}/pgm-lock`, { lock }),
    checkSource: (url: string) => http.post('/source/check', { url }),
    checkPush: (id: string) => http.post(`/rooms/${id}/source/check`),
    toggleFeature: (id: string, feature: string, enabled: boolean) => http.post(`/rooms/${id}/features/${feature}`, { enabled }),
    quality: {
      get: (id: string) => http.get(`/rooms/${id}/quality`),
      run: (id: string) => http.post(`/rooms/${id}/quality/run`),
      history: (id: string) => http.get(`/rooms/${id}/quality/history`),
      batch: (ids?: string[]) => http.post(`/rooms/quality/batch`, ids ? { ids } : {}),
      // SSE 进度流地址（供 EventSource 直接消费）
      streamUrl: (id: string) => `/api/rooms/${id}/quality/stream`,
    },
  },
  // 角标库
  overlays: {
    list: () => http.get('/overlays'), add: (d: object) => http.post('/overlays', d),
    update: (id: string, d: object) => http.put(`/overlays/${id}`, d), remove: (id: string) => http.delete(`/overlays/${id}`),
  },
  // EPG
  epg: {
    get: (roomId: string) => http.get(`/epg/${roomId}`),
    set: (roomId: string, d: object) => http.post(`/epg/${roomId}`, d),
    current: (roomId: string) => http.get(`/epg/${roomId}/current`),
  },
  // 延时播出
  delay: {
    start: (id: string, sec: number) => http.post(`/rooms/${id}/delay/start`, { delaySec: sec }),
    stop: (id: string) => http.post(`/rooms/${id}/delay/stop`),
    adjust: (id: string, sec: number) => http.put(`/rooms/${id}/delay/adjust`, { delaySec: sec }),
  },
  // 音频处理
  audio: {
    start: (id: string, cfg: object) => http.post(`/rooms/${id}/audio/start`, cfg),
    stop: (id: string) => http.post(`/rooms/${id}/audio/stop`),
    monitorUrl: (id: string) => `/api/rooms/${id}/audio/monitor`,
  },
  // 紧急切播
  switcher: {
    start: (id: string, cfg: object) => http.post(`/rooms/${id}/switcher/start`, cfg),
    stop: (id: string) => http.post(`/rooms/${id}/switcher/stop`),
    cut: (id: string, target: number) => http.post(`/rooms/${id}/switcher/cut`, { target }),
    state: (id: string) => http.get(`/rooms/${id}/switcher/state`),
  },
  // 对账 / 自愈（Story 4.2 / 4.3）：双轴报告 + 手动触发（AD-4 鉴权）
  reconcile: {
    get: () => http.get('/reconcile'),
    trigger: () => http.post('/reconcile'),
  },
};
export default api;
