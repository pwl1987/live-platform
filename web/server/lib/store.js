// 存储层 facade：根据 STORE_DRIVER 选择 JSON 或 SQLite
// 业务代码无需修改，切换后端只需改 .env STORE_DRIVER
//   json    : ./config/*.json（原子写 + .bak 自动备份）—— 默认
//   sqlite  : /app/data/store.db（Node 24 原生 node:sqlite，WAL 模式）
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { getTuning } from './tuning.js';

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

// ============ 运行期 TTL 缓存（Story 3-4：热点配置/运行时状态缓存）============
// 同时覆盖 JSON 与 SQLite 两种后端，对业务透明。写入即失效，保证一致性。
// 旋钮：CACHE_ROOMS_TTL（配置类，默认 3s）、CACHE_RUNTIME_TTL（运行时类，默认 2s）。
// TTL=0 时关闭缓存。值允许为 undefined/null（缺失即视为该值）。
const _cache = new Map(); // key -> { v, exp }
function cachePeek(key, ttlSec) {
  if (ttlSec <= 0) return null;
  const e = _cache.get(key);
  if (!e) return null;
  if (e.exp < Date.now()) { _cache.delete(key); return null; }
  return e.v;
}
function cachePut(key, v, ttlSec) {
  if (ttlSec <= 0) return;
  _cache.set(key, { v, exp: Date.now() + ttlSec * 1000 });
}
function cacheDel(key) { _cache.delete(key); }
export function cacheClear() { _cache.clear(); }

function tryParse(s) {
  try { return JSON.parse(s); } catch { return null; }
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
  // Story 3-4：PRAGMA 由调参命名空间驱动，支持 WAL / 同步级别 / busy_timeout 调优
  const c = getTuning().cache;
  _db.exec(`PRAGMA journal_mode = ${c.SQLITE_WAL ? 'WAL' : 'DELETE'}`);
  _db.exec(`PRAGMA synchronous = ${c.SQLITE_SYNCHRONOUS}`); // 0/OFF,1/NORMAL,2/FULL
  _db.exec(`PRAGMA busy_timeout = ${c.SQLITE_BUSY_TIMEOUT}`); // 并发写等待（ms）
  _db.exec(`CREATE TABLE IF NOT EXISTS kv_store (
    name TEXT PRIMARY KEY, data TEXT NOT NULL, mtime INTEGER NOT NULL
  )`);
  _db.exec(`CREATE TABLE IF NOT EXISTS runtime_kv (
    name TEXT PRIMARY KEY, data TEXT NOT NULL, mtime INTEGER NOT NULL
  )`);
  console.log(`[store] SQLite ready: ${SQLITE_PATH} mode=${c.SQLITE_WAL ? 'WAL' : 'DELETE'} sync=${c.SQLITE_SYNCHRONOUS} busy=${c.SQLITE_BUSY_TIMEOUT}`);
  return _db;
}

// 测试/运维可见的当前连接 PRAGMA 设置
export function getSqlitePragmas() {
  if (!_db) return null;
  const c = getTuning().cache;
  const row = (p) => _db.prepare(`PRAGMA ${p}`).get();
  const jm = row('journal_mode');
  const sy = row('synchronous');
  const bt = row('busy_timeout');
  return {
    journal_mode: jm ? jm.journal_mode : (c.SQLITE_WAL ? 'wal' : 'delete'),
    synchronous: sy ? sy.synchronous : c.SQLITE_SYNCHRONOUS,
    busy_timeout: bt ? bt.timeout : c.SQLITE_BUSY_TIMEOUT,
  };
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
  cacheDel(`j:${normKey(file)}`);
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
  const ttl = getTuning().cache.CACHE_ROOMS_TTL;
  const ck = `j:${normKey(file)}`;
  const c = cachePeek(ck, ttl);
  if (c !== null) return c;
  let v;
  if (useSqlite) {
    const row = readSQLiteKey(normKey(file));
    v = row ? tryParse(row.data) : undefined;
  } else {
    v = readJSONLocal(file);
  }
  cachePut(ck, v, ttl);
  return v;
}
export function ensureStore(file, defaultValue) {
  if (useSqlite) {
    const cur = readJSON(file);
    if (cur == null) { writeJSON(file, defaultValue); return defaultValue; }
    return cur;
  }
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const fp = path.join(CONFIG_DIR, file);
  if (!fs.existsSync(fp)) { writeJSON(file, defaultValue); return defaultValue; }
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
  const ttl = getTuning().cache.CACHE_RUNTIME_TTL;
  const ck = `r:${file}`;
  const c = cachePeek(ck, ttl);
  if (c !== null) return c;
  let v;
  if (useSqlite) {
    const row = sqliteDb().prepare('SELECT data FROM runtime_kv WHERE name=?').get(file);
    v = row ? tryParse(row.data) : null;
  } else {
    v = readRuntimeJSONLocal(file);
  }
  cachePut(ck, v, ttl);
  return v;
}
export function writeRuntimeJSON(file, data) {
  cacheDel(`r:${file}`);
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