// 存储层统一门面（facade）
// 业务代码统一 import { createCrudStore, readJSON, writeJSON, ensureStore, readRuntimeJSON, ... } from './store.js'
// 切换后端只需改 .env STORE_DRIVER（json | sqlite），业务零改动。
// 内部把低层实现下沉到 lib/drivers/{json,sqlite}-driver.js，本文件负责：驱动选择、缓存、通用 CRUD 包装。
import { createRequire } from 'module';
import { getTuning } from './tuning.js';
import { getCacheBackend, CACHE_MISS } from './cache.js';
import * as jsonDriver from './drivers/json-driver.js';
import * as sqliteDriver from './drivers/sqlite-driver.js';
import { getConnection, closeConnection } from './sqlite-connection.js';

// 分页上限（归属 Story 6-2 / M-08，非 Epic 1 范围，仅借统一门面实现）：
// store.list() 支持可选 {page,limit} 分页，limit 默认 50、硬上限 100，避免房间膨胀后列表接口返回全量造成内存/带宽压力。
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_LIMIT = 100;

// ============ 驱动选择（单例）============
// 默认 STORE_DRIVER=sqlite（生产推荐 better-sqlite3）；运行时读取 env，支持启动后 resetStore() 热切换后端。
// 容错：当 STORE_DRIVER 未显式设置（走默认）且 sqlite 连接不可用（如目录无写权限、原生模块加载失败）时，
// 自动回退 json，保证已有 json 部署/测试环境零中断；若用户显式 STORE_DRIVER=sqlite 仍失败则保持 sqlite（后续调用抛错 fail-fast）。
let _driver = null;
export function getDriver() {
  if (_driver) return _driver;
  const explicit = process.env.STORE_DRIVER != null;
  const driverName = (process.env.STORE_DRIVER || 'sqlite').toLowerCase();
  let chosen = driverName === 'sqlite' ? sqliteDriver : jsonDriver;
  if (driverName === 'sqlite' && !explicit) {
    try {
      getConnection();   // 探测：尝试打开一次连接
      closeConnection(); // 探测成功则关闭，真正使用时再打开
    } catch (e) {
      console.warn(`[store] STORE_DRIVER 未显式设置且 sqlite 不可用，回退 json: ${e.message.slice(0, 80)}`);
      chosen = jsonDriver;
    }
  }
  _driver = chosen;
  console.log(`[store] driver=${_driver.name}`);
  return _driver;
}

// 导出“请求的后端”：加载期仅判断 better-sqlite3 模块是否可解析（不触发连接，保持惰性）。
// 实际运行时选择（含连接级容错回退）以 getDriver() 为准。
function driverAvailable() {
  const name = (process.env.STORE_DRIVER || 'sqlite').toLowerCase();
  if (name === 'json') return true;
  try { createRequire(import.meta.url).resolve('better-sqlite3'); return true; }
  catch { return false; }
}
export const storeDriver = driverAvailable() ? (process.env.STORE_DRIVER || 'sqlite').toLowerCase() : 'json';

// ============ 启动自检（Story 1.3）+ 契约断言（Story 1.4）============
// 在进程启动早期调用一次：SQLite 后端会做完整性校验 + .bak 回退 + 旧版 JSON 自动迁移；
// json 后端为无操作。失败（如 SQLite 不可恢复损坏）时抛错，由 index.js 决定 fail-fast。

// StoreDriver 接口契约断言（Story 1.4 钉死）。核心方法缺失一律告警；
// 审计方法缺失仅 json 后端允许（预期降级，audit.available=false），其余驱动缺失视为契约破坏。
const REQUIRED_METHODS = ['readJSON', 'writeJSON', 'ensureStore', 'readRuntimeJSON', 'writeRuntimeJSON', 'deleteRuntimeJSON', 'listKvKeys', 'closeStore'];
const AUDIT_METHODS = ['logAudit', 'listAudit', 'clearAudit'];
function assertDriverContract(d) {
  const missing = REQUIRED_METHODS.filter((m) => typeof d[m] !== 'function');
  if (missing.length) {
    console.error(`[store][CONTRACT] 驱动 "${d.name}" 缺失核心方法: ${missing.join(', ')}（spec Story 1.4 钉死 StoreDriver 接口）`);
  }
  const missingAudit = AUDIT_METHODS.filter((m) => typeof d[m] !== 'function');
  if (missingAudit.length) {
    if (d.name === 'json') {
      console.info(`[store][CONTRACT] json 后端未实现审计方法 ${missingAudit.join(', ')}（预期降级，audit.available=false）`);
    } else {
      console.error(`[store][CONTRACT] 驱动 "${d.name}" 缺失审计方法: ${missingAudit.join(', ')}（spec 钉死契约，应实现以避免审计静默丢失）`);
    }
  }
}

export function initStore() {
  const d = getDriver();
  assertDriverContract(d);
  if (typeof d.init === 'function') return d.init();
  return { ok: true, migrated: 0 };
}

// 重置门面状态：清缓存 + 关闭当前驱动连接 + 重置驱动选择。
// 主要用于测试隔离与运行期热切换 STORE_DRIVER；生产启动只需调用一次 initStore()。
export function resetStore() {
  try { cache && cache.clear(); } catch { /* noop */ }
  const d = _driver;
  if (d && typeof d.closeStore === 'function') {
    try { d.closeStore(); } catch { /* noop */ }
  }
  _driver = null;
}

// ============ 缓存层（可插拔后端）============
const cache = getCacheBackend();
export function cacheClear() { cache.clear(); }

function cachePeekConfig(key) { return cache.peek(key); }
function cachePutConfig(key, v) { cache.put(key, v, getTuning().cache.CACHE_ROOMS_TTL * 1000); }
function cachePeekRuntime(key) { return cache.peek(key); }
function cachePutRuntime(key, v) { cache.put(key, v, getTuning().cache.CACHE_RUNTIME_TTL * 1000); }

// ============ 配置类（kv_store / *.json）============
export function readJSON(file) {
  const ck = `j:${file}`;
  const c = cachePeekConfig(ck);
  if (c !== CACHE_MISS) return c;
  const v = getDriver().readJSON(file);
  cachePutConfig(ck, v);
  return v;
}
export function writeJSON(file, data) {
  cache.del(`j:${file}`);
  return getDriver().writeJSON(file, data);
}
export function ensureStore(file, defaultValue) {
  cache.del(`j:${file}`);
  return getDriver().ensureStore(file, defaultValue);
}

// ============ 通用 CRUD 包装（单一来源，两个 driver 共用）============
// 可选第三参数 driver 用于测试/未来多驱动场景显式指定后端；默认走当前门面选中的驱动。
export function createCrudStore(file, initial = [], driver = null) {
  const d = driver || getDriver();
  d.ensureStore(file, initial);
  const readArr = () => {
    const v = d.readJSON(file);
    return Array.isArray(v) ? v : [];
  };
  return {
    list: (opts) => {
      const all = readArr();
      // 向后兼容：无分页参数时返回完整数组（监控/节目栏等内部全量视图仍依赖此行为）
      if (!opts || (opts.page == null && opts.limit == null)) return all;
      const page = Math.max(1, parseInt(opts.page, 10) || 1);
      const limitRaw = opts.limit != null ? parseInt(opts.limit, 10) : DEFAULT_PAGE_SIZE;
      const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : DEFAULT_PAGE_SIZE));
      const total = all.length;
      const start = (page - 1) * limit;
      const items = all.slice(start, start + limit);
      const pages = Math.max(1, Math.ceil(total / limit));
      let live = 0;
      for (const r of all) if (r && r.status === 'live') live++;
      return { items, total, page, limit, pages, live };
    },
    get: (id) => readArr().find((x) => x.id === id),
    add: (item) => {
      const arr = readArr();
      const newItem = { id: item.id || `${Date.now()}`, createdAt: new Date().toISOString(), ...item };
      arr.push(newItem);
      d.writeJSON(file, arr);
      return newItem;
    },
    update: (id, patch) => {
      const arr = readArr();
      const idx = arr.findIndex((x) => x.id === id);
      if (idx === -1) return null;
      arr[idx] = { ...arr[idx], ...patch, id, updatedAt: new Date().toISOString() };
      d.writeJSON(file, arr);
      return arr[idx];
    },
    remove: (id) => {
      const arr = readArr();
      const next = arr.filter((x) => x.id !== id);
      d.writeJSON(file, next);
      return arr.length !== next.length;
    },
  };
}

// ============ 运行时态（runtime_kv / runtime/*.json）============
export function readRuntimeJSON(file) {
  const ck = `r:${file}`;
  const c = cachePeekRuntime(ck);
  if (c !== CACHE_MISS) return c;
  const v = getDriver().readRuntimeJSON(file);
  cachePutRuntime(ck, v);
  return v;
}
export function writeRuntimeJSON(file, data) {
  cache.del(`r:${file}`);
  return getDriver().writeRuntimeJSON(file, data);
}
export function deleteRuntimeJSON(file) {
  cache.del(`r:${file}`);
  return getDriver().deleteRuntimeJSON(file);
}

// ============ 运维辅助 ============
export function closeStore() { getDriver().closeStore(); }
export function listKvKeys(table = 'kv_store') { return getDriver().listKvKeys(table); }
export function getSqlitePragmas() { return getDriver().getPragmas ? getDriver().getPragmas() : null; }
