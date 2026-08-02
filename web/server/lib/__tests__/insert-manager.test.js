// Story 2.3 插播改派单测：验证 startInsertPlan 经 job-dispatch 派 insert job（type/name/cmd）。
// 6-1 隔离：动态 import 前设临时 CONFIG_PATH，避免写入真实 config/。
// 通过 job-dispatch 的 __setDeps 注入 mock，验证 inserts 各方法的编排与 CRUD 行为。
import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-ins-ut-'));
process.env.CONFIG_PATH = dir;
process.env.HOST_CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let inserts, startInsertPlan;
let lastDispatch, lastCancel, lastQuery;

before(async () => {
  __setDeps({
    dispatchJob: async (o) => { lastDispatch = o; return { id: o.id, status: 'done' }; },
    cancelJobDispatch: async (id) => { lastCancel = id; },
    queryJobStatus: async (id) => { lastQuery = id; return { id, state: 'running' }; },
  });
  const im = await import('../insert-manager.js');
  inserts = im.inserts;
  startInsertPlan = im.startInsertPlan;
});
beforeEach(() => {
  inserts.list().forEach((p) => inserts.remove(p.id));
  lastDispatch = null;
  lastCancel = null;
  lastQuery = null;
});
after(() => {
  __resetDeps();
});

test('Story 2.3 startInsertPlan 改派 insert job（type/name/cmd）', async () => {
  lastDispatch = null;
  await startInsertPlan({ id: 'p1', app: 'live', mainStream: 'main', outputStream: 'out', adFile: '/media/videos/ad.mp4' });
  assert.equal(lastDispatch.type, 'insert');
  assert.equal(lastDispatch.name, 'insert-p1');
  assert.ok(lastDispatch.cmd.some((c) => c.includes('streamselect')));
});

test('inserts.add 正常写入计划', () => {
  const p = inserts.add({ name: 'planA', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  assert.equal(p.active, false);
  assert.equal(p.currentSource, 'main');
  assert.ok(p.id);
});

test('inserts.add 缺少必要参数抛错', () => {
  assert.throws(() => inserts.add({ name: 'x' }), /缺少必要参数/);
});

test('inserts.list/get/update 基础 CRUD', () => {
  const p = inserts.add({ name: 'c', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  assert.equal(inserts.list().length, 1);
  assert.equal(inserts.get(p.id).id, p.id);
  inserts.update(p.id, { remark: 'r' });
  assert.equal(inserts.get(p.id).remark, 'r');
});

test('inserts.get 不存在返回 undefined', () => {
  assert.equal(inserts.get('nope'), undefined);
});

test('inserts.start 激活并派发 job', async () => {
  const p = inserts.add({ name: 's', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  const r = await inserts.start(p.id);
  assert.equal(r.active, true);
  assert.equal(lastDispatch.name, `insert-${p.id}`);
});

test('inserts.start 不存在抛错', async () => {
  await assert.rejects(() => inserts.start('nope'), /插播计划不存在/);
});

test('inserts.start 重复启动不重复派发', async () => {
  const p = inserts.add({ name: 's2', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  await inserts.start(p.id);
  lastDispatch = null;
  await inserts.start(p.id);
  assert.equal(lastDispatch, null, '已激活不应再次派发');
});

test('inserts.stop 停止并取消 job', async () => {
  const p = inserts.add({ name: 'st', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  await inserts.start(p.id);
  lastCancel = null;
  const r = await inserts.stop(p.id);
  assert.equal(r.active, false);
  assert.equal(r.containerId, null);
  assert.equal(lastCancel, `insert-${p.id}`);
});

test('inserts.stop 未激活直接返回', async () => {
  const p = inserts.add({ name: 'st2', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  const r = await inserts.stop(p.id);
  assert.equal(r.active, false);
  assert.equal(lastCancel, null);
});

test('inserts.switchSource 运行时切换来源', async () => {
  const p = inserts.add({ name: 'sw', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  await inserts.start(p.id);
  const r = await inserts.switchSource(p.id, 'ad');
  assert.equal(r.currentSource, 'ad');
});

test('inserts.switchSource 未运行抛错', async () => {
  const p = inserts.add({ name: 'sw2', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  await assert.rejects(() => inserts.switchSource(p.id, 'ad'), /插播未运行/);
});

test('inserts.status 查询 job 状态', async () => {
  const p = inserts.add({ name: 'q', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  const st = await inserts.status(p.id);
  assert.equal(lastQuery, `insert-${p.id}`);
  assert.equal(st.state, 'running');
});

test('inserts.remove 未激活直接删除', async () => {
  const p = inserts.add({ name: 'rm', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  lastCancel = null;
  const ok = await inserts.remove(p.id);
  assert.equal(ok, true);
  assert.equal(inserts.get(p.id), undefined);
  assert.equal(lastCancel, null, '未激活删除不应取消 job');
});

test('inserts.remove 激活时取消 job 后删除', async () => {
  const p = inserts.add({ name: 'rm2', mainStream: 'm', outputStream: 'o', adFile: '/a.mp4' });
  await inserts.start(p.id);
  lastCancel = null;
  await inserts.remove(p.id);
  assert.equal(lastCancel, `insert-${p.id}`);
  assert.equal(inserts.get(p.id), undefined);
});
