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

// ===== Story 6-3 cron 表达式校验（写入层拦截非法定时）=====
test('6-3: 房间 add 含非法 schedule.startCron 抛错', () => {
  assert.throws(
    () => rooms.add({ name: 'X', stream: `ut_cron_${Date.now()}`, schedule: { startCron: '99 20 * * *' } }),
    /cron 表达式无效/,
  );
});

test('6-3: 房间 update 含非法 record.stopCron 抛错', () => {
  const r = addRoom();
  assert.throws(
    () => rooms.update(r.id, { record: { mode: 'daily', stopCron: '* * * *' } }),
    /cron 表达式无效/,
  );
});

test('6-3: 合法 schedule/record cron 经 update 写入成功', () => {
  const r = addRoom();
  rooms.update(r.id, { schedule: { startCron: '0 20 * * *', stopCron: '0 22 * * *' } });
  assert.equal(rooms.get(r.id).schedule.startCron, '0 20 * * *');
  assert.equal(rooms.get(r.id).schedule.stopCron, '0 22 * * *');
  const r2 = addRoom();
  rooms.update(r2.id, { record: { mode: 'daily', startCron: '30 9 * * *' } });
  assert.equal(rooms.get(r2.id).record.startCron, '30 9 * * *');
});

test('6-3: setFeature schedule 合法通过 / 非法抛错', () => {
  const r = addRoom();
  rooms.setFeature(r.id, 'schedule', { startCron: '0 8 * * 1' });
  assert.equal(rooms.get(r.id).schedule.startCron, '0 8 * * 1');
  assert.throws(() => rooms.setFeature(r.id, 'schedule', { startCron: 'abc' }), /cron 表达式无效/);
});

test('6-3: 空 / 缺失 cron 视为未设置，不拦截', () => {
  const r = addRoom();
  assert.doesNotThrow(() => rooms.update(r.id, { schedule: { startCron: '', stopCron: null } }));
});

