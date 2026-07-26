// SQLite 连接管理（better-sqlite3）
// 关键设计：按数据库文件路径维护单连接（better-sqlite3 官方建议“每库一连接”，避免多连接锁风险）。
// 生产环境仅一个 STORE_DRIVER / SQLITE_PATH，故实际就是一个连接；多路径仅出现在测试中。
// store 与 audit 共用同一文件路径的连接，PRAGMA 与建表（kv_store / runtime_kv / audit_log）集中在此。
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { getTuning } from './tuning.js';

const _connections = new Map(); // DB_PATH -> Database 实例

export function getConnection() {
  const DB_PATH = process.env.SQLITE_PATH || '/app/data/store.db';
  const existing = _connections.get(DB_PATH);
  if (existing) return existing;

  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3');
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const db = new Database(DB_PATH);
  const c = getTuning().cache;
  // Story 3-4：PRAGMA 由调参命名空间驱动，支持 WAL / 同步级别 / busy_timeout 调优
  db.pragma(`journal_mode = ${c.SQLITE_WAL ? 'WAL' : 'DELETE'}`); // 写性能 + 抗崩溃
  db.pragma(`synchronous = ${c.SQLITE_SYNCHRONOUS}`);             // OFF/NORMAL/FULL
  db.pragma(`busy_timeout = ${c.SQLITE_BUSY_TIMEOUT}`);           // 并发写等待(ms)
  db.exec(`CREATE TABLE IF NOT EXISTS kv_store (
    name  TEXT PRIMARY KEY,
    data  TEXT NOT NULL,
    mtime INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_kv (
    name  TEXT PRIMARY KEY,
    data  TEXT NOT NULL,
    mtime INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS audit_log (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts      INTEGER NOT NULL,
    user    TEXT, role TEXT, ip TEXT,
    method  TEXT, path TEXT, body TEXT,
    status  INTEGER, duration INTEGER, ua TEXT
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC)');
  console.log(`[sqlite] connection ready: ${DB_PATH} mode=${c.SQLITE_WAL ? 'WAL' : 'DELETE'} sync=${c.SQLITE_SYNCHRONOUS} busy=${c.SQLITE_BUSY_TIMEOUT}`);
  _connections.set(DB_PATH, db);
  return db;
}

export function closeConnection() {
  for (const [p, db] of _connections) {
    try { db.close(); } catch { }
    _connections.delete(p);
  }
}

// ===== Story 1.3 启动完整性校验 + .bak 回退 =====
// 返回 true 表示数据库页完整（PRAGMA integrity_check 通过）
export function verifyIntegrity() {
  const db = getConnection();
  try {
    const res = db.prepare('PRAGMA integrity_check(1)').get();
    const v = res && (res.integrity_check || res['integrity_check']);
    return v === 'ok';
  } catch (e) {
    console.warn(`[sqlite] integrity_check 执行异常: ${e.message.slice(0, 80)}`);
    return false;
  }
}

// 从 ${DB_PATH}.bak 完整快照恢复：关闭缓存连接、丢弃可能损坏/不一致的 WAL/SHM 残留、用备份覆盖、重新打开。
// 设计说明（澄清 spec「回退 .bak/WAL」语义）：.bak 是启动期/定时生成的完整库快照；损坏库遗留的 WAL/SHM 与主库页可能不一致，
// 若保留会在重开时把不一致事务应用回已恢复的库，导致二次损坏。故恢复时先清 WAL/SHM 再从 .bak 干净重建（符合 SQLite 恢复最佳实践）。
// 无 .bak 时返回 false（调用方应 fail-fast）。
export function recoverFromBackup() {
  const DB_PATH = process.env.SQLITE_PATH || '/app/data/store.db';
  const bak = `${DB_PATH}.bak`;
  if (!fs.existsSync(bak)) return false;
  const existing = _connections.get(DB_PATH);
  if (existing) {
    try { existing.close(); } catch { /* noop */ }
    _connections.delete(DB_PATH);
  }
  // 丢弃可能损坏的 WAL/SHM 残留，直接从 .bak 干净重建
  for (const ext of ['-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + ext); } catch { /* noop */ }
  }
  fs.copyFileSync(bak, DB_PATH);
  getConnection(); // 重新打开并执行建表/PRAGMA
  return true;
}
