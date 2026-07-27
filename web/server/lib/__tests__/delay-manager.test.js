// Story 2.3 延时改派单测：验证 startDelay 两段各派 delay job、stopDelay 取消两段。
// 6-1 隔离：临时 CONFIG_PATH。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-delay-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let calls;
before(() => {
  __setDeps({
    dispatchJob: async (o) => { calls.push(o); return { id: o.id, status: 'done' }; },
    cancelJobDispatch: async (k) => { calls.push({ cancel: k }); },
  });
});
after(() => {
  __resetDeps();
});

test('Story 2.3 startDelay 两段各派一个 delay job', async () => {
  const { startDelay } = await import('../delay-manager.js');
  calls = [];
  await startDelay('room1', 30);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].type, 'delay');
  assert.equal(calls[0].name, 'delay-s1-room1');
  assert.equal(calls[1].name, 'delay-s2-room1');
});

test('Story 2.3 stopDelay 取消两段 delay job', async () => {
  const { stopDelay } = await import('../delay-manager.js');
  calls = [];
  await stopDelay('room1');
  const cancels = calls.filter((c) => c.cancel);
  assert.equal(cancels.length, 2);
  assert.equal(cancels[0].cancel, 'delay-s1-room1');
  assert.equal(cancels[1].cancel, 'delay-s2-room1');
});
