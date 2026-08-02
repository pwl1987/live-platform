// Story 6-1 核心模块单元测试：store（JSON 驱动核心）单测（不触达 docker/ZLM）
// 通过 before 钩子先设置隔离 CONFIG_PATH 再动态导入，确保 store 使用临时目录，文件名用相对名。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-store-ut-'));
process.env.CONFIG_PATH = dir;
process.env.HOST_CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let writeJSON, readJSON, ensureStore, createCrudStore, cacheClear;
before(async () => {
  const m = await import('../store.js');
  writeJSON = m.writeJSON;
  readJSON = m.readJSON;
  ensureStore = m.ensureStore;
  createCrudStore = m.createCrudStore;
  cacheClear = m.cacheClear;
});

test('6-1: writeJSON / readJSON 原子往返', () => {
  writeJSON('roundtrip.json', { hello: 'world', n: 42 });
  assert.deepEqual(readJSON('roundtrip.json'), { hello: 'world', n: 42 });
  assert.ok(fs.existsSync(path.join(dir, 'roundtrip.json')));
});

test('6-1: readJSON 读取不存在的文件应抛错', () => {
  assert.throws(() => readJSON('missing.json'));
});

test('6-1: readJSON 主文件损坏时回退 .bak', () => {
  writeJSON('corrupt.json', { v: 1 });
  writeJSON('corrupt.json', { v: 2 }); // 生成 .bak = {v:1}
  cacheClear(); // 绕过缓存，强制读盘触发回退逻辑
  fs.writeFileSync(path.join(dir, 'corrupt.json'), '{ this is not json');
  assert.deepEqual(readJSON('corrupt.json'), { v: 1 });
});

test('6-1: ensureStore 缺失时写入默认值并返回；存在时返回已存值不被默认值覆盖', () => {
  const first = ensureStore('ensure.json', { x: 1 });
  assert.deepEqual(first, { x: 1 });
  const second = ensureStore('ensure.json', { x: 999 });
  assert.deepEqual(second, { x: 1 }, '已存在时应返回磁盘值而非默认值');
});

test('6-1: createCrudStore CRUD 闭环', () => {
  const s = createCrudStore('crud.json', []);
  s.add({ id: 'r1', name: 'a' });
  assert.equal(s.get('r1').id, 'r1');
  assert.equal(s.get('r1').name, 'a');
  assert.equal(typeof s.get('r1').createdAt, 'string');
  assert.equal(s.list().length, 1);
  s.update('r1', { name: 'b' });
  assert.equal(s.get('r1').name, 'b');
  s.remove('r1');
  assert.equal(s.get('r1'), undefined);
  assert.equal(s.list().length, 0);
});
