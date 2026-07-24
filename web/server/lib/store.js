// 存储层 facade：根据 STORE_DRIVER 选择 JSON 或 SQLite
// 业务代码无需修改，切换后端只需改 .env STORE_DRIVER
//   json    : ./config/*.json（原子写 + .bak 自动备份）—— 默认
//   sqlite  : /app/data/store.db（Node 24 原生 node:sqlite，WAL 模式）
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const CONFIG_DIR = process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
const STORE_DRIVER = (process.env.STORE_DRIVER || 'json').toLowerCase();
const SQLITE_PATH = process.env.SQLITE_PATH || '/app/data/store.db';

// 标记当前驱动是否实际就绪（避免每次 try/catch）
let _driverReady = null;
function driverReady() {
  if (_driverReady !== null) return _driverReady;
  if (STORE_DRIVER === 'json') { _driverReady = true; return true; }
  // 探测 sqlite 是否可用
  try {
    const req = createRequire(import.meta.url);
    req('node:sqlite');
    _driverReady = true;
  } catch (e) {
    console.warn(`[store] sqlite 不可用 (${e.message.slice(0, 80)})，自动回退到 json`);
    _driverReady = false;
  }
  return _driverReady;
}

// ============ JSON 实现 ============
function writeJSONLocal(file, data) {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const fp = path.join(CONFIG_DIR, file);
  const tmp = `${fp}.tmp`;
  const bak = `${fp}.bak`;
  const json = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmp, json);
  if (fs.existsSync(fp)) { try { fs.copyFileSync(fp, bak); } catch { } }
  fs.renameSync(tmp, fp);
  return data;
}
function readJSONLocal(file) {
  const fp = path.join(CONFIG_DIR, file);
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf-8'));
  } catch (e) {
    const bak = `${fp}.bak`;
    if (fs.existsSync(bak)) {
      console.warn(`[store] ${file} 主文件损坏，回退 .bak`);
      try {
        const data = JSON.parse(fs.readFileSync(bak, 'utf-8'));
        fs.writeFileSync(fp, JSON.stringify(data, null, 2));
        return data;
      } catch { }
    }
    throw e;
  }
}
function runtimeDir() {
  const d = path.join(CONFIG_DIR, 'runtime');
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}
function readRuntimeJSONLocal(file) {
  const fp = path.join(runtimeDir(), `${file}.json`);
  if (!fs.existsSync(fp)) return null;
  try { return JSON.parse(fs.readFileSync(fp, 'utf-8')); } catch { return null; }
}
function writeRuntimeJSONLocal(file, data) {
  const fp = path.join(runtimeDir(), `${file}.json`);
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, fp);
  return data;
}
function deleteRuntimeJSONLocal(file) {
  const fp = path.join(runtimeDir(), `${file}.json`);
  if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch { }
}

// ============ SQLite 实现 ============
let _db = null;
function sqliteDb() {
  if (_db) return _db;
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite');
  const dir = path.dirname(SQLITE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  _db = new DatabaseSync(SQLITE_PATH);
  _db.exec('PRAGMA journal_mode = WAL');
  _db.exec('PRAGMA synchronous = NORMAL');
  _db.exec(`CREATE TABLE IF NOT EXISTS kv_store (
    name TEXT PRIMARY KEY, data TEXT NOT NULL, mtime INTEGER NOT NULL
  )`);
  _db.exec(`CREATE TABLE IF NOT EXISTS runtime_kv (
    name TEXT PRIMARY KEY, data TEXT NOT NULL, mtime INTEGER NOT NULL
  )`);
  console.log(`[store] SQLite ready: ${SQLITE_PATH}`);
  return _db;
}

// 归一化 key：JSON 模式下用 xxx.json；SQLite 模式下用 xxx（去掉后缀）
// 这样 createCrudStore('rooms.json', []) 在两种模式下都能用
function normKey(file) {
  if (STORE_DRIVER === 'sqlite' && file.endsWith('.json')) return file.slice(0, -5);
  return file;
}

// SQLite 读时同时尝试 xxx 和 xxx.json（兼容历史数据）
function readSQLiteKey(name) {
  const stmt = sqliteDb().prepare('SELECT data FROM kv_store WHERE name=?');
  const row1 = stmt.get(name);
  if (row1) return row1;
  const row2 = stmt.get(`${name}.json`);
  if (row2) {
    // 把旧 key 迁移到新 key（一次性）
    sqliteDb().prepare(`INSERT INTO kv_store (name, data, mtime) VALUES (?, ?, ?)
                        ON CONFLICT(name) DO UPDATE SET data=excluded.data, mtime=excluded.mtime`)
      .run(name, row2.data, Date.now());
    sqliteDb().prepare('DELETE FROM kv_store WHERE name=?').run(`${name}.json`);
    return row2;
  }
  return null;
}

// ============ Dispatch（透明选择）============
const useSqlite = STORE_DRIVER === 'sqlite' && driverReady();

if (useSqlite) console.log(`[store] driver=sqlite path=${SQLITE_PATH}`);
else console.log(`[store] driver=json dir=${CONFIG_DIR}`);

export function writeJSON(file, data) {
  if (useSqlite) {
    const d = sqliteDb();
    d.prepare(`INSERT INTO kv_store (name, data, mtime) VALUES (?, ?, ?)
               ON CONFLICT(name) DO UPDATE SET data=excluded.data, mtime=excluded.mtime`)
      .run(normKey(file), JSON.stringify(data), Date.now());
    return data;
  }
  return writeJSONLocal(file, data);
}
export function readJSON(file) {
  if (useSqlite) {
    const row = readSQLiteKey(normKey(file));
    if (!row) return undefined;
    try { return JSON.parse(row.data); } catch { return null; }
  }
  return readJSONLocal(file);
}
export function ensureStore(file, defaultValue) {
  if (useSqlite) {
    const cur = readJSON(file);
    if (cur == null) { writeJSON(file, defaultValue); return defaultValue; }
    return cur;
  }
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const fp = path.join(CONFIG_DIR, file);
  if (!fs.existsSync(fp)) { writeJSONLocal(file, defaultValue); return defaultValue; }
  return readJSONLocal(file);
}
export function createCrudStore(file, initial = []) {
  ensureStore(file, initial);
  const readArr = () => {
    const v = readJSON(file);
    return Array.isArray(v) ? v : [];
  };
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
export function readRuntimeJSON(file) {
  if (useSqlite) {
    const row = sqliteDb().prepare('SELECT data FROM runtime_kv WHERE name=?').get(file);
    if (!row) return null;
    try { return JSON.parse(row.data); } catch { return null; }
  }
  return readRuntimeJSONLocal(file);
}
export function writeRuntimeJSON(file, data) {
  if (useSqlite) {
    sqliteDb().prepare(`INSERT INTO runtime_kv (name, data, mtime) VALUES (?, ?, ?)
                        ON CONFLICT(name) DO UPDATE SET data=excluded.data, mtime=excluded.mtime`)
      .run(file, JSON.stringify(data), Date.now());
    return data;
  }
  return writeRuntimeJSONLocal(file, data);
}
export function deleteRuntimeJSON(file) {
  if (useSqlite) {
    sqliteDb().prepare('DELETE FROM runtime_kv WHERE name=?').run(file);
    return;
  }
  deleteRuntimeJSONLocal(file);
}
export function closeStore() {
  if (_db) { try { _db.close(); _db = null; } catch { } }
}
export function listKvKeys(table = 'kv_store') {
  if (useSqlite) return sqliteDb().prepare(`SELECT name, mtime FROM ${table} ORDER BY name`).all();
  const dir = table === 'kv_store' ? CONFIG_DIR : path.join(CONFIG_DIR, 'runtime');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return { name: f.replace(/\.json$/, ''), mtime: st.mtimeMs };
  });
}

export const storeDriver = useSqlite ? 'sqlite' : 'json';