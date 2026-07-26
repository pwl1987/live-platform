// StoreDriver 实现：SQLite 后端（better-sqlite3）
// 接口与 json-driver.js 完全一致，业务经 store.js 门面调用，切换后端零改动。
// 数据模型：kv_store / runtime_kv 两表存集合（整集合 JSON 一行）；审计走同一连接的 audit_log 表。
// 连接由 sqlite-connection.js 单例提供（store 与 audit 共用，避免多连接锁风险）。
import { createRequire } from 'module';
import * as jsonDriver from './json-driver.js';
import { getTuning } from '../tuning.js';
import { getConnection, closeConnection, verifyIntegrity, recoverFromBackup } from '../sqlite-connection.js';

export const name = 'sqlite';

function db() { return getConnection(); }

function rowToData(row) {
  if (!row) return null;
  try { return JSON.parse(row.data); } catch { return null; }
}

// 兼容历史数据（归属 Story 1.3 旧版迁移兼容，非 scope creep）：早期实现把 key 存为 'rooms'（去掉 .json），
// 这里统一按原文件名（带 .json）存储，读取时同时尝试 'rooms' 与 'rooms.json'，命中旧 key 则一次性迁移到新 key。
function readKey(name) {
  const d = db();
  const row1 = d.prepare('SELECT data FROM kv_store WHERE name=?').get(name);
  if (row1) return row1;
  const legacy = name.endsWith('.json') ? name.slice(0, -5) : `${name}.json`;
  const row2 = d.prepare('SELECT data FROM kv_store WHERE name=?').get(legacy);
  if (row2) {
    d.prepare(`INSERT INTO kv_store (name, data, mtime) VALUES (?, ?, ?)
               ON CONFLICT(name) DO UPDATE SET data=excluded.data, mtime=excluded.mtime`)
      .run(name, row2.data, Date.now());
    d.prepare('DELETE FROM kv_store WHERE name=?').run(legacy);
    return row2;
  }
  return null;
}

export function readJSON(file) { return rowToData(readKey(file)); }
export function writeJSON(file, data) {
  db().prepare(`INSERT INTO kv_store (name, data, mtime) VALUES (?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET data=excluded.data, mtime=excluded.mtime`)
    .run(file, JSON.stringify(data), Date.now());
  return data;
}
export function ensureStore(file, defaultValue) {
  const cur = readJSON(file);
  if (cur == null) { writeJSON(file, defaultValue); return defaultValue; }
  return cur;
}
export function readRuntimeJSON(file) {
  const row = db().prepare('SELECT data FROM runtime_kv WHERE name=?').get(file);
  return rowToData(row);
}
export function writeRuntimeJSON(file, data) {
  db().prepare(`INSERT INTO runtime_kv (name, data, mtime) VALUES (?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET data=excluded.data, mtime=excluded.mtime`)
    .run(file, JSON.stringify(data), Date.now());
  return data;
}
export function deleteRuntimeJSON(file) {
  db().prepare('DELETE FROM runtime_kv WHERE name=?').run(file);
}
export function listKvKeys(table = 'kv_store') {
  return db().prepare(`SELECT name, mtime FROM ${table} ORDER BY name`).all();
}
export function closeStore() { closeConnection(); }

// 测试/运维可见的当前连接 PRAGMA 设置
export function getPragmas() {
  const c = getTuning().cache;
  const d = db();
  const row = (p) => d.prepare(`PRAGMA ${p}`).get();
  const jm = row('journal_mode');
  const sy = row('synchronous');
  const bt = row('busy_timeout');
  return {
    journal_mode: jm ? jm.journal_mode : (c.SQLITE_WAL ? 'wal' : 'delete'),
    synchronous: sy ? sy.synchronous : c.SQLITE_SYNCHRONOUS,
    busy_timeout: bt ? (bt.busy_timeout ?? bt.timeout) : c.SQLITE_BUSY_TIMEOUT,
  };
}

// ===== 审计（同一连接，关系表 audit_log；S2 换 MySQL/PG 时随 driver 实现）=====
const MAX_ROWS = 10000; // 最多保留 1 万条

export function logAudit({ user, role, ip, method, path, body, status, duration, ua }) {
  const d = db();
  d.prepare(`INSERT INTO audit_log (ts, user, role, ip, method, path, body, status, duration, ua)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(Date.now(), user || null, role || null, ip || null, method, path,
      body ? JSON.stringify(body).slice(0, 2000) : null, status, duration, (ua || '').slice(0, 200));
  const cnt = d.prepare('SELECT COUNT(*) as c FROM audit_log').get().c;
  if (cnt > MAX_ROWS) {
    d.prepare('DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log ORDER BY id ASC LIMIT ?)')
      .run(cnt - MAX_ROWS);
  }
}

export function listAudit({ limit = 100, offset = 0, user, method, path, ip, from, to } = {}) {
  const d = db();
  const where = [];
  const params = [];
  if (user) { where.push('user LIKE ?'); params.push(`%${user}%`); }
  if (method) { where.push('method = ?'); params.push(method); }
  if (path) { where.push('path LIKE ?'); params.push(`%${path}%`); }
  if (ip) { where.push('ip = ?'); params.push(ip); }
  if (from) { where.push('ts >= ?'); params.push(Number(from)); }
  if (to) { where.push('ts <= ?'); params.push(Number(to)); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = d.prepare(`SELECT COUNT(*) as c FROM audit_log ${whereSql}`).get(...params).c;
  const rows = d.prepare(`SELECT * FROM audit_log ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { rows, total, available: true };
}

export function clearAudit({ before } = {}) {
  const d = db();
  const r = d.prepare('DELETE FROM audit_log WHERE ts < ?').run(before || Date.now() - 30 * 24 * 3600 * 1000);
  return r.changes;
}

// ===== Story 1.3 启动自检：完整性校验 + .bak 回退 + 旧版 JSON 自动迁移 =====
// 幂等：仅当 SQLite 中缺失对应 key 时才从 JSON 补入，已存在则跳过（不会用陈旧 JSON 覆盖线上数据）。
// 原 JSON 文件保留作备份，不删除。
export function init() {
  let migrated = 0;
  if (!verifyIntegrity()) {
    console.warn('[sqlite-driver] 启动完整性校验失败，尝试从 .bak 恢复');
    const recovered = recoverFromBackup();
    if (!verifyIntegrity()) {
      throw new Error('[sqlite-driver] SQLite 完整性校验失败且无法从 .bak 恢复，请人工介入或替换数据库文件');
    }
    if (recovered) console.log('[sqlite-driver] 已从 .bak 恢复数据库');
  }
  const files = jsonDriver.scanJsonFiles();
  for (const f of files.config) {
    if (readJSON(f) == null) {
      const data = jsonDriver.readFileRaw(f);
      if (data !== undefined) { writeJSON(f, data); migrated++; }
    }
  }
  for (const f of files.runtime) {
    if (readRuntimeJSON(f) == null) {
      const data = jsonDriver.readRuntimeRaw(f);
      if (data !== undefined) { writeRuntimeJSON(f, data); migrated++; }
    }
  }
  if (migrated) console.log(`[sqlite-driver] 已从旧 JSON 迁移 ${migrated} 个集合到 SQLite（原文件保留为备份）`);
  return { ok: true, migrated };
}
