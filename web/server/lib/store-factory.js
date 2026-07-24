// 存储后端工厂：根据 STORE_DRIVER 选择 JSON 或 SQLite
// 业务代码 import { createCrudStore, readJSON, writeJSON, ensureStore } from './store-factory.js'
// 现有 JSON 接口完全保留，新增 SQLite 后端可热切换
import fs from 'fs';
import path from 'path';

const CONFIG_DIR = process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
const STORE_DRIVER = (process.env.STORE_DRIVER || 'json').toLowerCase();

let driver = null;
let warnShown = false;

async function loadDriver() {
  if (driver) return driver;
  if (STORE_DRIVER === 'sqlite') {
    try {
      driver = await import('./sqlite-store.js');
      console.log(`[store-factory] 使用 SQLite 后端: ${process.env.SQLITE_PATH || '/app/data/store.db'}`);
      return driver;
    } catch (e) {
      if (!warnShown) {
        console.warn(`[store-factory] SQLite 加载失败 (${e.message.slice(0, 100)})，回退到 JSON`);
        warnShown = true;
      }
      driver = await import('./store.js');
      return driver;
    }
  }
  driver = await import('./store.js');
  console.log(`[store-factory] 使用 JSON 后端: ${CONFIG_DIR}`);
  return driver;
}

// 同步接口包装（业务代码不需要 await）
export function createCrudStore(file, initial = []) {
  // 由于 store 是 sync，factory 也要 sync
  // sqlite 的 createCrudStore 内部是 sync（prepare/bind/step 都是同步）
  // 但 import() 是 async，这里我们用 require 替代以保持 sync
  const mod = require_driver();
  return mod.createCrudStore(file, initial);
}

export function readJSON(file) {
  return require_driver().readJSON(file);
}

export function writeJSON(file, data) {
  return require_driver().writeJSON(file, data);
}

export function ensureStore(file, defaultValue) {
  return require_driver().ensureStore(file, defaultValue);
}

// runtime 命名空间（runtime-store.js 也用同一套）
export function readRuntimeJSON(file) {
  return require_driver().readRuntimeJSON ? require_driver().readRuntimeJSON(file) : readRuntimeJSONJson(file);
}

export function writeRuntimeJSON(file, data) {
  return require_driver().writeRuntimeJSON ? require_driver().writeRuntimeJSON(file, data) : writeRuntimeJSONJson(file, data);
}

export function deleteRuntimeJSON(file) {
  return require_driver().deleteRuntimeJSON ? require_driver().deleteRuntimeJSON(file) : deleteRuntimeJSONJson(file);
}

function require_driver() {
  if (driver) return driver;
  if (STORE_DRIVER === 'sqlite') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      driver = require_driver_sync('./sqlite-store.js');
      console.log(`[store-factory] driver=sqlite path=${process.env.SQLITE_PATH || '/app/data/store.db'}`);
      return driver;
    } catch (e) {
      console.warn(`[store-factory] SQLite 加载失败，回退 JSON: ${e.message.slice(0, 80)}`);
    }
  }
  driver = require_driver_sync('./store.js');
  console.log(`[store-factory] driver=json dir=${CONFIG_DIR}`);
  return driver;
}

function require_driver_sync(p) {
  // Node ESM 中没有 require，用 createRequire
  const { createRequire } = require('module');
  const req = createRequire(import.meta.url);
  return req(p);
}

// runtime 的 JSON 版本（兼容旧 store.js）
function readRuntimeJSONJson(file) {
  const fp = path.join(CONFIG_DIR, 'runtime', `${file}.json`);
  if (!fs.existsSync(fp)) return null;
  try { return JSON.parse(fs.readFileSync(fp, 'utf-8')); } catch { return null; }
}
function writeRuntimeJSONJson(file, data) {
  const dir = path.join(CONFIG_DIR, 'runtime');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, `${file}.json`);
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, fp);
  return data;
}
function deleteRuntimeJSONJson(file) {
  const fp = path.join(CONFIG_DIR, 'runtime', `${file}.json`);
  if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch {}
}

export const storeDriver = STORE_DRIVER;