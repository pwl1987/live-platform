import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchJob, queryJobStatus, cancelJobDispatch, __setDeps, __resetDeps } from '../job-dispatch.js';

test('dispatchJob 开关开 → 走 ffmpeg-client.submitJob 并注入 LP_JOB_TYPE', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'true';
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
  } finally {
    __resetDeps();
  }
});

test('dispatchJob 开关关 → 走 docker-orchestrator.createAndStart 回退并追加 LP_JOB_TYPE', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'false';
  let captured;
  __setDeps({
    createAndStart: async (opts) => {
      captured = opts;
      return { id: 'cid', name: 'lp-playlist-x' };
    },
  });
  try {
    const res = await dispatchJob({ type: 'fake-live', name: 'playlist-x', cmd: ['-i', 'a'], env: ['LP_CHANNEL_ID=x'] });
    assert.equal(res.id, 'playlist-x');
    assert.equal(res.containerId, 'cid');
    assert.ok(captured.env.includes('LP_JOB_TYPE=fake-live'));
    assert.ok(captured.env.includes('LP_CHANNEL_ID=x'));
  } finally {
    __resetDeps();
  }
});

test('dispatchJob 回退路径显式拥有标准挂载且不丢默认（R5 健壮性）', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'false';
  let captured;
  __setDeps({
    createAndStart: async (opts) => { captured = opts; return { id: 'cid', name: 'lp-x' }; },
  });
  try {
    // mounts 缺省 → 标准挂载必须由本层补齐
    await dispatchJob({ type: 'delay', name: 'delay-x', cmd: ['-i', 'a'] });
    assert.equal(captured.skipDefaultMounts, true);
    const targets = captured.mounts.map((m) => m.target).sort();
    assert.deepEqual(targets, ['/config', '/media', '/record']);
    // 默认挂载只读属性正确
    const media = captured.mounts.find((m) => m.target === '/media');
    assert.equal(media.readOnly, true);
    const record = captured.mounts.find((m) => m.target === '/record');
    assert.notEqual(record.readOnly, true);

    // 调用方自定义挂载按 target 覆盖默认（不丢标准挂载）
    let cap2;
    __setDeps({
      createAndStart: async (opts) => { cap2 = opts; return { id: 'cid', name: 'lp-y' }; },
    });
    await dispatchJob({
      type: 'switch',
      name: 'switch-x',
      cmd: ['-i', 'a'],
      mounts: [{ source: '/custom', target: '/media', readOnly: false }],
    });
    const targets2 = cap2.mounts.map((m) => m.target).sort();
    assert.deepEqual(targets2, ['/config', '/media', '/record']);
    const media2 = cap2.mounts.find((m) => m.target === '/media');
    assert.equal(media2.source, '/custom');
    assert.equal(media2.readOnly, false);
  } finally {
    __resetDeps();
  }
});

test('dispatchJob 默认（未设开关）走 ffmpeg 服务', async () => {
  delete process.env.FFMPEG_JOB_SUBMIT;
  let used = false;
  __setDeps({ submitJob: async (opts) => { used = true; return { id: opts.id, status: 'done' }; } });
  try {
    await dispatchJob({ type: 'insert', name: 'insert-x', cmd: ['-i', 'a'] });
    assert.equal(used, true);
  } finally {
    __resetDeps();
  }
});

test('queryJobStatus 按开关选路（开→client.queryJob / 关→inspectContainer）', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'true';
  let q;
  __setDeps({ queryJob: async (o) => { q = o; return { status: 'running' }; } });
  try {
    const st = await queryJobStatus('playlist-x');
    assert.equal(q.id, 'playlist-x');
    assert.equal(st.status, 'running');
  } finally {
    __resetDeps();
  }

  process.env.FFMPEG_JOB_SUBMIT = 'false';
  let ins;
  __setDeps({ inspectContainer: async (n) => { ins = n; return { status: 'running' }; } });
  try {
    await queryJobStatus('playlist-x');
    assert.equal(ins, 'playlist-x');
  } finally {
    __resetDeps();
  }
});

test('cancelJobDispatch 按开关选路（开→client.cancelJob / 关→removeContainer）', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'true';
  let c;
  __setDeps({ cancelJob: async (o) => { c = o; return { status: 'cancelled' }; } });
  try {
    await cancelJobDispatch('playlist-x');
    assert.equal(c.id, 'playlist-x');
  } finally {
    __resetDeps();
  }

  process.env.FFMPEG_JOB_SUBMIT = 'false';
  let rm;
  __setDeps({ removeContainer: async (n) => { rm = n; return true; } });
  try {
    await cancelJobDispatch('playlist-x');
    assert.equal(rm, 'playlist-x');
  } finally {
    __resetDeps();
  }
});

test('dispatchJob（submit 路径）默认透传 cpu/mem 配额', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'true';
  delete process.env.FFMPEG_CPU_LIMIT;
  delete process.env.FFMPEG_MEM_LIMIT;
  let captured;
  __setDeps({ submitJob: async (opts) => { captured = opts; return { id: opts.id }; } });
  try {
    await dispatchJob({ type: 'fake-live', name: 'q1', cmd: ['-i', 'a'] });
    assert.equal(captured.cpuLimit, 1); // 默认 1 核
    assert.equal(captured.memLimit, '512m'); // 默认 512m
  } finally {
    __resetDeps();
  }
});

test('dispatchJob 显式 quota 覆盖默认并透传（FR-8.3）', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'true';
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

test('dispatchJob（回退路径）透传 quota 至 createAndStart', async () => {
  process.env.FFMPEG_JOB_SUBMIT = 'false';
  delete process.env.FFMPEG_CPU_LIMIT;
  delete process.env.FFMPEG_MEM_LIMIT;
  let captured;
  __setDeps({ createAndStart: async (opts) => { captured = opts; return { id: 'cid', name: 'lp-x' }; } });
  try {
    await dispatchJob({ type: 'delay', name: 'q3', cmd: ['-i', 'a'] });
    assert.equal(captured.cpuLimit, 1);
    assert.equal(captured.memLimit, '512m');
  } finally {
    __resetDeps();
  }
});
