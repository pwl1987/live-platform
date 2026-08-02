// Story 3.1 (FR-9 / NFR-AVAIL-01)：垫片经 ffmpeg 服务派发 + 断源自动兜底/恢复自动切回
// 6-1 隔离：before 钩子设临时 CONFIG_PATH/HOST_CONFIG_PATH，注入 env 后动态 import，零真实 config 写入。
// 用 describe 串行执行：避免共享 store / 调用计数数组被并发用例干扰。
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

let rooms, __setDeps, __resetDeps, fallbackToFiller, resumeFromFiller, restoreSwitchers, restoreRooms;
let reconcile, getReconcileReport, startReconcileLoop, stopReconcileLoop;
let startSource, probeAndDecide, failoverToBackup, _revertToMain, getSourceUrls, isFailoverEnabled, setPgmMap;
let dispatchCalls, cancelCalls, createCalls, zlmCalls, sendCmdCalls;
let adoptCalls, runningJobs, queryJobImpl, ffmpegUp, throwFor, mediaOnline;
let mediaList = [];
let mediaRecording = false;
let fakeProbeResult = undefined;
let fakeProbe = async () => fakeProbeResult;
let zlmProxyArgs = [];
let nativeMultiSource = false;
let tmp;

// 直接复用 job-dispatch 的 registry 接缝：种子孤儿 job（adoptJob）与清理（__resetDeps），
// 避免 room-manager 注入的 fakeDispatch 绕过 job-dispatch activeJobs 导致 reconcileFfmpeg 看不到孤儿。
import { adoptJob as jdAdoptJob, __resetDeps as jdResetDeps } from '../job-dispatch.js';

function injectFakes() {
  dispatchCalls = [];
  cancelCalls = [];
  createCalls = [];
  zlmCalls = [];
  sendCmdCalls = [];
  zlmProxyArgs = [];
  adoptCalls = [];
  runningJobs = new Set();
  throwFor = new Set();
  queryJobImpl = async () => 'running';
  ffmpegUp = true;
  mediaOnline = true;
  mediaRecording = false;
  const fakeDispatch = async (job) => {
    if (throwFor.has(job.name)) throw new Error('simulated dispatch failure');
    if (job.type !== 'pgm') dispatchCalls.push(job); // PGM 合成层是基础设施，不计入业务派发断言
    runningJobs.add(job.name);
    return { id: job.name };
  };
  const fakeCancel = async (key) => { cancelCalls.push(key); return {}; };
  const fakeZlm = {
    getMediaInfo: async () => { zlmCalls.push('getMediaInfo'); return { data: { online: mediaOnline } }; },
    isMediaOnline: async (p) => { zlmCalls.push('isMediaOnline'); const s = (p && p.stream) || ''; if (s.endsWith('_src') || s.endsWith('_filler')) return { code: 0, online: mediaOnline }; if (s.includes('_pgm_swap') || s.includes('_pgm')) return { code: 0, online: true }; return { code: 0, online: false }; },
    getMediaList: async () => ({ data: mediaList }),
    addStreamProxy: async (p) => { zlmCalls.push('addStreamProxy'); zlmProxyArgs.push(p); return { data: { key: 'k' } }; },
    isNativeMultiSourceSupported: () => nativeMultiSource,
    delStreamProxy: async () => { zlmCalls.push('delStreamProxy'); return {}; },
    addFFmpegSource: async () => { zlmCalls.push('addFFmpegSource'); return { data: { key: 'k' } }; },
    delFFmpegSource: async () => { zlmCalls.push('delFFmpegSource'); return {}; },
    addStreamPusherProxy: async () => { zlmCalls.push('addStreamPusherProxy'); return { data: { key: 'k' } }; },
    delStreamPusherProxy: async () => { zlmCalls.push('delStreamPusherProxy'); return {}; },
    startRecord: async () => { zlmCalls.push('startRecord'); return {}; },
    stopRecord: async () => { zlmCalls.push('stopRecord'); return {}; },
    isRecording: async () => { zlmCalls.push('isRecording'); return { data: { recording: mediaRecording } }; },
    closeStreams: async () => { zlmCalls.push('closeStreams'); return {}; },
  };
  const fakeAdopt = (id, type) => { adoptCalls.push([id, type]); return { id, type, status: 'running' }; };
  const fakeQuery = async (name) => queryJobImpl(name);
  const fakeSvc = async () => ({ ok: ffmpegUp });
  const fakeSendCommand = async (p) => { sendCmdCalls.push(p); return { id: p.id, status: 'ok' }; };
  __setDeps({
    zlm: fakeZlm,
    dispatchJob: fakeDispatch,
    cancelJobDispatch: fakeCancel,
    probeStream: fakeProbe,
    detectContent: async () => ({ reasons: [] }),
    adoptJob: fakeAdopt,
    queryJobStatus: fakeQuery,
    checkFfmpegService: fakeSvc,
    sendCommand: fakeSendCommand,
  });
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
  ({ rooms, __setDeps, __resetDeps, fallbackToFiller, resumeFromFiller, restoreSwitchers, restoreRooms,
    reconcile, getReconcileReport, startReconcileLoop, stopReconcileLoop,
    startSource, probeAndDecide, failoverToBackup, revertToMain: _revertToMain, getSourceUrls, isFailoverEnabled,
    setPgmMap } =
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

  test('start：保留垫片（PGM 地图1 输入）、启用 PGM 合成层；主源在线则 PGM 出推流', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    const r = await rooms.start(room.id);
    assert.equal(r.status, 'live');
    assert.equal(r.fillerActive, false);
    assert.ok(!cancelCalls.includes(`filler-${room.id}`), 'start 不停止 filler（垫片和推流共存，PGM 需它）');
    assert.ok(zlmCalls.includes('addStreamProxy'), 'pull 源应重 addStreamProxy(_src)');
    assert.equal(r.pgmActive, true, 'start 应启用 PGM 合成层');
    assert.equal(r.pgmMap, 0, '主源在线 PGM 出推流');
    assert.equal(createCalls.length, 0);
  });

  test('fallbackToFiller：断源兜底切 PGM 到垫片(map=1)，filler 常驻不重派（FR-9.2 垫片和推流共存）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    dispatchCalls.length = 0;
    await fallbackToFiller(room.id);
    const r = rooms.get(room.id);
    assert.equal(r.fillerActive, true);
    assert.equal(r.pgmMap, 1, 'PGM 应切到垫片');
    assert.equal(dispatchCalls.length, 0, 'filler 常驻不重派');
    assert.equal(r.fillerContainer, `filler-${room.id}`);
  });

  test('fallbackToFiller：兜底期间若转码 active 则暂停 tc 容器（FR-9.3 防反馈环）', async () => {
    const room = makeRoom();
    await rooms.ready(room.id);
    await rooms.start(room.id);
    rooms.update(room.id, { transcode: { active: true } });
    cancelCalls.length = 0;
    await fallbackToFiller(room.id);
    assert.ok(cancelCalls.includes(`tc-${room.id}`), '应暂停 tc-<id> 转码（cancelJobDispatch）');
  });

  test('resumeFromFiller：主源恢复后 PGM 切回主源(map=0)，filler 常驻不停止（FR-9.4 垫片和推流共存）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    await fallbackToFiller(room.id);
    assert.equal(rooms.get(room.id).pgmMap, 1);
    cancelCalls.length = 0;
    zlmCalls.length = 0;
    sendCmdCalls.length = 0;
    await resumeFromFiller(room.id);
    const r = rooms.get(room.id);
    assert.equal(r.fillerActive, false);
    assert.equal(r.pgmMap, 0, 'PGM 应切回主源');
    assert.ok(!cancelCalls.includes(`filler-${room.id}`), '恢复不应停 filler（垫片和推流共存）');
    assert.equal(sendCmdCalls.length, 1, 'PGM 切回主源应经零重启 sendCommand');
    assert.ok(sendCmdCalls[0].command.includes('@vsel -1 map 0'), '视频应切到主源(map 0)');
    assert.ok(sendCmdCalls[0].command.includes('@asel -1 map 0'), '音频应切到主源(map 0)');
    assert.ok(!zlmCalls.includes('addStreamProxy'), '零重启切流不应调 addStreamProxy');
    assert.ok(!zlmCalls.includes('closeStreams'), '零重启切流不应调 closeStreams（不重启进程，不断流）');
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
    cancelCalls.length = 0;
    await fallbackToFiller(room.id);
    assert.ok(cancelCalls.includes(`tc-${room.id}`), '兜底应暂停 tc-<id> 转码（cancelJobDispatch）');
    dispatchCalls.length = 0;
    await resumeFromFiller(room.id);
    assert.ok(dispatchCalls.some((c) => c.name === `tc-${room.id}` && c.type === 'transcode'), '恢复应重启转码 tc-<id>');
    assert.equal(rooms.get(room.id).pgmMap, 0, 'PGM 应切回主源');
    assert.equal(rooms.get(room.id).fillerActive, false);
  });

  test('setPgmMap：零重启切流经 sendCommand，且切到已有 map 时幂等跳过', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    const id = room.id;
    sendCmdCalls.length = 0;
    zlmCalls.length = 0;
    await setPgmMap(id, 1); // 切到垫片
    assert.equal(rooms.get(id).pgmMap, 1, 'PGM 应切到垫片');
    assert.equal(sendCmdCalls.length, 1, '应发一次 sendCommand');
    assert.ok(sendCmdCalls[0].command.includes('@vsel -1 map 1'), '视频应切到垫片(map 1)');
    assert.ok(sendCmdCalls[0].command.includes('@asel -1 map 1'), '音频应切到垫片(map 1)');
    assert.ok(!zlmCalls.includes('addStreamProxy') && !zlmCalls.includes('closeStreams'), '零重启切流不应走代理桥重启');
    // 已在 map=1，再次切到 1 应幂等跳过（不发命令、不重启）
    const before = sendCmdCalls.length;
    await setPgmMap(id, 1);
    assert.equal(sendCmdCalls.length, before, '已在目标 map 应跳过、不发命令');
  });

  test('setPgmMap：sendCommand 失败时仅记录、不回退重启（避免黑屏断流）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    const id = room.id;
    __setDeps({ sendCommand: async () => { throw new Error('cmd boom'); } });
    sendCmdCalls.length = 0;
    zlmCalls.length = 0;
    await setPgmMap(id, 1);
    assert.equal(rooms.get(id).pgmMap, 0, '切流失败 pgmMap 不应变更');
    assert.ok(!zlmCalls.includes('addStreamProxy') && !zlmCalls.includes('closeStreams'), '失败不回退重启');
    injectFakes(); // 复位 sendCommand 桩，避免影响后续用例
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
    dispatchCalls.length = 0;
    __setDeps({ detectContent: async () => ({ blackout: true, silence: false, freeze: false, reasons: ['blackout(2.0s)'], durations: { black: 2.0, silence: 0, freeze: 0 } }) });
    const ok = await waitFor(() => rooms.get(room.id).fillerActive === true);
    assert.ok(ok, '内容持续黑场应触发兜底');
    const r = rooms.get(room.id);
    assert.ok(r.lastContentProbe, '应记录内容异常原因');
    assert.ok(r.lastContentProbe.causes.some((c) => c.startsWith('blackout')), '原因应含 blackout');
    assert.equal(rooms.get(room.id).pgmMap, 1, 'PGM 应切到垫片');
    assert.ok(!dispatchCalls.some((c) => c.type === 'filler'), 'filler 常驻不重派');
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

describe('Story 4.1 web 自愈：重启恢复状态机并 adopt-aware 续播（FR-12 / AD-13 / NFR-AVAIL-01）', () => {
  // 隔离：清理 store 中遗留房间（同文件其他 describe 的 ready/live 房间会累积），仅保留本用例房间
  beforeEach(async () => {
    for (const r of rooms.list()) { try { await rooms.remove(r.id); } catch { } }
  });

  // 创建 live + 转码房间（转码 job 已在 ffmpeg 服务运行，模拟重启前状态）
  async function makeLiveTranscodeRoom(opts = {}) {
    const room = makeRoom(opts);
    await rooms.ready(room.id);
    rooms.update(room.id, { transcode: { type: 'libx264', active: true } });
    await rooms.start(room.id);
    return rooms.get(room.id);
  }

  test('restoreRooms：ffmpeg 在跑的转码 job 被 adopt 而非重复派发（FR-12.2/12.3 / 衔接 4.3）', async () => {
    const room = await makeLiveTranscodeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    dispatchCalls.length = 0;
    adoptCalls.length = 0;
    queryJobImpl = async () => 'running';
    await restoreRooms();
    assert.equal(dispatchCalls.length, 0, '在跑 job 不应重新派发');
    assert.deepEqual(
      adoptCalls.sort(),
      [[`pgm-${room.id}`, 'pgm'], [`tc-${room.id}`, 'transcode']].sort(),
      '应 adopt 在跑转码与 PGM job'
    );
  });

  test('restoreRooms：ffmpeg 不在的转码 job 重新派发续播（FR-12.3）', async () => {
    const room = await makeLiveTranscodeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    dispatchCalls.length = 0;
    adoptCalls.length = 0;
    queryJobImpl = async () => 'done';
    await restoreRooms();
    assert.equal(dispatchCalls.length, 1, '不在的 job 应重新派发续播');
    assert.equal(dispatchCalls[0].name, `tc-${room.id}`);
    assert.equal(dispatchCalls[0].type, 'transcode');
    assert.equal(adoptCalls.length, 0, '重新派发路径不应 adopt');
  });

  test('restoreRooms：连续两次幂等，不重复派发（FR-12.3 / AC-5）', async () => {
    const room = await makeLiveTranscodeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    runningJobs.clear();
    dispatchCalls.length = 0;
    adoptCalls.length = 0;
    // 第一次：ffmpeg 无此 job（done）→ 派发；第二次：已在 runningJobs → adopt
    queryJobImpl = (name) => (runningJobs.has(name) ? 'running' : 'done');
    await restoreRooms();
    await restoreRooms();
    assert.equal(dispatchCalls.length, 1, '幂等：仅首次派发一次');
    assert.ok(adoptCalls.some((c) => c[0] === `tc-${room.id}`), '第二次应 adopt 而非再派发');
  });

  test('restoreRooms：ffmpeg 不可达时降级跳过，不阻塞、不抛错（FR-12.7 / AC-7）', async () => {
    await makeLiveTranscodeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    dispatchCalls.length = 0;
    adoptCalls.length = 0;
    ffmpegUp = false;
    await restoreRooms();
    assert.equal(dispatchCalls.length, 0, 'ffmpeg 不可达不应派发');
    assert.equal(adoptCalls.length, 0, 'ffmpeg 不可达不应 adopt');
  });

  test('restoreRooms：单房间派发失败被隔离，不影响其他房间与启动（FR-12.7 / AC-8）', async () => {
    const a = await makeLiveTranscodeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    const b = await makeLiveTranscodeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://z/w' } });
    runningJobs.clear();
    dispatchCalls.length = 0;
    adoptCalls.length = 0;
    queryJobImpl = async () => 'done';
    throwFor.add(`tc-${b.id}`); // 房间 B 的转码派发将失败，应被隔离
    await restoreRooms(); // 不应抛出
    assert.ok(dispatchCalls.some((c) => c.name === `tc-${a.id}`), '房间 A 应正常续播');
    assert.equal(rooms.get(b.id).status, 'live', '房间 B 状态仍在（异常隔离）');
  });

  test('restoreRooms：重挂源断开监控，断源后自动兜底（FR-12.1 / NFR-AVAIL-01 / AC-1）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    const prevInterval = process.env.FILLER_MONITOR_INTERVAL_MS;
    const prevDebounce = process.env.FILLER_FALLBACK_DEBOUNCE_MS;
    process.env.FILLER_MONITOR_INTERVAL_MS = '20';
    process.env.FILLER_FALLBACK_DEBOUNCE_MS = '20';
    mediaOnline = false;
    try {
      await restoreRooms();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(rooms.get(room.id).fillerActive, true, '断源后应尽快自动兜底（监控已重挂）');
    } finally {
      if (prevInterval === undefined) delete process.env.FILLER_MONITOR_INTERVAL_MS; else process.env.FILLER_MONITOR_INTERVAL_MS = prevInterval;
      if (prevDebounce === undefined) delete process.env.FILLER_FALLBACK_DEBOUNCE_MS; else process.env.FILLER_FALLBACK_DEBOUNCE_MS = prevDebounce;
      mediaOnline = true;
    }
  });

  test('restoreRooms：ZLM 源代理按 stream key 幂等重挂，不重复 key（FR-12.4 / AC-6）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id); // start 期间的 addStreamProxy 走默认 fake，不计入本次观测
    const proxyArgs = [];
    const customZlm = {
      getMediaInfo: async () => ({ data: { online: true } }),
      isMediaOnline: async (p) => { const s = (p && p.stream) || ''; if (!s.endsWith('_src') && !s.endsWith('_filler')) return { code: 0, online: false }; return { code: 0, online: true }; },
      addStreamProxy: async (...a) => { proxyArgs.push(a[0]); return { data: { key: 'k' } }; },
      delStreamProxy: async () => ({}),
      addFFmpegSource: async () => ({ data: { key: 'k' } }),
      addStreamPusherProxy: async () => ({ data: { key: 'k' } }),
      delStreamPusherProxy: async () => ({}),
      startRecord: async () => ({}),
      stopRecord: async () => ({}),
    };
    __setDeps({ zlm: customZlm });
    queryJobImpl = async () => 'running'; // 转码分支走 adopt，避免 dispatch 噪声干扰
    try {
      proxyArgs.length = 0; // 只观测 restoreRooms 的重挂调用
      await restoreRooms();
      await restoreRooms();
      assert.equal(proxyArgs.length, 2, '两次 restoreRooms 各自重挂一次源代理');
      assert.deepEqual(proxyArgs[0], proxyArgs[1], '两次重挂参数完全一致（同 stream key，ZLM 按 key 幂等，无重复注册）');
    } finally {
      injectFakes(); // 还原 fake zlm 等注入，避免污染后续用例
    }
  });
});

describe('Story 4.2 reconcile 对账纠偏（FR-13 / AD-13 / NFR-AVAIL-01 / NFR-REC-01）', () => {
  beforeEach(() => {
    mediaList = [];
    if (process.env.RECONCILE_AGGRESSIVE_CLEANUP !== undefined) delete process.env.RECONCILE_AGGRESSIVE_CLEANUP;
  });
  afterEach(() => {
    stopReconcileLoop();
    if (process.env.RECONCILE_AGGRESSIVE_CLEANUP !== undefined) delete process.env.RECONCILE_AGGRESSIVE_CLEANUP;
  });

  test('reconcile：缺失的拉流代理按 stream key 幂等重挂（FR-13 / AC-1 / AC-6）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    mediaList = []; // ZLM 实际无该流 → 缺失
    queryJobImpl = async () => 'running';
    const before = zlmCalls.filter((c) => c === 'addStreamProxy').length;
    const report = await reconcile();
    const after = zlmCalls.filter((c) => c === 'addStreamProxy').length;
    assert.ok(after > before, 'reconcile 应重挂缺失的拉流代理');
    assert.ok(report.zlm.reattached.includes(`live/${room.stream}_src`), '报告应含被重挂的主源流 _src');
    assert.equal(getReconcileReport(), report, 'getReconcileReport 应返回最近报告');
  });

  test('reconcile：只读孤儿流（reader=0）默认只标记不杀（NFR-AVAIL-01 / AC-7 / AC-8）', async () => {
    mediaList = [{ app: 'live', stream: 'ghost', readerCount: 0, originType: 5 }];
    const report = await reconcile();
    assert.ok(report.zlm.orphan.some((o) => o.key === 'live/ghost'), '孤儿应进 drift 报告');
    assert.equal(report.zlm.orphanKilled.length, 0, '保守模式不杀孤儿');
    assert.equal(zlmCalls.filter((c) => c.startsWith('del')).length, 0, '保守模式不调用删除');
  });

  test('reconcile：RECONCILE_AGGRESSIVE_CLEANUP=true 清理 reader=0 非系统孤儿（AC-7）', async () => {
    mediaList = [{ app: 'live', stream: 'ghost', readerCount: 0, originType: 5 }];
    process.env.RECONCILE_AGGRESSIVE_CLEANUP = 'true';
    try {
      const report = await reconcile();
      assert.ok(report.zlm.orphanKilled.includes('live/ghost'), '激进模式应清理孤儿');
      assert.ok(zlmCalls.includes('delStreamProxy'), '激进模式应调用 delStreamProxy');
    } finally {
      delete process.env.RECONCILE_AGGRESSIVE_CLEANUP;
    }
  });

  test('reconcile：有观看者的孤儿只标记不杀，即使激进模式（NFR-AVAIL-01）', async () => {
    mediaList = [{ app: 'live', stream: 'watched', readerCount: 3, originType: 5 }];
    process.env.RECONCILE_AGGRESSIVE_CLEANUP = 'true';
    try {
      const report = await reconcile();
      assert.ok(report.zlm.orphan.some((o) => o.key === 'live/watched'), '有观看者孤儿应进报告');
      assert.equal(report.zlm.orphanKilled.length, 0, '有观看者孤儿绝不杀');
    } finally {
      delete process.env.RECONCILE_AGGRESSIVE_CLEANUP;
    }
  });

  test('reconcile：系统垫片流（live/screen、live/pad）受保护，永不清理（AC-8）', async () => {
    mediaList = [
      { app: 'live', stream: 'screen', readerCount: 0, originType: 5 },
      { app: 'live', stream: 'pad', readerCount: 0, originType: 5 },
    ];
    process.env.RECONCILE_AGGRESSIVE_CLEANUP = 'true';
    try {
      const report = await reconcile();
      assert.equal(report.zlm.orphanKilled.length, 0, '系统垫片流不得清理');
    } finally {
      delete process.env.RECONCILE_AGGRESSIVE_CLEANUP;
    }
  });

  test('reconcile：ready 房间常驻垫片流 live/<stream> 不算孤儿（F5/AC-8）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id); // ready 启动 filler，出版 live/<room.stream>
    mediaList = [{ app: 'live', stream: room.stream, readerCount: 0, originType: 5 }];
    const report = await reconcile();
    assert.equal(report.zlm.orphan.filter((o) => o.key === `live/${room.stream}`).length, 0, 'ready 垫片流不得判孤儿');
    assert.equal(report.zlm.orphanKilled.length, 0, '不得清理合法垫片流');
    assert.equal(zlmCalls.filter((c) => c.startsWith('del')).length, 0, '不得调用删除');
  });

  test('reconcile：live + record.active 未录制则补建 startRecord（F7/D1）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    rooms.setFeature(room.id, 'record', { mode: 'live', active: true, recording: false });
    await rooms.ready(room.id);
    await rooms.start(room.id); // live
    mediaRecording = false; // 模拟 ZLM 侧未录制
    const report = await reconcile();
    assert.ok(zlmCalls.includes('startRecord'), '应补建录制 startRecord');
    assert.ok(report.records.ensured.includes(room.stream), '报告应含 ensured');
    assert.equal(rooms.get(room.id).record.recording, true, '房间录制标记应置 true');
  });

  test('reconcile：非 live 但仍在录制则停录 stopRecord（F7/D1）', async () => {
    const room = makeRoom();
    rooms.setFeature(room.id, 'record', { mode: 'live', active: true, recording: true });
    // 保持 pending（非 live），但录制标记为真 → 孤儿录制
    mediaRecording = true;
    const report = await reconcile();
    assert.ok(zlmCalls.includes('stopRecord'), '应停录孤儿录制 stopRecord');
    assert.ok(report.records.stopped.includes(room.stream), '报告应含 stopped');
    assert.equal(rooms.get(room.id).record.recording, false, '房间录制标记应复位');
  });

  test('reconcile：孤儿 filler job 解析到房间并 adopt 恢复 fillerActive 声明态（4-3 adopt-not-kill）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id); // live：停垫片，fillerActive=false（fake 派发不进 job-dispatch registry）
    rooms.update(room.id, { fillerActive: false }); // 模拟声明态与真实运行不一致（崩溃后 filler 仍在跑）
    mediaList = [];
    mediaRecording = false;
    jdAdoptJob(`filler-${room.id}`, 'fake-live'); // 种子 job-dispatch registry（模拟该 filler 真实在跑）
    const report = await reconcile();
    assert.ok(report.ffmpeg.adopted.some((a) => a.id === `filler-${room.id}`), '应 adopt 孤儿 filler');
    assert.equal(rooms.get(room.id).fillerActive, true, 'adopt 应恢复房间 fillerActive 声明态');
    jdResetDeps(); // 仅清 job-dispatch registry，不影响 room-manager 注入的 fake
  });

  test('reconcile：无主孤儿 job（房间已删）保守保留、不杀（4-3 adopt-not-kill / NFR-AVAIL-01）', async () => {
    mediaList = [];
    mediaRecording = false;
    jdAdoptJob('filler-ghost999', 'fake-live'); // 无对应房间的孤儿 job
    const report = await reconcile();
    assert.ok(report.ffmpeg.orphan.some((o) => o.id === 'filler-ghost999'), '无主孤儿应被标记');
    assert.equal(report.ffmpeg.orphanKilled.length, 0, '保守模式不得杀无主孤儿（零黑屏）');
    jdResetDeps();
  });

  test('reconcile：RECONCILE_AGGRESSIVE_CLEANUP 时清理无主孤儿 job（4-3 激进清理）', async () => {
    mediaList = [];
    mediaRecording = false;
    const prev = process.env.RECONCILE_AGGRESSIVE_CLEANUP;
    process.env.RECONCILE_AGGRESSIVE_CLEANUP = 'true';
    try {
      jdAdoptJob('filler-ghost999', 'fake-live');
      const report = await reconcile();
      assert.ok(report.ffmpeg.orphanKilled.includes('filler-ghost999'), 'aggressive 应清理无主孤儿');
    } finally {
      process.env.RECONCILE_AGGRESSIVE_CLEANUP = prev;
      jdResetDeps();
    }
  });

  test('reconcile：报告结构完整（zlm + ffmpeg 双轴，AC-3 / UX-S0-02）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    mediaList = [];
    const report = await reconcile();
    for (const k of ['expected', 'actual', 'missing', 'reattached', 'orphan', 'orphanKilled']) {
      assert.ok(k in report.zlm, `zlm 报告应含 ${k}`);
    }
    for (const k of ['declared', 'running', 'redispatched', 'notRunning', 'orphan']) {
      assert.ok(k in report.ffmpeg, `ffmpeg 报告应含 ${k}`);
    }
    assert.ok(typeof report.timestamp === 'string', '报告含时间戳');
  });

  test('reconcile：声明 ffmpeg job 不在跑则 adopt-aware 重派（FR-12.3 / AC-2）', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    rooms.update(room.id, { transcode: { type: 'fast', active: true } });
    await rooms.start(room.id);
    mediaList = [];
    queryJobImpl = async (name) => (name.startsWith('tc-') ? 'done' : 'running');
    const dispBefore = dispatchCalls.length;
    await reconcile();
    assert.ok(dispatchCalls.length > dispBefore, 'transcode 缺失应触发重新派派发');
  });

  test('startReconcileLoop：幂等且周期触发 reconcile 产出报告（AC-5）', async () => {
    stopReconcileLoop();
    startReconcileLoop(40);
    startReconcileLoop(40); // 第二次应被忽略（幂等），不叠加定时器
    await new Promise((r) => setTimeout(r, 130));
    stopReconcileLoop();
    assert.ok(getReconcileReport(), '周期对账应产出报告');
  });

  test('POST /api/reconcile 需鉴权（AD-4）：未登录返回 401/403（AC-4）', async () => {
    const app = express();
    app.use(express.json());
    const reconcileRouter = (await import('../../routes/reconcile.js')).default;
    // 与生产挂载一致：index.js 以无前缀 router.use(reconcileRouter) 挂载，子路由自带 /reconcile 前缀
    app.use('/api', reconcileRouter);
    const server = app.listen(0);
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/reconcile`, { method: 'POST' });
      assert.ok(res.status === 401 || res.status === 403, `未登录 POST 应被拒，got ${res.status}`);
      const res2 = await fetch(`http://127.0.0.1:${port}/api/reconcile`);
      assert.ok(res2.status === 401 || res2.status === 403, `未登录 GET 应被拒，got ${res2.status}`);
    } finally {
      server.close();
    }
  });

  test('POST /api/reconcile 已登录触发对账 + GET 返回报告（AC-3 上屏）', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.session = { user: { role: 'admin', username: 'ci' } }; next(); });
    const reconcileRouter = (await import('../../routes/reconcile.js')).default;
    app.use('/api', reconcileRouter);
    const server = app.listen(0);
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/reconcile`, { method: 'POST' });
      assert.equal(res.status, 200, `已登录 POST 应 200，got ${res.status}`);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.ok(body.report, '应返回对账报告');
      const res2 = await fetch(`http://127.0.0.1:${port}/api/reconcile`);
      assert.equal(res2.status, 200, `已登录 GET 应 200，got ${res2.status}`);
    } finally {
      server.close();
    }
  });
});

describe('Story 5.1 多源 failover（FR-15 / A-2）', () => {
  test('getSourceUrls / isFailoverEnabled：兼容单源，多源+enabled 才生效', () => {
    assert.deepEqual(getSourceUrls({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://a' } }), ['rtmp://a']);
    assert.deepEqual(getSourceUrls({ source: { mode: 'pull', type: 'rtmp', urls: ['rtmp://a', 'rtmp://b'] } }), ['rtmp://a', 'rtmp://b']);
    assert.equal(isFailoverEnabled({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://a', failover: { enabled: true } } }), false, '单源不应启用 failover');
    assert.equal(isFailoverEnabled({ source: { mode: 'pull', type: 'rtmp', urls: ['rtmp://a', 'rtmp://b'], failover: { enabled: true } } }), true);
  });

  test('startSource 原生多源（strategy=native + 探针 true）：一次 addStreamProxy 传多源数组', async () => {
    nativeMultiSource = true;
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', urls: ['rtmp://a', 'rtmp://b'], failover: { enabled: true, strategy: 'native' } } });
    const r = await startSource(rooms.get(room.id));
    const last = zlmProxyArgs[zlmProxyArgs.length - 1];
    assert.ok(Array.isArray(last.url), '原生多源应传 url 数组');
    assert.deepEqual(last.url, ['rtmp://a', 'rtmp://b']);
    assert.equal(r.method, 'streamProxyMulti');
    assert.equal(r.activeUrl, 'rtmp://a');
    assert.equal(r.usingBackup, false);
    nativeMultiSource = false;
  });

  test('startSource 软 failover（默认 auto + 探针 false）：仅拉主源，断流由监控软切', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', urls: ['rtmp://a', 'rtmp://b'], failover: { enabled: true } } });
    const r = await startSource(rooms.get(room.id));
    const last = zlmProxyArgs[zlmProxyArgs.length - 1];
    assert.equal(last.url, 'rtmp://a', '软 failover 不应一次传多源');
    assert.equal(r.method, 'streamProxy');
    assert.equal(r.activeUrl, 'rtmp://a');
    assert.equal(r.usingBackup, false);
  });

  test('failoverToBackup：主源断后切备源，有 filler 先兜底零黑屏', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', urls: ['rtmp://a', 'rtmp://b'], failover: { enabled: true } } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    const before = rooms.get(room.id);
    assert.equal(before.source.activeUrl, 'rtmp://a');
    assert.equal(before.source.usingBackup, false);
    await failoverToBackup(room.id);
    const after = rooms.get(room.id);
    assert.equal(after.source.activeUrl, 'rtmp://b', '应切到备源');
    assert.equal(after.source.usingBackup, true);
    assert.equal(after.fillerActive, true, '有 filler 时应先启垫片兜底零黑屏');
    assert.ok(zlmCalls.includes('delStreamProxy'), '应停旧主源代理');
    const backupCall = zlmProxyArgs.find((p) => p.url === 'rtmp://b');
    assert.ok(backupCall, '应 addStreamProxy 拉备源');
  });

  test('probeAndDecide：主源离线经去抖后自动软 failover 切备源', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', urls: ['rtmp://a', 'rtmp://b'], failover: { enabled: true } } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    mediaOnline = false; // 主源（live/<stream>）离线
    process.env.FILLER_FALLBACK_DEBOUNCE_MS = '1';
    await probeAndDecide(room.id);
    await new Promise((r) => setTimeout(r, 30)); // 等去抖 timer 触发 failover
    const after = rooms.get(room.id);
    assert.equal(after.source.activeUrl, 'rtmp://b');
    assert.equal(after.source.usingBackup, true);
    process.env.FILLER_FALLBACK_DEBOUNCE_MS = '3000';
  });

  test('probeAndDecide：备源在线 + 主源探测恢复 + autoRevert 自动切回主源', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', urls: ['rtmp://a', 'rtmp://b'], failover: { enabled: true } } });
    await rooms.ready(room.id);
    await rooms.start(room.id);
    // 先触发软 failover 到备源
    mediaOnline = false;
    process.env.FILLER_FALLBACK_DEBOUNCE_MS = '1';
    await probeAndDecide(room.id);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rooms.get(room.id).source.activeUrl, 'rtmp://b');
    // 主源恢复
    mediaOnline = true;
    fakeProbeResult = 'ok'; // 主源探测恢复
    process.env.FAILOVER_REVERT_PROBE_MS = '1';
    await probeAndDecide(room.id);
    const after = rooms.get(room.id);
    assert.equal(after.source.activeUrl, 'rtmp://a', 'autoRevert 应切回主源');
    assert.equal(after.source.usingBackup, false);
    fakeProbeResult = undefined;
    process.env.FILLER_FALLBACK_DEBOUNCE_MS = '3000';
    process.env.FAILOVER_REVERT_PROBE_MS = '15000';
  });
});

describe('状态回退（逐步回退：live→ready / ready→pending）', () => {
  test('rollbackToReady：live 回退到 ready，停播但重推垫片、保留配置与清理运行时', async () => {
    const room = makeRoom({ source: { mode: 'pull', type: 'rtmp', url: 'rtmp://x/y' } });
    await rooms.ready(room.id);
    const live = await rooms.start(room.id);
    assert.equal(live.status, 'live');
    const r = await rooms.rollbackToReady(room.id);
    assert.equal(r.status, 'ready');
    // 重推垫片（若配置了 filler）
    assert.equal(r.fillerContainer, `filler-${room.id}`);
    assert.equal(r.liveStartedAt, null);
    // 直播期运行时字段清理
    assert.equal(r.source.proxyKey, null);
    assert.equal(r.transcode ? r.transcode.active : false, false);
    assert.deepEqual(r.forwardKeys, []);
    // 配置保留
    assert.ok(r.source && r.source.url === 'rtmp://x/y');
    assert.ok(r.filler);
  });

  test('rollbackToReady：非 live 状态拒绝', async () => {
    const room = makeRoom();
    await rooms.ready(room.id);
    await assert.rejects(() => rooms.rollbackToReady(room.id), /不能回退到就绪/);
  });

  test('rollbackToPending：ready 回退到 pending，停垫片但保留配置', async () => {
    const room = makeRoom();
    await rooms.ready(room.id);
    const r = await rooms.rollbackToPending(room.id);
    assert.equal(r.status, 'pending');
    assert.equal(r.fillerContainer, null);
    assert.equal(r.fillerActive, false);
    // 配置仍保留（可重新准备）
    assert.ok(r.filler);
  });

  test('rollbackToPending：非 ready 状态拒绝', async () => {
    const room = makeRoom(); // 默认 pending
    await assert.rejects(() => rooms.rollbackToPending(room.id), /不能回退到未开始/);
  });
});

describe('Story 音频归一化/监控 覆盖补充（抬升 audio-manager 函数覆盖）', () => {
  test('buildAudioFilter：off/未知返回 null，各模式输出滤镜串', async () => {
    const am = await import('../audio-manager.js');
    assert.equal(am.buildAudioFilter(null), null);
    assert.equal(am.buildAudioFilter({ mode: 'off' }), null);
    assert.equal(am.buildAudioFilter({ mode: 'bogus' }), null);
    assert.match(am.buildAudioFilter({ mode: 'loudnorm', I: -23 }), /loudnorm=I=-23/);
    assert.match(am.buildAudioFilter({ mode: 'dynaudnorm', f: 150 }), /dynaudnorm=f=150/);
    assert.match(am.buildAudioFilter({ mode: 'compand', gain: 5 }), /compand=.*gain=5/);
  });

  test('startAudioNormalize/stopAudioNormalize 全链路（mock dispatchJob）', async () => {
    const jd = await import('../job-dispatch.js');
    jd.__setDeps({ dispatchJob: async () => ({ id: 'mock-audio' }), cancelJobDispatch: async () => ({}) });
    try {
      const am = await import('../audio-manager.js');
      const r = await am.startAudioNormalize('a1', { mode: 'loudnorm', I: -23 });
      assert.equal(r.outputStream, 'a1_audio');
      await am.stopAudioNormalize('a1');
    } finally {
      jd.__resetDeps();
    }
  });

  test('getAudioMonitorStatus/stopAudioMonitor/stopAllMonitors 不抛错', async () => {
    const am = await import('../audio-manager.js');
    assert.deepEqual(am.getAudioMonitorStatus('nope'), { running: false });
    assert.doesNotThrow(() => am.stopAudioMonitor('nope'));
    assert.doesNotThrow(() => am.stopAllMonitors());
  });
});
