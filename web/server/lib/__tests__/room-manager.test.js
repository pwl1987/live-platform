// Story 3.1 (FR-9 / NFR-AVAIL-01)：垫片经 ffmpeg 服务派发 + 断源自动兜底/恢复自动切回
// 6-1 隔离：before 钩子设临时 CONFIG_PATH/HOST_CONFIG_PATH，注入 env 后动态 import，零真实 config 写入。
// 用 describe 串行执行：避免共享 store / 调用计数数组被并发用例干扰。
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let rooms, __setDeps, __resetDeps, fallbackToFiller, resumeFromFiller, restoreSwitchers;
let dispatchCalls, cancelCalls, createCalls, removeCalls, zlmCalls;
let tmp;

function injectFakes() {
  dispatchCalls = [];
  cancelCalls = [];
  createCalls = [];
  removeCalls = [];
  zlmCalls = [];
  const fakeDispatch = async (job) => { dispatchCalls.push(job); return { id: job.name }; };
  const fakeCancel = async (key) => { cancelCalls.push(key); return {}; };
  const fakeCreate = async (spec) => { createCalls.push(spec); return { id: spec.name }; };
  const fakeRemove = async (key) => { removeCalls.push(key); return {}; };
  const fakeZlm = {
    getMediaInfo: async () => { zlmCalls.push('getMediaInfo'); return { data: { online: true } }; },
    addStreamProxy: async () => { zlmCalls.push('addStreamProxy'); return { data: { key: 'k' } }; },
    delStreamProxy: async () => { zlmCalls.push('delStreamProxy'); return {}; },
    addFFmpegSource: async () => { zlmCalls.push('addFFmpegSource'); return { data: { key: 'k' } }; },
    delFFmpegSource: async () => { zlmCalls.push('delFFmpegSource'); return {}; },
    addStreamPusherProxy: async () => { zlmCalls.push('addStreamPusherProxy'); return { data: { key: 'k' } }; },
    delStreamPusherProxy: async () => { zlmCalls.push('delStreamPusherProxy'); return {}; },
    startRecord: async () => { zlmCalls.push('startRecord'); return {}; },
    stopRecord: async () => { zlmCalls.push('stopRecord'); return {}; },
  };
  __setDeps({ zlm: fakeZlm, dispatchJob: fakeDispatch, cancelJobDispatch: fakeCancel, createAndStart: fakeCreate, removeContainer: fakeRemove, probeStream: async () => { }, detectContent: async () => ({ reasons: [] }) });
}

function makeRoom(opts = {}) {
  const base = rooms.add({ name: 't', stream: `s_${Math.random().toString(36).slice(2)}` });
  // filler / source 经 setFeature 设置（defaultRoom 仅读 name/stream/remark）
  rooms.setFeature(base.id, 'filler', { type: 'image', file: '/tmp/x.png', text: 'TEST' });
  if (opts.source) rooms.setFeature(base.id, 'source', opts.source);
  return rooms.get(base.id);
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-rm-'));
  process.env.CONFIG_PATH = tmp;
  process.env.HOST_CONFIG_PATH = tmp;
  ({ rooms, __setDeps, __resetDeps, fallbackToFiller, resumeFromFiller, restoreSwitchers } =
    await import('../room-manager.js'));
  // 注入 transcode-manager 的硬件加速探测桩，避免测试触达 ffmpeg 服务 socket
  const tm = await import('../transcode-manager.js');
  tm.__setCapabilities(async () => ({ hwaccels: [] }));
  injectFakes();
});

beforeEach(() => { injectFakes(); });

afterEach(async () => {
  for (const r of rooms.list()) {
    if (r.status === 'live') { try { await rooms.stop(r.id); } catch { } }
  }
  __resetDeps();
  injectFakes();
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Story 3.1 垫片常驻自动兜底', () => {
  test('ready：垫片经 dispatchJob 派发（type=filler），不走 createAndStart（FR-9.1）', async () => {
    const room = makeRoom();
    const r = await rooms.ready(room.id);
    assert.equal(r.status, 'ready');
    assert.equal(createCalls.length, 0, '不应调用 docker createAndStart');
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].type, 'filler');
    assert.equal(dispatchCalls[0].name, `filler-${room.id}`);
    assert.equal(r.fillerContainer, `filler-${room.id}`);
    assert.equal(r.fillerActive, false);
  });

  test('start：停垫片切主源，fillerActive=false，不再调用 createAndStart', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    const r = await rooms.start(room.id);
    assert.equal(r.status, 'live');
    assert.equal(r.fillerActive, false);
    assert.ok(cancelCalls.includes(`filler-${room.id}`), '停垫片应 cancelJobDispatch');
    assert.ok(zlmCalls.includes('addStreamProxy'), 'pull 源应重 addStreamProxy');
    assert.equal(createCalls.length, 0);
  });

  test('fallbackToFiller：断源兜底，fillerActive=true 且再次派发 filler', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    dispatchCalls.length = 0;
    await fallbackToFiller(room.id);
    const r = rooms.get(room.id);
    assert.equal(r.fillerActive, true);
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].type, 'filler');
    assert.equal(r.fillerContainer, `filler-${room.id}`);
  });

  test('fallbackToFiller：兜底期间若转码 active 则暂停 tc 容器（FR-9.3 防反馈环）', async () => {
    const room = makeRoom();
    await rooms.ready(room.id);
    await rooms.start(room.id);
    rooms.update(room.id, { transcode: { active: true } });
    removeCalls.length = 0;
    await fallbackToFiller(room.id);
    assert.ok(removeCalls.includes(`tc-${room.id}`), '应暂停 tc-<id> 转码容器');
  });

  test('resumeFromFiller：主源恢复后停垫片、重启主源，fillerActive=false（FR-9.4）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    await fallbackToFiller(room.id);
    assert.equal(rooms.get(room.id).fillerActive, true);
    cancelCalls.length = 0;
    zlmCalls.length = 0;
    await resumeFromFiller(room.id);
    const r = rooms.get(room.id);
    assert.equal(r.fillerActive, false);
    assert.ok(cancelCalls.includes(`filler-${room.id}`), '恢复应停垫片');
    assert.ok(zlmCalls.includes('addStreamProxy'), '恢复应重启主源');
  });

  test('fallbackToFiller 幂等：已在兜底则不改变状态', async () => {
    const room = makeRoom();
    await rooms.ready(room.id);
    await rooms.start(room.id);
    await fallbackToFiller(room.id);
    dispatchCalls.length = 0;
    await fallbackToFiller(room.id);
    assert.equal(dispatchCalls.length, 0, '已在兜底不应重复派发');
    assert.equal(rooms.get(room.id).fillerActive, true);
  });

  test('resumeFromFiller：转码随主源一并恢复重启（FR-9.4）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    rooms.update(room.id, { transcode: { type: 'libx264', active: true } });
    removeCalls.length = 0;
    await fallbackToFiller(room.id);
    assert.ok(removeCalls.includes(`tc-${room.id}`), '兜底应暂停 tc-<id> 转码');
    createCalls.length = 0;
    await resumeFromFiller(room.id);
    assert.ok(createCalls.some((c) => c.name === `tc-${room.id}`), '恢复应重启转码 tc-<id>');
    assert.equal(rooms.get(room.id).fillerActive, false);
  });
});

describe('Story 3.2 切播内建状态机（FR-10 / AD-13）', () => {
  afterEach(async () => {
    // 清理切播监控 timer，避免 setInterval 泄漏
    for (const r of rooms.list()) {
      if (r.switcher) { try { await rooms.stopSwitcher(r.id); } catch { } }
    }
  });

  test('startSwitcher 派 switch-<stream> job 且命名统一 switch-<roomStream>（FR-10.3 / AD-7）', async () => {
    const room = makeRoom();
    dispatchCalls.length = 0;
    const res = await rooms.startSwitcher(room.id, { mainUrl: 'rtmp://m', backupUrl: 'rtmp://b', slateText: 'x', autoFailover: false });
    assert.equal(res.outStream, `${room.stream}_pgm`);
    assert.equal(dispatchCalls.length, 1, '应派发一个 switch job');
    assert.equal(dispatchCalls[0].type, 'switch');
    assert.equal(dispatchCalls[0].name, `switch-${room.stream}`);
    assert.equal(rooms.getSwitcherState(room.id).current, 0);
    assert.equal(rooms.getSwitcherState(room.id).autoFailover, false);
  });

  test('switchTo 重启 job 改 map（去 docker/zmq，无 exec）（FR-10.4 / R1）', async () => {
    const room = makeRoom();
    await rooms.startSwitcher(room.id, { mainUrl: 'rtmp://m', autoFailover: false });
    dispatchCalls.length = 0;
    cancelCalls.length = 0;
    await rooms.switchTo(room.id, 2); // 切到垫片
    assert.equal(cancelCalls.includes(`switch-${room.stream}`), true, '应 cancel 旧 switch job');
    assert.equal(dispatchCalls.length, 1, '应派发新 switch job（改 map）');
    assert.equal(dispatchCalls[0].name, `switch-${room.stream}`);
    assert.ok(dispatchCalls[0].cmd.some((t) => t.includes('map=2')), 'cmd 应含 map=2（新选路）');
    assert.equal(rooms.getSwitcherState(room.id).current, 2, '状态 current 应更新为 2');
  });

  test('stopSwitcher 清 room.switcher 状态且 cancel job（AD-13 单一归属）', async () => {
    const room = makeRoom();
    await rooms.startSwitcher(room.id, { mainUrl: 'rtmp://m', autoFailover: false });
    assert.ok(rooms.getSwitcherState(room.id));
    cancelCalls.length = 0;
    await rooms.stopSwitcher(room.id);
    assert.equal(rooms.getSwitcherState(room.id), null, '房间状态机是唯一归属，stop 后清空 room.switcher');
    assert.equal(cancelCalls.includes(`switch-${room.stream}`), true);
  });

  test('getSwitcherState 返回内建 room.switcher（AD-13 单一归属）', async () => {
    const room = makeRoom();
    const res = await rooms.startSwitcher(room.id, { mainUrl: 'rtmp://m', backupUrl: 'rtmp://b', autoFailover: false });
    const st = rooms.getSwitcherState(room.id);
    assert.ok(st);
    assert.equal(st.current, res.current);
    assert.equal(st.outStream, `${room.stream}_pgm`);
    assert.equal(st.mainUrl, 'rtmp://m');
  });

  test('restoreSwitchers：autoFailover 房间状态恢复并激活监控，无异常（FR-10.6）', async () => {
    const room = makeRoom();
    await rooms.startSwitcher(room.id, { mainUrl: 'rtmp://m', autoFailover: true });
    assert.ok(rooms.getSwitcherState(room.id).autoFailover);
    restoreSwitchers(); // 模拟重启恢复：重建 monitor，不重复 start
    assert.ok(rooms.getSwitcherState(room.id), '状态仍在，监控已激活');
  });

  test('startFailoverMonitor：主路探测失败自动切到备路（FR-10.5 / AD-14）', async () => {
    const room = makeRoom();
    const prev = process.env.SWITCH_FAILOVER_INTERVAL_MS;
    process.env.SWITCH_FAILOVER_INTERVAL_MS = '30';
    __setDeps({ probeStream: async () => { throw new Error('probe failed'); } });
    await rooms.startSwitcher(room.id, { mainUrl: 'rtmp://m', backupUrl: 'rtmp://b', autoFailover: true });
    await new Promise((r) => setTimeout(r, 80)); // 等待一次监控 tick 触发探测失败
    const st = rooms.getSwitcherState(room.id);
    assert.equal(st.current, 1, '主路探测失败应自动切到备路（有 backupUrl 则 target=1）');
    if (prev === undefined) delete process.env.SWITCH_FAILOVER_INTERVAL_MS; else process.env.SWITCH_FAILOVER_INTERVAL_MS = prev;
    await rooms.stopSwitcher(room.id);
  });
});

describe('Story 3.3 内容级探针与去抖（FR-11 / AD-14）', () => {
  afterEach(() => {
    delete process.env.FILLER_MONITOR_INTERVAL_MS;
    delete process.env.CONTENT_PROBE_DEBOUNCE_MS;
    delete process.env.CONTENT_PROBE_DURATION_MS;
  });

  async function waitFor(predicate, timeout = 1500) {
    const start = Date.now();
    for (;;) {
      if (predicate()) return true;
      if (Date.now() - start > timeout) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  test('内容黑场持续异常 → 去抖达阈值切垫片并记录原因（FR-11.2/11.3/11.4）', async () => {
    process.env.FILLER_MONITOR_INTERVAL_MS = '20';
    process.env.CONTENT_PROBE_DEBOUNCE_MS = '30';
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    __setDeps({ detectContent: async () => ({ blackout: true, silence: false, freeze: false, reasons: ['blackout(2.0s)'], durations: { black: 2.0, silence: 0, freeze: 0 } }) });
    const ok = await waitFor(() => rooms.get(room.id).fillerActive === true);
    assert.ok(ok, '内容持续黑场应触发兜底');
    const r = rooms.get(room.id);
    assert.ok(r.lastContentProbe, '应记录内容异常原因');
    assert.ok(r.lastContentProbe.causes.some((c) => c.startsWith('blackout')), '原因应含 blackout');
    assert.ok(dispatchCalls.some((c) => c.type === 'filler'), '应派发垫片 job');
  });

  test('短抖动（单次异常后恢复）不误切（FR-11.3 去抖）', async () => {
    process.env.FILLER_MONITOR_INTERVAL_MS = '20';
    process.env.CONTENT_PROBE_DEBOUNCE_MS = '200';
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    let n = 0;
    __setDeps({ detectContent: async () => {
      n += 1;
      if (n === 1) return { blackout: true, silence: false, freeze: false, reasons: ['blackout(1.0s)'], durations: { black: 1.0, silence: 0, freeze: 0 } };
      return { blackout: false, silence: false, freeze: false, reasons: [], durations: { black: 0, silence: 0, freeze: 0 } };
    } });
    const ok = await waitFor(() => rooms.get(room.id).fillerActive === true, 600);
    assert.equal(ok, false, '单次抖动不应触发兜底');
    assert.equal(rooms.get(room.id).fillerActive, false);
  });

  test('内容静音持续异常 → 切垫片且原因含 silence（FR-11.2/11.4）', async () => {
    process.env.FILLER_MONITOR_INTERVAL_MS = '20';
    process.env.CONTENT_PROBE_DEBOUNCE_MS = '30';
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    __setDeps({ detectContent: async () => ({ blackout: false, silence: true, freeze: false, reasons: ['silence(1.5s)'], durations: { black: 0, silence: 1.5, freeze: 0 } }) });
    const ok = await waitFor(() => rooms.get(room.id).fillerActive === true);
    assert.ok(ok);
    assert.ok(rooms.get(room.id).lastContentProbe.causes.some((c) => c.startsWith('silence')));
  });

  test('内容卡顿（冻结）持续异常 → 切垫片且原因含 freeze（FR-11.2/11.4）', async () => {
    process.env.FILLER_MONITOR_INTERVAL_MS = '20';
    process.env.CONTENT_PROBE_DEBOUNCE_MS = '30';
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    __setDeps({ detectContent: async () => ({ blackout: false, silence: false, freeze: true, reasons: ['freeze(3.0s)'], durations: { black: 0, silence: 0, freeze: 3.0 } }) });
    const ok = await waitFor(() => rooms.get(room.id).fillerActive === true);
    assert.ok(ok);
    assert.ok(rooms.get(room.id).lastContentProbe.causes.some((c) => c.startsWith('freeze')));
  });

  test('探测失败保守不误切（FR-11.5）', async () => {
    process.env.FILLER_MONITOR_INTERVAL_MS = '20';
    process.env.CONTENT_PROBE_DEBOUNCE_MS = '30';
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    __setDeps({ detectContent: async () => { throw new Error('probe boom'); } });
    const ok = await waitFor(() => rooms.get(room.id).fillerActive === true, 400);
    assert.equal(ok, false, '探测失败不应切垫片');
    assert.equal(rooms.get(room.id).fillerActive, false);
  });

  test('fallbackToFiller 记录内容原因，resumeFromFiller 清理（FR-11.4）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    dispatchCalls.length = 0;
    await fallbackToFiller(room.id, { reason: 'content', causes: ['blackout(2.0s)', 'silence(1.0s)'], durations: { black: 2.0, silence: 1.0, freeze: 0 } });
    const r = rooms.get(room.id);
    assert.equal(r.fillerActive, true);
    assert.ok(r.lastContentProbe && r.lastContentProbe.causes.length === 2, '应记录两类原因');
    await resumeFromFiller(room.id);
    assert.equal(rooms.get(room.id).lastContentProbe, null, '恢复应清理内容异常记录');
    assert.equal(rooms.get(room.id).fillerActive, false);
  });
});
