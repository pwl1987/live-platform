import { create } from 'zustand';

interface MonitorState {
  // 音频电平（SSE /api/rooms/:id/audio/monitor），{ m: 主电平, s: 副电平 } 0-100
  levels: { m: number; s: number } | null;
  qualityReport: any | null; // 播放质量上报（丢帧/卡顿/首帧）
  setLevels: (levels: { m: number; s: number } | null) => void;
  setQualityReport: (q: any | null) => void;
}

// 仪表盘 / 播放质量（AD-17-P3：监控态集中在 store，组件只订阅）
export const useMonitorStore = create<MonitorState>((set) => ({
  levels: null,
  qualityReport: null,
  setLevels: (levels) => set({ levels }),
  setQualityReport: (qualityReport) => set({ qualityReport }),
}));
