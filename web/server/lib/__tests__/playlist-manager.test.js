// Story 2.3 假直播改派单测：验证 startPlaylist 经 job-dispatch 派 fake-live job（type/name/cmd）。
// 6-1 隔离：动态 import 前设临时 CONFIG_PATH，避免写入真实 config/。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-pl-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let lastDispatch;
before(() => {
  __setDeps({ dispatchJob: async (o) => { lastDispatch = o; return { id: o.id, status: 'done' }; } });
});
after(() => {
  __resetDeps();
});

test('Story 2.3 startPlaylist 改派 fake-live job（type/name/cmd）', async () => {
  const { startPlaylist } = await import('../playlist-manager.js');
  lastDispatch = null;
  await startPlaylist({ id: 'ch1', app: 'live', stream: 's1', items: [{ type: 'video', path: '/media/videos/clip.mp4' }] });
  assert.equal(lastDispatch.type, 'fake-live');
  assert.equal(lastDispatch.name, 'playlist-ch1');
  assert.ok(lastDispatch.cmd.includes('concat'));
});
