import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryCacheBackend, RedisCacheBackend, getCacheBackend, CACHE_MISS } from '../cache.js';

const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-cache-'));
process.env.CONFIG_PATH = CONFIG_DIR;

let store;
test.before(async () => {
  // store.js 加载时即捕获 CONFIG_DIR，须先设好 CONFIG_PATH 再导入
  store = await import('../store.js');
});

function writeRaw(file, obj) {
  fs.writeFileSync(path.join(CONFIG_DIR, file), JSON.stringify(obj, null, 2));
}

test.beforeEach(() => { store.cacheClear(); });

test('CACHE_ROOMS_TTL>0：写入后读取命中缓存，磁盘外部变更在 TTL 内不可见', () => {
  process.env.CACHE_ROOMS_TTL = '5';
  store.writeJSON('rooms.json', [{ id: 'a' }]);
  assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'a' }]);
  writeRaw('rooms.json', [{ id: 'b' }]); // 绕过缓存直接改磁盘
  assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'a' }]); // 仍在 TTL 内命中旧缓存
  store.cacheClear();
  assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'b' }]);
});

test('CACHE_ROOMS_TTL=0：关闭缓存，磁盘变更立即可见', () => {
  process.env.CACHE_ROOMS_TTL = '0';
  store.writeJSON('rooms.json', [{ id: 'a' }]);
  assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'a' }]);
  writeRaw('rooms.json', [{ id: 'c' }]);
  assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'c' }]);
});

test('writeJSON 立即失效缓存，更新对后续读取可见', () => {
  process.env.CACHE_ROOMS_TTL = '5';
  store.writeJSON('rooms.json', [{ id: 'a' }]);
  store.readJSON('rooms.json'); // 填充缓存
  store.writeJSON('rooms.json', [{ id: 'z' }]); // 失效
  assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'z' }]);
});

test('CACHE_RUNTIME_TTL>0：运行时状态同样被缓存且写入失效', () => {
  process.env.CACHE_RUNTIME_TTL = '5';
  store.writeRuntimeJSON('status', { live: true });
  assert.deepEqual(store.readRuntimeJSON('status'), { live: true });
  fs.writeFileSync(path.join(CONFIG_DIR, 'runtime', 'status.json'), JSON.stringify({ live: false }));
  assert.deepEqual(store.readRuntimeJSON('status'), { live: true }); // 命中缓存
  store.cacheClear();
  assert.deepEqual(store.readRuntimeJSON('status'), { live: false });
});

test('MemoryCacheBackend: put/peek/del/clear/close 生命周期', () => {
  const c = new MemoryCacheBackend();
  assert.equal(c.peek('k'), CACHE_MISS);
  c.put('k', 'v', 5000);
  assert.equal(c.peek('k'), 'v');
  c.del('k');
  assert.equal(c.peek('k'), CACHE_MISS);
  c.put('k2', 'v2', 5000);
  c.clear();
  assert.equal(c.peek('k2'), CACHE_MISS);
  c.put('k3', 'v3', 5000);
  c.close();
  assert.equal(c.peek('k3'), CACHE_MISS);
});

test('MemoryCacheBackend: put ttl<=0 不存储', () => {
  const c = new MemoryCacheBackend();
  c.put('k', 'v', 0);
  assert.equal(c.peek('k'), CACHE_MISS);
  c.put('k', 'v', -1);
  assert.equal(c.peek('k'), CACHE_MISS);
});

test('RedisCacheBackend: 无 REDIS_URL 走 L1 内存', () => {
  const c = new RedisCacheBackend();
  assert.equal(c.peek('r'), CACHE_MISS);
  c.put('r', 'v', 5000);
  assert.equal(c.peek('r'), 'v');
  c.del('r');
  assert.equal(c.peek('r'), CACHE_MISS);
  c.put('r2', 'v2', 5000);
  c.clear();
  assert.equal(c.peek('r2'), CACHE_MISS);
  c.close();
});

test('getCacheBackend: 默认 memory 返回 MemoryCacheBackend 实例', () => {
  const b = getCacheBackend();
  assert.ok(b instanceof MemoryCacheBackend);
});
