import { create } from 'zustand';
import type { Room } from '../types';

interface RoomState {
  rooms: Room[];
  current: Room | null; // 当前房间（RoomDetail 页面级状态，避免 prop 透传）
  polling: boolean;
  // 正在被用户编辑的字段（顶层 key）；轮询合并时跳过，修复 F-06 轮询覆盖输入
  editingField: Set<string>;
  setRooms: (rooms: Room[]) => void;
  setCurrent: (current: Room | null) => void;
  setPolling: (polling: boolean) => void;
  addEditingField: (key: string) => void;
  removeEditingField: (key: string) => void;
  // 轮询增量合并：以 patch 覆盖 current，跳过 editingField（及 skip）中的顶层 key
  applyRoomPatch: (patch: Partial<Room>, skip?: string[]) => void;
}

export const useRoomStore = create<RoomState>((set) => ({
  rooms: [],
  current: null,
  polling: false,
  editingField: new Set<string>(),
  setRooms: (rooms) => set({ rooms }),
  setCurrent: (current) => set({ current }),
  setPolling: (polling) => set({ polling }),
  addEditingField: (key) =>
    set((s) => {
      const next = new Set(s.editingField);
      next.add(key);
      return { editingField: next };
    }),
  removeEditingField: (key) =>
    set((s) => {
      const next = new Set(s.editingField);
      next.delete(key);
      return { editingField: next };
    }),
  applyRoomPatch: (patch, skip = []) =>
    set((s) => {
      const cur = (s.current || {}) as Room;
      const next: Room = { ...cur };
      const skipSet = new Set<string>([...skip, ...s.editingField]);
      for (const k of Object.keys(patch || {})) {
        if (skipSet.has(k)) continue;
        next[k] = (patch as Partial<Room>)[k as keyof Room];
      }
      return { current: next };
    }),
}));
