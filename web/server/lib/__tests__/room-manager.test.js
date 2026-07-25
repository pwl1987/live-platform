// Story 6-1 核心模块单元测试：room-manager 查询/CRUD 逻辑（不触达 docker/ZLM）
// 通过 before 钩子先设置隔离 CONFIG_PATH 再动态导入，确保 store 使用临时目录。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-rm-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let rooms, getRoomStatus, getRoomByStream;
before(async () => {
  const m = await import('../room-manager.js');
  rooms = m.rooms;
  getRoomStatus = m.getRoomStatus;
  getRoomByStream = m.getRoomByStream;
});

const addRoom = () => rooms.add({ name: 'UT房间', stream: `ut_${Date.now()}_${Math.floor(Math.random() * 1e6)}` });

test('6-1: 新增房间默认状态为 pending，且可被流名反查', () => {
  const r = addRoom();
  assert.equal(r.status, 'pending');
  assert.equal(getRoomStatus(r.stream), 'pending');
  assert.equal(getRoomByStream(r.stream).id, r.id);
});

test('6-1: 未知流名查询返回 null / undefined', () => {
  assert.equal(getRoomStatus('__no_such_stream__'), null);
  assert.equal(getRoomByStream('__no_such_stream__'), undefined);
});

test('6-1: 更新状态后查询反映最新值', () => {
  const r = addRoom();
  rooms.update(r.id, { status: 'live' });
  assert.equal(getRoomStatus(r.stream), 'live');
});

test('6-1: setFeature 写入子功能配置', () => {
  const r = addRoom();
  rooms.setFeature(r.id, 'transcode', { enabled: true, preset: '1080p' });
  const got = rooms.get(r.id);
  assert.equal(got.transcode.enabled, true);
  assert.equal(got.transcode.preset, '1080p');
});

test('6-1: list 随新增递增', () => {
  const before = rooms.list().length;
  addRoom();
  assert.equal(rooms.list().length, before + 1);
});
