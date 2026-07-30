import { create } from 'zustand';
import api from '../api';

interface ConfigState {
  // 播放/拉流基址：空 = 同机默认（proto//hostname:zlmHttpPort）。可由 /api/me 覆盖（反向代理/同源场景）。
  playBaseUrl: string;
  zlmHttpPort: number; // ZLM HTTP 端口（HLS/HTTP-FLV/TS 拉流）
  cdnEnabled: boolean; // 后端 url-generator 是否产出 cdn 段
  // 推流基址（RTMP 发布）：统一由后端 url-generator 产出，避免前端硬编码主机:端口（UX-DR-01）
  rtmpPushHost: string;
  rtmpPort: string;
  loaded: boolean;
  loadConfig: () => Promise<void>;
  setPlayBaseUrl: (u: string) => void;
  // 解析 RTMP 推流地址：rtmp://{rtmpPushHost}:{rtmpPort}/{app}/{stream}
  // pgm=true 时流名追加 _src（PGM 主源推流地址，对外 PGM 输出仍是 <stream>）
  resolvePushUrl: (opts: { app?: string; stream?: string; pgm?: boolean }) => string;
}

// 播放/推流地址统一收口（AD-17-P1 / Story 4.1）：所有页面不再硬编码 ZLM 端口，
// 基址由本 store 解析。播放基址默认同机 ZLM 端口（可由 /api/me 注入）；
// 推流基址以后端 url-generator（/api/urls 的 publish.rtmp）为唯一真相源，
// 自动适配 SERVER_IP / 端口映射 / CDN，反向代理或 CDN 环境下地址均正确。
export const useConfigStore = create<ConfigState>((set, get) => ({
  playBaseUrl: '',
  zlmHttpPort: 8092,
  cdnEnabled: false,
  rtmpPushHost: typeof window !== 'undefined' ? window.location.hostname : 'localhost',
  rtmpPort: '1935',
  loaded: false,
  loadConfig: async () => {
    try {
      const me = await api.me();
      // 推流基址统一由后端 url-generator 产出（UX-DR-01）：取 public/publish 的 rtmp host:port
      let rtmpPushHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
      let rtmpPort = '1935';
      try {
        const urls = await api.urls('live', '__probe__');
        const publish = urls.data?.publish ?? urls.data?.public?.publish ?? {};
        const raw = publish?.rtmp || '';
        if (raw) {
          const u = new URL(raw);
          if (u.hostname) rtmpPushHost = u.hostname;
          if (u.port) rtmpPort = u.port;
        }
      } catch {
        // api.urls 失败：回退到 me.playBaseUrl 解析出的真实推流域名，
        // 避免回退到浏览器访问地址（可能为 127.0.0.1 / 内网 IP）
        const pb = me.data?.playBaseUrl;
        if (pb) {
          try {
            const u = new URL(pb);
            if (u.hostname) rtmpPushHost = u.hostname;
            if (u.port) rtmpPort = u.port;
          } catch {
            /* 保持 window.location 兜底 */
          }
        } else {
          // 既无 urls 也无 playBaseUrl：只能回退到浏览器访问地址，
          // 可能为 127.0.0.1 / 内网 IP，推流域名或不可达，给出告警
          console.warn('[configStore] api.urls 失败且 playBaseUrl 为空，rtmpPushHost 回退到浏览器地址，推流或不可达');
        }
      }
      set({
        playBaseUrl: me.data?.playBaseUrl || '',
        zlmHttpPort: typeof me.data?.zlmHttpPort === 'number' ? me.data.zlmHttpPort : 8092,
        cdnEnabled: !!me.data?.cdnEnabled,
        rtmpPushHost,
        rtmpPort,
        loaded: true,
      });
    } catch {
      set({ loaded: true });
    }
  },
  setPlayBaseUrl: (playBaseUrl) => set({ playBaseUrl }),
  resolvePushUrl: ({ app = 'live', stream, pgm }) => {
    const { rtmpPushHost, rtmpPort } = get();
    const target = pgm ? `${stream}_src` : stream;
    return `rtmp://${rtmpPushHost}:${rtmpPort}/${app}/${target}`;
  },
}));

// 解析播放基址：playBaseUrl 优先，否则回退同机 ZLM 端口
export function resolvePlayBase(s: Pick<ConfigState, 'playBaseUrl' | 'zlmHttpPort'>): string {
  if (s.playBaseUrl) return s.playBaseUrl.replace(/\/+$/, '');
  const proto = typeof window !== 'undefined' ? window.location.protocol : 'http:';
  const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  return `${proto}//${host}:${s.zlmHttpPort}`;
}
