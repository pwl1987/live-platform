import { create } from 'zustand';

interface UiState {
  dark: boolean;
  loading: boolean;
  setDark: (v: boolean) => void;
  setLoading: (v: boolean) => void;
  toggleDark: () => void;
}

// 跨页面 UI 态（主题 / 全局 loading），避免散落 useState
const LS_THEME = 'lp-theme';
function readInitialDark(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(LS_THEME) === 'dark';
  } catch {
    return false;
  }
}
const initialDark = readInitialDark();

function persistDark(dark: boolean) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LS_THEME, dark ? 'dark' : 'light');
    }
  } catch {
    /* 隐私模式 / 配额超限等场景忽略持久化失败，不阻塞主题切换 */
  }
}

export const useUiStore = create<UiState>((set) => ({
  dark: initialDark,
  loading: false,
  setDark: (dark) => {
    persistDark(dark);
    set({ dark });
  },
  setLoading: (v) => set({ loading: v }),
  toggleDark: () =>
    set((s) => {
      const dark = !s.dark;
      persistDark(dark);
      return { dark };
    }),
}));
