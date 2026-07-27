// Story 2.3 切播改派单测（AC8）：验证 startSwitcher 派 switch job 且命名统一 switch-<roomStream>，
// 且动态切换（switchTo）通过「重启 job 改 map」实现，彻底移除 docker exec / zmq 依赖。
// 6-1 隔离：临时 CONFIG_PATH；autoFailover:false 避免测试泄漏 timer。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-sw-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let calls;
before(() => {
  __setDeps({
    dispatchJob: async (o) => { calls.push(o); return { id: o.name, status: 'done' }; },
    cancelJobDispatch: async (k) => { calls.push({ cancel: k }); },
  });
});
after(() => {
  __resetDeps();
});

test('Story 2.3 startSwitcher 派 switch job 且命名统一 switch-<roomStream>', async () => {
  const { startSwitcher } = await import('../switcher-manager.js');
  calls = [];
  const res = await startSwitcher('r1', { mainUrl: 'rtmp://m', backupUrl: 'rtmp://b', slateText: 'x', autoFailover: false });
  assert.equal(res.containerId, 'switch-r1');
  assert.equal(calls[0].type, 'switch');
  assert.equal(calls[0].name, 'switch-r1');
  assert.ok(calls[0].cmd.some((c) => c.includes('streamselect')));
});

test('Story 2.3 switchTo 重启 job 改 map（去 docker，无 zmq）', async () => {
  const { startSwitcher, switchTo } = await import('../switcher-manager.js');
  calls = [];
  await startSwitcher('r2', { mainUrl: 'rtmp://m', autoFailover: false });
  const beforeCount = calls.length;
  await switchTo('r2', 1);
  const after = calls.slice(beforeCount);
  const cancels = after.filter((c) => c.cancel);
  const dispatches = after.filter((c) => c.type);
  assert.equal(cancels.length, 1, '应先取消旧切播 job');
  assert.equal(cancels[0].cancel, 'switch-r2');
  assert.equal(dispatches.length, 1, '应重新启动切播 job（新 map）');
  assert.equal(dispatches[0].name, 'switch-r2');
  assert.ok(dispatches[0].cmd.some((c) => c.includes('map=1')), '切到备路 map=1');
});
