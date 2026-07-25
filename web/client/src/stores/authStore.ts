import { create } from 'zustand';

export interface AuthUser {
  username?: string;
  role?: string;
}

interface AuthState {
  user: AuthUser | null;
  token: string | null;
  forceChangePwd: boolean;
  setUser: (user: AuthUser | null) => void;
  setForceChangePwd: (v: boolean) => void;
  setToken: (token: string | null) => void;
  logout: () => void;
}

// 登录态 / 强制改密标记 / 用户信息（AD-17-P3：API 层只发请求，状态归 store）
export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  token: null,
  forceChangePwd: false,
  setUser: (user) => set({ user }),
  setForceChangePwd: (forceChangePwd) => set({ forceChangePwd }),
  setToken: (token) => set({ token }),
  logout: () => set({ user: null, token: null, forceChangePwd: false }),
}));
