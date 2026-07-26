// Story 1.3 验证：SQLite 启动完整性校验 + .bak 回退 + 旧版 JSON 自动迁移
// 仅 import 一次 store.js（单实例），场景之间用 store.resetStore() 清空缓存/连接/驱动选择，
// 避免多实例下模块级单例（缓存、连接 map）跨场景串扰。env 切换后由 resetStore 重新选择驱动。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as store from '../store.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lp-store-'));
}

test('Story 1.3 存储迁移 / 完整性', async () => {
  // 1) json 后端：init 无操作、不迁移、不报错
  {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'rooms.json'), JSON.stringify([{ id: 'r1' }]));
    process.env.CONFIG_PATH = dir;
    process.env.STORE_DRIVER = 'json';
    store.resetStore();
    const r = store.initStore();
    assert.equal(store.getDriver().name, 'json');
    assert.equal(r.ok, true);
    assert.equal(r.migrated, 0);
  }

  // 2) sqlite 后端：旧 JSON（含 runtime）自动迁移 + 幂等 + 原文件保留
  {
    const cfg = tmpDir();
    const dbDir = tmpDir();
    fs.writeFileSync(path.join(cfg, 'rooms.json'), JSON.stringify([{ id: 'r1', name: 'A' }]));
    fs.writeFileSync(path.join(cfg, 'whitelist.json'), JSON.stringify(['8.8.8.8']));
    fs.mkdirSync(path.join(cfg, 'runtime'));
    fs.writeFileSync(path.join(cfg, 'runtime', 'r1-state.json'), JSON.stringify({ status: 'live' }));

    process.env.CONFIG_PATH = cfg;
    process.env.SQLITE_PATH = path.join(dbDir, 'store.db');
    process.env.STORE_DRIVER = 'sqlite';
    store.resetStore();

    const r = store.initStore();
    assert.equal(store.getDriver().name, 'sqlite');
    assert.equal(r.ok, true);
    assert.ok(r.migrated >= 3, `应迁移 rooms+whitelist+runtime，实际 ${r.migrated}`);

    const r2 = store.initStore(); // 幂等
    assert.equal(r2.migrated, 0, '幂等：已有数据不重复迁移');

    assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'r1', name: 'A' }]);
    assert.deepEqual(store.readJSON('whitelist.json'), ['8.8.8.8']);
    assert.deepEqual(store.readRuntimeJSON('r1-state'), { status: 'live' });
    assert.ok(fs.existsSync(path.join(cfg, 'rooms.json')));
    assert.ok(fs.existsSync(path.join(cfg, 'runtime', 'r1-state.json')));
  }

  // 3) 安全敏感文件排除：password.json / session-secret.json 不进 SQLite
  {
    const cfg = tmpDir();
    const dbDir = tmpDir();
    fs.writeFileSync(path.join(cfg, 'password.json'), JSON.stringify({ hash: 'secret' }));
    fs.writeFileSync(path.join(cfg, 'session-secret.json'), JSON.stringify({ secret: 'abc' }));
    fs.writeFileSync(path.join(cfg, 'rooms.json'), JSON.stringify([{ id: 'r2' }]));

    process.env.CONFIG_PATH = cfg;
    process.env.SQLITE_PATH = path.join(dbDir, 'store.db');
    process.env.STORE_DRIVER = 'sqlite';
    store.resetStore();

    store.initStore();
    assert.equal(store.readJSON('password.json'), null, 'password.json 不应被迁移进 SQLite');
    assert.equal(store.readJSON('session-secret.json'), null, 'session-secret.json 不应被迁移进 SQLite');
    assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'r2' }]);
  }

  // 4) 损坏库从 .bak 恢复后仍能读出迁移数据
  {
    const cfg = tmpDir();
    const dbDir = tmpDir();
    const dbPath = path.join(dbDir, 'store.db');
    fs.writeFileSync(path.join(cfg, 'rooms.json'), JSON.stringify([{ id: 'x' }]));

    process.env.CONFIG_PATH = cfg;
    process.env.SQLITE_PATH = dbPath;
    process.env.STORE_DRIVER = 'sqlite';
    store.resetStore();

    store.initStore();
    assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'x' }]);

    fs.copyFileSync(dbPath, `${dbPath}.bak`); // 制造有效 .bak

    // 损坏主库（翻转中部字节，保留 16 字节头，使 better-sqlite3 能打开但完整性校验失败）
    const buf = fs.readFileSync(dbPath);
    const mid = Math.floor(buf.length / 2);
    buf[mid] ^= 0xff;
    fs.writeFileSync(dbPath, buf);

    store.resetStore(); // 丢弃已打开（损坏）的连接，强制重新打开
    const r = store.initStore();
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(dbPath), '恢复后主库文件存在');
    assert.deepEqual(store.readJSON('rooms.json'), [{ id: 'x' }], '恢复后数据可读');
  }
});
