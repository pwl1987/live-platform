// 鉴权管理单测：覆盖 token 强度校验、弱 token 检测/清理、白名单/Token 模式校验、启动安全自检。
// 6-1 隔离：动态 import 前设置隔离 CONFIG_PATH，避免写入真实 config/。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-auth-ut-'));
process.env.CONFIG_PATH = dir;
process.env.HOST_CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';
process.env.TOKEN_MIN_LEN = '8'; // 降低阈值便于构造测试 token

let authManager, detectWeakTokens, isTokenAcceptable, purgeWeakTokens, enforceWeakTokens, migrateTokensToHash, writeJSON;
let store, readJSON, ensureStore, createCrudStore, cacheClear, initStore, resetStore,
  readRuntimeJSON, writeRuntimeJSON, deleteRuntimeJSON, closeStore, listKvKeys, getSqlitePragmas, getDriver;
before(async () => {
  store = await import('../store.js');
  writeJSON = store.writeJSON;
  readJSON = store.readJSON;
  ensureStore = store.ensureStore;
  createCrudStore = store.createCrudStore;
  cacheClear = store.cacheClear;
  initStore = store.initStore;
  resetStore = store.resetStore;
  readRuntimeJSON = store.readRuntimeJSON;
  writeRuntimeJSON = store.writeRuntimeJSON;
  deleteRuntimeJSON = store.deleteRuntimeJSON;
  closeStore = store.closeStore;
  listKvKeys = store.listKvKeys;
  getSqlitePragmas = store.getSqlitePragmas;
  getDriver = store.getDriver;
  const m = await import('../auth-manager.js');
  authManager = m.auth;
  detectWeakTokens = m.detectWeakTokens;
  isTokenAcceptable = m.isTokenAcceptable;
  purgeWeakTokens = m.purgeWeakTokens;
  enforceWeakTokens = m.enforceWeakTokens;
  migrateTokensToHash = m.migrateTokensToHash;
});

function hashOf(t) { return createHash('sha256').update(String(t)).digest('hex'); }

test('detectWeakTokens 命中默认弱 token', () => {
  const cfg = { tokens: ['goodtoken', 'testtoken123', 'token123'] };
  const hit = detectWeakTokens(cfg).sort();
  assert.deepEqual(hit, ['testtoken123', 'token123']);
});

test('detectWeakTokens 无弱 token 返回空', () => {
  assert.deepEqual(detectWeakTokens({ tokens: ['abc', 'xyz'] }), []);
  assert.deepEqual(detectWeakTokens({}), []);
  assert.deepEqual(detectWeakTokens({ tokens: null }), []);
});

test('isTokenAcceptable 拒绝弱/短/低熵 token，接受正常 token', () => {
  assert.equal(isTokenAcceptable('testtoken123'), false); // 默认弱 token
  assert.equal(isTokenAcceptable('short'), false);          // 长度 < 8
  assert.equal(isTokenAcceptable('aaaaaaaa'), false);       // 全相同字符
  assert.equal(isTokenAcceptable('goodLongToken99'), true); // 正常
});

test('migrateTokensToHash 将明文 token 迁移为哈希', () => {
  writeJSON('whitelist.json', { tokens: ['plaintextToken99'] });
  migrateTokensToHash();
  const cfg = authManager.getConfig();
  assert.ok(/^[a-f0-9]{64}$/.test(cfg.tokens[0]), '明文应迁移为 sha256 哈希');
  assert.notEqual(cfg.tokens[0], 'plaintextToken99');
});

test('auth.getConfig 返回白名单配置（默认 off）', () => {
  writeJSON('whitelist.json', { publishAuthMode: 'off', playAuthMode: 'off', tokens: [] });
  const cfg = authManager.getConfig();
  assert.equal(cfg.publishAuthMode, 'off');
  assert.equal(cfg.playAuthMode, 'off');
});

test('auth.update 正常更新配置', () => {
  const next = authManager.update({ publishAuthMode: 'whitelist', publishIps: ['10.0.0.1'] });
  assert.equal(next.publishAuthMode, 'whitelist');
  assert.deepEqual(next.publishIps, ['10.0.0.1']);
});

test('auth.update 拒绝低熵/默认 token（WEAK_TOKEN）', () => {
  assert.throws(
    () => authManager.update({ tokens: ['testtoken123'] }),
    (err) => err.code === 'WEAK_TOKEN',
  );
});

test('auth.update 写入 token 自动哈希落盘', () => {
  authManager.update({ tokens: ['plainTextToken99'] });
  const cfg = authManager.getConfig();
  assert.ok(/^[a-f0-9]{64}$/.test(cfg.tokens[0]), '落盘应为哈希');
});

test('auth.checkPublish off 模式直接放行', () => {
  writeJSON('whitelist.json', { publishAuthMode: 'off', tokens: [] });
  assert.equal(authManager.checkPublish({ ip: '1.2.3.4', param: '' }).code, 0);
});

test('auth.checkPublish whitelist 模式 IP/CIDR 匹配与拒绝', () => {
  writeJSON('whitelist.json', { publishAuthMode: 'whitelist', publishIps: ['10.0.0.1', '192.168.0.0/16'], tokens: [] });
  assert.equal(authManager.checkPublish({ ip: '10.0.0.1', param: '' }).code, 0);
  assert.equal(authManager.checkPublish({ ip: '192.168.5.5', param: '' }).code, 0, 'CIDR 匹配');
  assert.equal(authManager.checkPublish({ ip: '9.9.9.9', param: '' }).code, -1, 'IP 不在白名单');
});

test('auth.checkPublish token 模式校验', () => {
  const tok = 'secretToken99';
  writeJSON('whitelist.json', { publishAuthMode: 'token', tokens: [hashOf(tok)] });
  assert.equal(authManager.checkPublish({ ip: 'x', param: `token=${tok}` }).code, 0);
  assert.equal(authManager.checkPublish({ ip: 'x', param: 'token=wrong' }).code, -1);
});

test('auth.checkPlay off 模式直接放行', () => {
  writeJSON('whitelist.json', { playAuthMode: 'off', tokens: [] });
  assert.equal(authManager.checkPlay({ ip: '1.2.3.4', param: '' }).code, 0);
});

test('auth.checkPlay whitelist 模式 IP 匹配与拒绝', () => {
  writeJSON('whitelist.json', { playAuthMode: 'whitelist', playIps: ['10.0.0.2'], tokens: [] });
  assert.equal(authManager.checkPlay({ ip: '10.0.0.2', param: '' }).code, 0);
  assert.equal(authManager.checkPlay({ ip: '9.9.9.9', param: '' }).code, -1);
});

test('auth.checkPlay token 模式校验', () => {
  const tok = 'playToken99';
  writeJSON('whitelist.json', { playAuthMode: 'token', tokens: [hashOf(tok)] });
  assert.equal(authManager.checkPlay({ ip: 'x', param: `token=${tok}` }).code, 0);
  assert.equal(authManager.checkPlay({ ip: 'x', param: 'token=wrong' }).code, -1);
});

test('enforceWeakTokens 无弱 token 返回 ok', () => {
  writeJSON('whitelist.json', { tokens: ['goodLongToken99'] });
  const r = enforceWeakTokens();
  assert.equal(r.weak.length, 0);
  assert.equal(r.action, 'ok');
});

test('enforceWeakTokens 默认 fail-fast 返回 fail', () => {
  const prev = process.env.ENV_MODE;
  delete process.env.ENV_MODE;
  writeJSON('whitelist.json', { tokens: ['testtoken123'] });
  try {
    const r = enforceWeakTokens();
    assert.deepEqual(r.weak, ['testtoken123']);
    assert.equal(r.action, 'fail');
  } finally {
    if (prev === undefined) delete process.env.ENV_MODE; else process.env.ENV_MODE = prev;
  }
});

test('enforceWeakTokens dev 模式清理弱 token（purged）', () => {
  const prev = process.env.ENV_MODE;
  process.env.ENV_MODE = 'development';
  writeJSON('whitelist.json', { tokens: ['testtoken123', 'goodLongToken99'] });
  try {
    const r = enforceWeakTokens();
    assert.equal(r.action, 'purged');
    const cfg = authManager.getConfig();
    assert.ok(!cfg.tokens.includes('testtoken123'), '弱 token 应被清理');
  } finally {
    if (prev === undefined) delete process.env.ENV_MODE; else process.env.ENV_MODE = prev;
  }
});

test('purgeWeakTokens 移除弱 token 并写回', () => {
  writeJSON('whitelist.json', { tokens: ['testtoken123', 'goodLongToken99'] });
  const removed = purgeWeakTokens();
  assert.deepEqual(removed, ['testtoken123']);
  const cfg = authManager.getConfig();
  assert.ok(!cfg.tokens.includes('testtoken123'));
  assert.ok(cfg.tokens.includes('goodLongToken99'));
});

// ===== store 门面补充覆盖（auth-manager 进程是 store.js 在 all files 聚合中的「胜出」加载者，
// 故将门面用例集中于此以推高 store.js 覆盖率；6-1 隔离沿用本文件已设的 CONFIG_PATH）=====
test('store 门面: getDriver 返回 json 驱动', () => {
  assert.equal(getDriver().name, 'json');
});

test('store 门面: initStore 无 init 方法返回 ok/migrated:0', () => {
  const r = initStore();
  assert.equal(r.ok, true);
  assert.equal(r.migrated, 0);
});

test('store 门面: resetStore 重置后仍能选驱动', () => {
  assert.equal(getDriver().name, 'json');
  resetStore();
  assert.equal(getDriver().name, 'json');
});

test('store 门面: readJSON 命中缓存分支', () => {
  writeJSON('facade-cachehit.json', { v: 1 });
  assert.deepEqual(readJSON('facade-cachehit.json'), { v: 1 });
  assert.deepEqual(readJSON('facade-cachehit.json'), { v: 1 });
});

test('store 门面: readJSON 损坏主文件回退 .bak', () => {
  writeJSON('facade-corrupt.json', { v: 1 });
  writeJSON('facade-corrupt.json', { v: 2 });
  cacheClear();
  fs.writeFileSync(path.join(dir, 'facade-corrupt.json'), '{ bad');
  assert.deepEqual(readJSON('facade-corrupt.json'), { v: 1 });
});

test('store 门面: ensureStore 已存在返回磁盘值', () => {
  ensureStore('facade-ensure.json', { x: 1 });
  assert.deepEqual(ensureStore('facade-ensure.json', { x: 999 }), { x: 1 });
});

test('store 门面: createCrudStore.list 无分页返回完整数组', () => {
  const s = createCrudStore('facade-list-full.json', []);
  s.add({ id: 'a' }); s.add({ id: 'b' }); s.add({ id: 'c' });
  assert.equal(s.list().length, 3);
});

test('store 门面: createCrudStore.list 标准分页', () => {
  const s = createCrudStore('facade-list-page.json', []);
  for (let i = 0; i < 25; i++) s.add({ id: `i${i}` });
  const p1 = s.list({ page: 1, limit: 10 });
  assert.equal(p1.items.length, 10);
  assert.equal(p1.total, 25);
  assert.equal(p1.pages, 3);
  assert.equal(s.list({ page: 2, limit: 10 }).items[0].id, 'i10');
  assert.equal(s.list({ page: 3, limit: 10 }).items.length, 5);
});

test('store 门面: createCrudStore.list limit 硬上限 100', () => {
  const s = createCrudStore('facade-list-limit.json', []);
  for (let i = 0; i < 120; i++) s.add({ id: `x${i}` });
  const r = s.list({ page: 1, limit: 500 });
  assert.equal(r.limit, 100);
  assert.equal(r.items.length, 100);
});

test('store 门面: createCrudStore.list 默认分页大小 50', () => {
  const s = createCrudStore('facade-list-def.json', []);
  for (let i = 0; i < 60; i++) s.add({ id: `d${i}` });
  const r = s.list({ page: 1 });
  assert.equal(r.limit, 50);
});

test('store 门面: createCrudStore.list 非法输入回退默认', () => {
  const s = createCrudStore('facade-list-bad.json', []);
  for (let i = 0; i < 10; i++) s.add({ id: `b${i}` });
  const r = s.list({ page: 'abc', limit: 'NaN' });
  assert.equal(r.page, 1);
  assert.equal(r.limit, 50);
});

test('store 门面: createCrudStore.list 统计 live', () => {
  const s = createCrudStore('facade-list-live.json', []);
  s.add({ id: 'l1', status: 'live' });
  s.add({ id: 'l2', status: 'ready' });
  s.add({ id: 'l3', status: 'live' });
  assert.equal(s.list({ page: 1, limit: 10 }).live, 2);
});

test('store 门面: createCrudStore.get 命中与未命中', () => {
  const s = createCrudStore('facade-get.json', []);
  s.add({ id: 'g1', name: 'x' });
  assert.equal(s.get('g1').name, 'x');
  assert.equal(s.get('missing'), undefined);
});

test('store 门面: createCrudStore.add 缺 id 自动生成', () => {
  const s = createCrudStore('facade-add.json', []);
  const it = s.add({ name: 'no-id' });
  assert.ok(it.id && it.createdAt);
});

test('store 门面: createCrudStore.update 成功与不存在返回 null', () => {
  const s = createCrudStore('facade-upd.json', []);
  s.add({ id: 'u1', name: 'a' });
  assert.equal(s.update('u1', { name: 'b' }).name, 'b');
  assert.equal(s.update('nope', { x: 1 }), null);
});

test('store 门面: createCrudStore.remove 成功返回 true / 不存在返回 false', () => {
  const s = createCrudStore('facade-rm.json', []);
  s.add({ id: 'r1' });
  assert.equal(s.remove('r1'), true);
  assert.equal(s.remove('r1'), false);
});

test('store 门面: runtime JSON 读写删闭环', () => {
  writeRuntimeJSON('facade-rt.json', { k: 'v' });
  assert.deepEqual(readRuntimeJSON('facade-rt.json'), { k: 'v' });
  const removed = deleteRuntimeJSON('facade-rt.json');
  assert.ok(removed === true || removed === undefined);
});

test('store 门面: getSqlitePragmas 在 json 驱动下返回 null', () => {
  assert.equal(getSqlitePragmas(), null);
});

test('store 门面: closeStore / listKvKeys 不抛错', () => {
  assert.doesNotThrow(() => closeStore());
  assert.doesNotThrow(() => listKvKeys());
});

test('store 门面: cacheClear 使 readJSON 回源', () => {
  writeJSON('facade-cc.json', { a: 1 });
  assert.deepEqual(readJSON('facade-cc.json'), { a: 1 });
  cacheClear();
  writeJSON('facade-cc.json', { a: 2 });
  assert.deepEqual(readJSON('facade-cc.json'), { a: 2 });
});
