import { create } from 'zustand';
import api from '../api';

interface ConfigState {
  // 播放/拉流基址：空 = 同机默认（proto//hostname:zlmHttpPort）。可由 /api/me 覆盖（反向代理/同源场景）。
  playBaseUrl: string;
  zlmHttpPort: number; // ZLM HTTP 端口（HLS/HTTP-FLV/TS 拉流）
  cdnEnabled: boolean; // 后端 url-generator 是否产出 cdn 段
  loaded: boolean;
  loadConfig: () => Promise<void>;
  setPlayBaseUrl: (u: string) => void;
}

// 播放地址统一收口（AD-17-P1）：所有页面不再硬编码 ZLM 端口，
// 基址由本 store 解析，默认同机 ZLM 端口，可由 /api/me 注入。
export const useConfigStore = create<ConfigState>((set) => ({
  playBaseUrl: '',
  zlmHttpPort: 8092,
  cdnEnabled: false,
  loaded: false,
  loadConfig: async () => {
    try {
      const me: any = await api.me();
      set({
        playBaseUrl: me?.playBaseUrl || '',
        zlmHttpPort: typeof me?.zlmHttpPort === 'number' ? me.zlmHttpPort : 8092,
        cdnEnabled: !!me?.cdnEnabled,
        loaded: true,
      });
    } catch {
      set({ loaded: true });
    }
  },
  setPlayBaseUrl: (playBaseUrl) => set({ playBaseUrl }),
}));

// 解析播放基址：playBaseUrl 优先，否则回退同机 ZLM 端口
export function resolvePlayBase(s: Pick<ConfigState, 'playBaseUrl' | 'zlmHttpPort'>): string {
  if (s.playBaseUrl) return s.playBaseUrl.replace(/\/+$/, '');
  const proto = typeof window !== 'undefined' ? window.location.protocol : 'http:';
  const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  return `${proto}//${host}:${s.zlmHttpPort}`;
}
