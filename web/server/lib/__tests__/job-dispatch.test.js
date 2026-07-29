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
    // 默认 2g：libx264 等重编码初始化需 >512m 地址空间，过低会致编码器打不开（PGM 无信号根因）
    assert.equal(captured.memLimit, '2g');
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

test('dispatchJob 失败抛 typed 错误（DISPATCH_FAILED）且不残留 activeJobs（R3 僵尸态防御）', async () => {
  __resetDeps();
  let called = false;
  __setDeps({ submitJob: async () => { called = true; throw new Error('ffmpeg 服务不可用'); } });
  try {
    await assert.rejects(
      dispatchJob({ type: 'transcode', name: 'tc-x', cmd: ['-i', 'a'] }),
      (e) => e.code === 'DISPATCH_FAILED' && e.jobId === 'tc-x' && e.jobType === 'transcode',
    );
    assert.ok(called, '应调用 submitJob');
    assert.ok(!listActiveJobs().some((j) => j.id === 'tc-x'), '派发失败不应残留 activeJobs（僵尸态防御）');
  } finally {
    __resetDeps();
  }
});

test('queryJobStatus 超时兜底返回 unknown（R3：queryJob 缺超时保护）', async () => {
  __resetDeps();
  // queryJob 永不 resolve 模拟 ffmpeg 无响应的挂起场景
  __setDeps({ queryJob: () => new Promise(() => { }) });
  try {
    process.env.FFMPEG_QUERY_TIMEOUT_MS = '120';
    const st = await queryJobStatus('hang-x');
    assert.equal(st, 'unknown', '超时后应返回 unknown 而非永久挂起');
    assert.ok(!listActiveJobs().some((j) => j.id === 'hang-x'), '超时清理可能残留的注册项');
  } finally {
    delete process.env.FFMPEG_QUERY_TIMEOUT_MS;
    __resetDeps();
  }
});
