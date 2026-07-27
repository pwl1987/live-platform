// Story 2.3 插播改派单测：验证 startInsertPlan 经 job-dispatch 派 insert job（type/name/cmd）。
// 6-1 隔离：动态 import 前设临时 CONFIG_PATH，避免写入真实 config/。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-ins-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let lastDispatch;
before(() => {
  __setDeps({ dispatchJob: async (o) => { lastDispatch = o; return { id: o.id, status: 'done' }; }, cancelJobDispatch: async () => {} });
});
after(() => {
  __resetDeps();
});

test('Story 2.3 startInsertPlan 改派 insert job（type/name/cmd）', async () => {
  const { startInsertPlan } = await import('../insert-manager.js');
  lastDispatch = null;
  await startInsertPlan({ id: 'p1', app: 'live', mainStream: 'main', outputStream: 'out', adFile: '/media/videos/ad.mp4' });
  assert.equal(lastDispatch.type, 'insert');
  assert.equal(lastDispatch.name, 'insert-p1');
  assert.ok(lastDispatch.cmd.some((c) => c.includes('streamselect')));
});
