import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchJob, queryJobStatus, cancelJobDispatch, listActiveJobs, adoptJob, __setDeps, __resetDeps } from '../job-dispatch.js';

test('dispatchJob 恒走 ffmpeg-client.submitJob 并注入 LP_JOB_TYPE', async () => {
  let captured;
  __setDeps({
    submitJob: async (opts) => {
      captured = opts;
      return { id: opts.id, status: 'done', events: [], stdout: '', stderr: '' };
    },
  });
  try {
    const res = await dispatchJob({ type: 'fake-live', name: 'playlist-x', cmd: ['-i', 'a'], env: ['LP_CHANNEL_ID=x'] });
    assert.equal(res.id, 'playlist-x');
    assert.equal(captured.id, 'playlist-x');
    assert.equal(captured.env.LP_JOB_TYPE, 'fake-live');
    assert.equal(captured.env.LP_CHANNEL_ID, 'x');
    assert.equal(captured.type, 'fake-live');
    // 注册表应记录该 job（替代 docker listManagedContainers，供 settings/health 使用）
    const jobs = listActiveJobs();
    assert.ok(jobs.some((j) => j.id === 'playlist-x' && j.type === 'fake-live'));
  } finally {
    __resetDeps();
  }
});

test('dispatchJob 默认 cpu/mem 配额（FR-8.3）', async () => {
  delete process.env.FFMPEG_CPU_LIMIT;
  delete process.env.FFMPEG_MEM_LIMIT;
  let captured;
  __setDeps({ submitJob: async (opts) => { captured = opts; return { id: opts.id }; } });
  try {
    await dispatchJob({ type: 'fake-live', name: 'q1', cmd: ['-i', 'a'] });
    assert.equal(captured.cpuLimit, 1);
    assert.equal(captured.memLimit, '512m');
  } finally {
    __resetDeps();
  }
});

test('dispatchJob 显式 quota 覆盖默认并透传（FR-8.3）', async () => {
  let captured;
  __setDeps({ submitJob: async (opts) => { captured = opts; return { id: opts.id }; } });
  try {
    await dispatchJob({ type: 'transcode', name: 'q2', cmd: ['-i', 'a'], cpuLimit: 3, memLimit: '2g' });
    assert.equal(captured.cpuLimit, 3);
    assert.equal(captured.memLimit, '2g');
  } finally {
    __resetDeps();
  }
});

test('queryJobStatus 走 client.queryJob 并返回状态字符串', async () => {
  let q;
  __setDeps({ queryJob: async (o) => { q = o; return { status: 'running' }; } });
  try {
    const st = await queryJobStatus('playlist-x');
    assert.equal(q.id, 'playlist-x');
    assert.equal(st, 'running');
  } finally {
    __resetDeps();
  }
});

test('cancelJobDispatch 走 client.cancelJob 并从注册表移除', async () => {
  let c;
  __setDeps({ cancelJob: async (o) => { c = o; return { status: 'cancelled' }; }, submitJob: async (opts) => ({ id: opts.id, status: 'running' }) });
  try {
    await dispatchJob({ type: 'insert', name: 'c1', cmd: ['-i', 'a'] });
    assert.ok(listActiveJobs().some((j) => j.id === 'c1'), '派发后应登记');
    await cancelJobDispatch('c1');
    assert.equal(c.id, 'c1');
    assert.ok(!listActiveJobs().some((j) => j.id === 'c1'), '取消后应从注册表移除');
  } finally {
    __resetDeps();
  }
});

test('listActiveJobs 派发/取消后正确反映活跃 job', async () => {
  __setDeps({
    submitJob: async (opts) => ({ id: opts.id, status: 'running' }),
    cancelJob: async (opts) => ({ id: opts.id, status: 'cancelled' }),
  });
  try {
    await dispatchJob({ type: 'delay', name: 'd1', cmd: ['-i', 'a'] });
    await dispatchJob({ type: 'switch', name: 's1', cmd: ['-i', 'a'] });
    const jobs = listActiveJobs();
    assert.equal(jobs.length, 2);
    assert.ok(jobs.every((j) => j.status === 'running'));
    await cancelJobDispatch('d1');
    assert.equal(listActiveJobs().length, 1);
  } finally {
    __resetDeps();
  }
});

test('adoptJob 注册在跑 job 到注册表，cancelJobDispatch 可正常清理（Story 4.1 / 衔接 4.3）', async () => {
  __resetDeps();
  try {
    adoptJob('tc-adopt-x', 'transcode');
    assert.ok(listActiveJobs().some((j) => j.id === 'tc-adopt-x' && j.type === 'transcode' && j.status === 'running'), 'adopt 后注册表应有该 job');
    __setDeps({ cancelJob: async (o) => ({ id: o.id, status: 'cancelled' }) });
    const res = await cancelJobDispatch('tc-adopt-x');
    assert.equal(res.status, 'cancelled');
    assert.ok(!listActiveJobs().some((j) => j.id === 'tc-adopt-x'), 'adopt 的 job 应可被 cancelJobDispatch 清理');
  } finally {
    __resetDeps();
  }
});
