// EPG 编排管理 - 精确节目表
// 按天精确到时分秒 + 周/月循环 + 临时插播
import { createCrudStore } from './store.js';

const store = createCrudStore('epg.json', []);

export const epg = {
  list: () => store.list(),
  get: (roomId) => store.get(roomId),
  // 设置房间的 EPG 节目表
  // programs: [{ id, name, file, startTime: 'HH:MM:SS', endTime: 'HH:MM:SS', duration }]
  // loop: 'none' | 'daily' | 'weekly' | 'monthly'
  set: (roomId, { programs = [], loop = 'daily', remark = '' } = {}) => {
    const existing = store.get(roomId);
    const data = { id: roomId, programs, loop, remark, updatedAt: new Date().toISOString() };
    if (existing) store.update(roomId, data);
    else store.add({ id: roomId, ...data });
    return data;
  },
  remove: (roomId) => store.remove(roomId),

  // 获取当前应播放的节目（根据时间和循环模式）
  getCurrentProgram: (roomId, now = new Date()) => {
    const e = store.get(roomId);
    if (!e || !e.programs?.length) return null;
    const cur = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    for (const p of e.programs) {
      const start = parseTime(p.startTime);
      const end = parseTime(p.endTime);
      if (cur >= start && cur < end) return { ...p, remainSec: end - cur };
    }
    return null; // 当前时段无节目（用垫片）
  },
};

function parseTime(t) {
  if (!t) return 0;
  const [h, m, s] = t.split(':').map(Number);
  return (h || 0) * 3600 + (m || 0) * 60 + (s || 0);
}
