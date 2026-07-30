// 统一调度器 - 定时启动/结束 + 录制模式定时
import cron from 'node-cron';
import { rooms } from './room-manager.js';
import { logger } from './logger.js';

const jobs = new Map(); // key -> cron job

function key(roomId, type) { return `${roomId}:${type}`; }

// 房间定时调度（启动/结束）
export function scheduleRoom(room) {
  const k = key(room.id, 'room');
  // 清除旧的
  unscheduleRoom(room.id);
  if (!room.schedule) return;
  const tasks = {};
  if (room.schedule.startCron && cron.validate(room.schedule.startCron)) {
    tasks.start = cron.schedule(room.schedule.startCron, async () => {
      logger.info(`[schedule] 定时启动 ${room.name}`);
      try { await rooms.start(room.id); } catch (e) { logger.error(e.message); }
    });
  }
  if (room.schedule.stopCron && cron.validate(room.schedule.stopCron)) {
    tasks.stop = cron.schedule(room.schedule.stopCron, async () => {
      logger.info(`[schedule] 定时结束 ${room.name}`);
      try { await rooms.stop(room.id); } catch (e) { logger.error(e.message); }
    });
  }
  jobs.set(k, tasks);
}

export function unscheduleRoom(roomId) {
  const k = key(roomId, 'room');
  const tasks = jobs.get(k);
  if (tasks) { tasks.start?.stop(); tasks.stop?.stop(); jobs.delete(k); }
}

// 录制定时调度
export function scheduleRecord(roomId, recordCfg, onStart, onStop) {
  const k = key(roomId, 'record');
  const old = jobs.get(k);
  if (old) { old.start?.stop(); old.stop?.stop(); }
  if (!recordCfg || recordCfg.mode === 'manual' || recordCfg.mode === 'live') return;

  const tasks = {};
  if (recordCfg.mode === 'single' || recordCfg.mode === 'daily' || recordCfg.mode === 'weekly') {
    if (recordCfg.startCron && cron.validate(recordCfg.startCron)) {
      tasks.start = cron.schedule(recordCfg.startCron, () => { logger.info(`[schedule] 定时录制开始 ${roomId}`); onStart(); });
    }
    if (recordCfg.stopCron && cron.validate(recordCfg.stopCron)) {
      tasks.stop = cron.schedule(recordCfg.stopCron, () => { logger.info(`[schedule] 定时录制停止 ${roomId}`); onStop(); });
    }
  }
  jobs.set(k, tasks);
}

export function unscheduleAll(roomId) {
  unscheduleRoom(roomId);
  const rk = key(roomId, 'record');
  const r = jobs.get(rk);
  if (r) { r.start?.stop(); r.stop?.stop(); jobs.delete(rk); }
}
