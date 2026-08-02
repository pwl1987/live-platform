// Story 2.3 假直播改派单测：验证 startPlaylist 经 job-dispatch 派 fake-live job（type/name/cmd）。
// 6-1 隔离：动态 import 前设临时 CONFIG_PATH，避免写入真实 config/。
// 通过 job-dispatch 的 __setDeps 注入 mock，验证 playlists 各方法的编排与 CRUD 行为。
import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-pl-ut-'));
process.env.CONFIG_PATH = dir;
process.env.HOST_CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let playlists, startPlaylist;
let lastDispatch, lastCancel, lastQuery;

before(async () => {
  __setDeps({
    dispatchJob: async (o) => { lastDispatch = o; return { id: o.id, status: 'done' }; },
    cancelJobDispatch: async (id) => { lastCancel = id; },
    queryJobStatus: async (id) => { lastQuery = id; return { id, state: 'running' }; },
  });
  const pm = await import('../playlist-manager.js');
  playlists = pm.playlists;
  startPlaylist = pm.startPlaylist;
});
beforeEach(() => {
  playlists.list().forEach((c) => playlists.remove(c.id));
  lastDispatch = null;
  lastCancel = null;
  lastQuery = null;
});
after(() => {
  __resetDeps();
});

test('Story 2.3 startPlaylist 改派 fake-live job（type/name/cmd）', async () => {
  lastDispatch = null;
  await startPlaylist({ id: 'ch1', app: 'live', stream: 's1', items: [{ type: 'video', path: '/media/videos/clip.mp4' }] });
  assert.equal(lastDispatch.type, 'fake-live');
  assert.equal(lastDispatch.name, 'playlist-ch1');
  assert.ok(lastDispatch.cmd.includes('concat'));
});

test('playlists.add 正常写入频道', () => {
  const c = playlists.add({ name: 'chA', stream: 'sA', items: [{ type: 'video', path: '/a.mp4' }] });
  assert.equal(c.active, false);
  assert.equal(c.containerId, null);
  assert.ok(c.id);
});

test('playlists.list/get/update 基础 CRUD', () => {
  const c = playlists.add({ name: 'c', stream: 's', items: [] });
  assert.equal(playlists.list().length, 1);
  assert.equal(playlists.get(c.id).id, c.id);
  playlists.update(c.id, { remark: 'r' });
  assert.equal(playlists.get(c.id).remark, 'r');
});

test('playlists.get 不存在返回 undefined', () => {
  assert.equal(playlists.get('nope'), undefined);
});

test('playlists.start 激活并派发 job', async () => {
  const c = playlists.add({ name: 's', stream: 's', items: [{ type: 'video', path: '/a.mp4' }] });
  const r = await playlists.start(c.id);
  assert.equal(r.active, true);
  assert.equal(lastDispatch.name, `playlist-${c.id}`);
});

test('playlists.start 频道不存在抛错', async () => {
  await assert.rejects(() => playlists.start('nope'), /频道不存在/);
});

test('playlists.start 播放列表为空抛错', async () => {
  const c = playlists.add({ name: 'empty', stream: 's', items: [] });
  await assert.rejects(() => playlists.start(c.id), /播放列表为空/);
});

test('playlists.start 重复启动不重复派发', async () => {
  const c = playlists.add({ name: 's2', stream: 's', items: [{ type: 'video', path: '/a.mp4' }] });
  await playlists.start(c.id);
  lastDispatch = null;
  await playlists.start(c.id);
  assert.equal(lastDispatch, null, '已激活不应再次派发');
});

test('playlists.stop 停止并取消 job', async () => {
  const c = playlists.add({ name: 'st', stream: 's', items: [{ type: 'video', path: '/a.mp4' }] });
  await playlists.start(c.id);
  lastCancel = null;
  const r = await playlists.stop(c.id);
  assert.equal(r.active, false);
  assert.equal(r.containerId, null);
  assert.equal(lastCancel, `playlist-${c.id}`);
});

test('playlists.stop 未激活直接返回', async () => {
  const c = playlists.add({ name: 'st2', stream: 's', items: [] });
  const r = await playlists.stop(c.id);
  assert.equal(r.active, false);
  assert.equal(lastCancel, null);
});

test('playlists.status 查询 job 状态', async () => {
  const c = playlists.add({ name: 'q', stream: 's', items: [{ type: 'video', path: '/a.mp4' }] });
  const st = await playlists.status(c.id);
  assert.equal(lastQuery, `playlist-${c.id}`);
  assert.equal(st.state, 'running');
});

test('playlists.remove 未激活直接删除', async () => {
  const c = playlists.add({ name: 'rm', stream: 's', items: [] });
  lastCancel = null;
  const ok = await playlists.remove(c.id);
  assert.equal(ok, true);
  assert.equal(playlists.get(c.id), undefined);
  assert.equal(lastCancel, null, '未激活删除不应取消 job');
});

test('playlists.remove 激活时取消 job 后删除', async () => {
  const c = playlists.add({ name: 'rm2', stream: 's', items: [{ type: 'video', path: '/a.mp4' }] });
  await playlists.start(c.id);
  lastCancel = null;
  await playlists.remove(c.id);
  assert.equal(lastCancel, `playlist-${c.id}`);
  assert.equal(playlists.get(c.id), undefined);
});

test('playlists.start 含图片项走重编码分支', async () => {
  const c = playlists.add({ name: 'img', stream: 's', items: [
    { type: 'video', path: '/a.mp4' },
    { type: 'image', path: '/pic.jpg', duration: 5 },
  ] });
  lastDispatch = null;
  await playlists.start(c.id);
  assert.ok(lastDispatch.cmd.includes('libx264'), '含图片应重编码');
});
