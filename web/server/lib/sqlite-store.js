// SQLite 存储后端（使用 Node 24 原生 node:sqlite）
// 数据模型：每张业务表对应一个 JSON 文件，用单个 kv_store 表存所有集合
// 适合中小规模（< 10 万条/集合）；超过建议改用 better-sqlite3 或 PostgreSQL
import fs from 'fs';
import path from 'path';

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (e) {
  // Node < 22.5 或未开启 --experimental-sqlite
  try {
    ({ DatabaseSync } = await import('node:sqlite').then((m) => m));
  } catch {
    throw new Error('当前 Node 版本不支持 node:sqlite，需要 Node 22.5+ 且开启 --experimental-sqlite 或使用 Node 24 LTS');
  }
}

const DB_PATH = process.env.SQLITE_PATH || '/app/data/store.db';

let _db = null;
function db() {
  if (_db) return _db;
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  _db = new DatabaseSync(DB_PATH);
  _db.exec('PRAGMA journal_mode = WAL');        // 写性能 + 抗崩溃
  _db.exec('PRAGMA synchronous = NORMAL');       // 折中安全/性能
  _db.exec('PRAGMA foreign_keys = ON');
  _db.exec(`
    CREATE TABLE IF NOT EXISTS kv_store (
      name  TEXT PRIMARY KEY,
      data  TEXT NOT NULL,
      mtime INTEGER NOT NULL
    )
  `);
  _db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_kv (
      name  TEXT PRIMARY KEY,
      data  TEXT NOT NULL,
      mtime INTEGER NOT NULL
    )
  `);
  console.log(`[sqlite] init db: ${DB_PATH}`);
  return _db;
}

function rowToData(row) {
  if (!row) return null;
  try { return JSON.parse(row.data); }
  catch { return null; }
}

export function readJSON(file) {
  const row = db().prepare('SELECT data FROM kv_store WHERE name = ?').get(file);
  return rowToData(row);
}

export function writeJSON(file, data) {
  const json = JSON.stringify(data);
  const mtime = Date.now();
  // UPSERT
  db().prepare(
    'INSERT INTO kv_store (name, data, mtime) VALUES (?, ?, ?) ' +
    'ON CONFLICT(name) DO UPDATE SET data = excluded.data, mtime = excluded.mtime'
  ).run(file, json, mtime);
  return data;
}

export function ensureStore(file, defaultValue) {
  const cur = readJSON(file);
  if (cur == null) {
    writeJSON(file, defaultValue);
    return defaultValue;
  }
  return cur;
}

// runtime 命名空间
export function readRuntimeJSON(file) {
  const row = db().prepare('SELECT data FROM runtime_kv WHERE name = ?').get(file);
  return rowToData(row);
}

export function writeRuntimeJSON(file, data) {
  const json = JSON.stringify(data);
  const mtime = Date.now();
  db().prepare(
    'INSERT INTO runtime_kv (name, data, mtime) VALUES (?, ?, ?) ' +
    'ON CONFLICT(name) DO UPDATE SET data = excluded.data, mtime = excluded.mtime'
  ).run(file, json, mtime);
  return data;
}

export function deleteRuntimeJSON(file) {
  db().prepare('DELETE FROM runtime_kv WHERE name = ?').run(file);
}

// CRUD 工厂：与 JSON 版本 API 完全兼容
export function createCrudStore(file, initial = []) {
  ensureStore(file, initial);
  function readArr() {
    const v = readJSON(file);
    return Array.isArray(v) ? v : [];
  }
  return {
    list: () => readArr(),
    get: (id) => readArr().find((x) => x.id === id),
    add: (item) => {
      const arr = readArr();
      const newItem = { id: item.id || `${Date.now()}`, createdAt: new Date().toISOString(), ...item };
      arr.push(newItem);
      writeJSON(file, arr);
      return newItem;
    },
    update: (id, patch) => {
      const arr = readArr();
      const idx = arr.findIndex((x) => x.id === id);
      if (idx === -1) return null;
      arr[idx] = { ...arr[idx], ...patch, id, updatedAt: new Date().toISOString() };
      writeJSON(file, arr);
      return arr[idx];
    },
    remove: (id) => {
      const arr = readArr();
      const next = arr.filter((x) => x.id !== id);
      writeJSON(file, next);
      return arr.length !== next.length;
    },
  };
}

// 关闭连接（用于 graceful shutdown）
export function closeStore() {
  if (_db) { try { _db.close(); _db = null; } catch { } }
}

// 列出所有 key（用于迁移/调试）
export function listKeys(table = 'kv_store') {
  return db().prepare(`SELECT name, mtime FROM ${table} ORDER BY name`).all();
}