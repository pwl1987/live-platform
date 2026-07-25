import { create } from 'zustand';

interface UiState {
  dark: boolean;
  loading: boolean;
  setDark: (v: boolean) => void;
  setLoading: (v: boolean) => void;
  toggleDark: () => void;
}

// 跨页面 UI 态（主题 / 全局 loading），避免散落 useState
export const useUiStore = create<UiState>((set) => ({
  dark: false,
  loading: false,
  setDark: (dark) => set({ dark }),
  setLoading: (v) => set({ loading: v }),
  toggleDark: () => set((s) => ({ dark: !s.dark })),
}));
