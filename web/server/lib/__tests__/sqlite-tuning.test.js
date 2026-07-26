import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Story 3-4：SQLite PRAGMA 由调参命名空间驱动（WAL / synchronous / busy_timeout）。
// store.js 在加载时即根据 STORE_DRIVER 决定后端，必须先用 env 再动态导入；
// 每次用不同 query 得到独立模块实例，避免 SQLite 连接单例干扰。
async function loadSqlite(mod, opts) {
  process.env.STORE_DRIVER = 'sqlite';
  process.env.SQLITE_PATH = opts.path;
  process.env.SQLITE_WAL = String(opts.wal);
  process.env.SQLITE_SYNCHRONOUS = opts.sync; // 'NORMAL' | 'FULL'
  process.env.SQLITE_BUSY_TIMEOUT = String(opts.busy);
  const store = await import(`../store.js?${mod}`);
  store.writeJSON('probe.json', { ok: 1 });
  return store.getSqlitePragmas();
}

test('WAL=true + FULL + busy_timeout=3000', async () => {
  const p = await loadSqlite('a', { path: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lp-sql-a-')), 'store.db'), wal: true, sync: 'FULL', busy: 3000 });
  if (!p) return; // 当前环境无 better-sqlite3（或 STORE_DRIVER 非 sqlite），跳过
  assert.equal(p.journal_mode, 'wal');
  assert.equal(p.synchronous, 2); // FULL=2
  assert.equal(p.busy_timeout, 3000);
});

test('WAL=false + NORMAL + busy_timeout=5000', async () => {
  const p = await loadSqlite('b', { path: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lp-sql-b-')), 'store.db'), wal: false, sync: 'NORMAL', busy: 5000 });
  if (!p) return;
  assert.equal(p.journal_mode, 'delete');
  assert.equal(p.synchronous, 1); // NORMAL=1
  assert.equal(p.busy_timeout, 5000);
});
