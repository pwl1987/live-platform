// 录制管理 + 定时收录
// 动态录制用 ZLM startRecord/stopRecord API（按流控制）
// 定时收录用 node-cron 定时触发 startRecord/stopRecord
import { createCrudStore } from './store.js';
import * as zlm from './zlm-client.js';
import cron from 'node-cron';
import { assertCron } from './cron-utils.js';
import { logger } from './logger.js';

const store = createCrudStore('record-schedules.json', []);
const activeJobs = new Map(); // id -> {record: cronjob, stop: cronjob}

// 手动开始录制某路流
export async function startRecordStream(app, stream) {
  const res = await zlm.startRecord({ app, stream });
  return res;
}
// 手动停止
export async function stopRecordStream(app, stream) {
  const res = await zlm.stopRecord({ app, stream });
  return res;
}
// 查询是否在录制
export async function isRecordingStream(app, stream) {
  const res = await zlm.isRecording({ app, stream });
  return res.data?.status === 1;
}

export const records = {
  list: () => store.list(),
  get: (id) => store.get(id),
  // 创建定时录制计划
  // startCron: cron 表达式（开始录制时间，如 "0 9 * * *" 每天9点）
  // stopCron: cron 表达式（停止录制时间，如 "0 10 * * *" 每天10点）
  add: ({ name, app = 'live', stream, startCron, stopCron, remark = '' } = {}) => {
    if (!stream) throw new Error('必须指定流名');
    // 6-3：cron 表达式校验（统一到 cron-utils，错误消息更清晰）
    if (startCron) assertCron(startCron, '开始时间(startCron)');
    if (stopCron) assertCron(stopCron, '停止时间(stopCron)');
    return store.add({ name: name || stream, app, stream, startCron, stopCron, remark, active: false });
  },
  update: (id, patch) => {
    // 6-3：cron 表达式校验（统一到 cron-utils）
    if (patch.startCron) assertCron(patch.startCron, '开始时间(startCron)');
    if (patch.stopCron) assertCron(patch.stopCron, '停止时间(stopCron)');
    return store.update(id, patch);
  },
  remove: (id) => {
    stopSchedule(id);
    return store.remove(id);
  },
  // 启用定时计划（注册 cron 任务）
  enable: (id) => {
    const s = store.get(id);
    if (!s) throw new Error('计划不存在');
    if (s.active) return s;
    const jobs = {};
    if (s.startCron) {
      jobs.record = cron.schedule(s.startCron, async () => {
        logger.info(`[record] 定时开始录制 ${s.app}/${s.stream}`);
        try { await zlm.startRecord({ app: s.app, stream: s.stream }); } catch (e) { logger.error(e.message); }
      });
    }
    if (s.stopCron) {
      jobs.stop = cron.schedule(s.stopCron, async () => {
        logger.info(`[record] 定时停止录制 ${s.app}/${s.stream}`);
        try { await zlm.stopRecord({ app: s.app, stream: s.stream }); } catch (e) { logger.error(e.message); }
      });
    }
    activeJobs.set(id, jobs);
    return store.update(id, { active: true });
  },
  // 禁用
  disable: (id) => {
    stopSchedule(id);
    return store.update(id, { active: false });
  },
};

function stopSchedule(id) {
  const jobs = activeJobs.get(id);
  if (jobs) {
    jobs.record?.stop();
    jobs.stop?.stop();
    activeJobs.delete(id);
  }
}
