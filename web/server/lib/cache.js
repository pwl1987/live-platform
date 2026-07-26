// 可插拔缓存后端（S0：默认内存；S2 集群版接入 Redis 共享缓存）
//
// 同步接口契约（与存储读取路径一致，便于业务透明切换）：
//   peek(key)        -> 命中返回值（含 undefined）；未命中返回 CACHE_MISS
//   put(key, v, ttlMs)
//   del(key)
//   clear()
//   close()
//
// S0 单机场景进程内内存缓存足够；S2 多 web 副本必须改用 Redis 共享缓存，
// 此时仅需实现同一接口的 RedisCacheBackend 并在 getCacheBackend() 中按
// CACHE_DRIVER=redis 选择，业务层零改动。
import { createRequire } from 'module';

// 未命中哨兵（与“缓存到 undefined 值”区分，避免歧义）
export const CACHE_MISS = Symbol('cache-miss');

// ===== 内存后端（默认，单机够用）=====
export class MemoryCacheBackend {
  constructor() { this._m = new Map(); }
  peek(key) {
    const e = this._m.get(key);
    if (!e) return CACHE_MISS;
    if (e.exp < Date.now()) { this._m.delete(key); return CACHE_MISS; }
    return e.v;
  }
  put(key, v, ttlMs) {
    if (!ttlMs || ttlMs <= 0) return;
    this._m.set(key, { v, exp: Date.now() + ttlMs });
  }
  del(key) { this._m.delete(key); }
  clear() { this._m.clear(); }
  close() { this._m.clear(); }
}

// ===== Redis 后端（预留，S2 启用）=====
// 当前为「L1 内存 + 异步 fire-and-forget 写回」占位实现：同步读取路径走 L1（保证不阻塞请求），
// 若 ioredis 与 REDIS_URL 就绪则异步写回 Redis。真正的跨实例共享需 S2 引入异步缓存层
// （将 peek/put 改为 await redis.get/set），本占位仅为保留可插拔接缝、避免 S2 改业务。
export class RedisCacheBackend {
  constructor() {
    this._l1 = new MemoryCacheBackend();
    this._client = null;
    this._ready = false;
    try {
      const req = createRequire(import.meta.url);
      const Redis = req('ioredis');
      const url = process.env.REDIS_URL;
      if (url) {
        this._client = new Redis(url);
        this._client.on('ready', () => { this._ready = true; });
        this._client.on('error', (e) => {
          console.warn('[cache] redis 错误，回退 L1:', e.message.slice(0, 60));
          this._ready = false;
        });
      }
    } catch {
      // ioredis 未安装：纯 L1
    }
  }
  peek(key) { return this._l1.peek(key); }
  put(key, v, ttlMs) {
    this._l1.put(key, v, ttlMs);
    if (this._client && this._ready && ttlMs > 0) {
      this._client.set(key, JSON.stringify(v), 'PX', ttlMs).catch(() => {});
    }
  }
  del(key) { this._l1.del(key); if (this._client) this._client.del(key).catch(() => {}); }
  clear() { this._l1.clear(); if (this._client) this._client.flushdb().catch(() => {}); }
  close() { this._l1.clear(); if (this._client) { try { this._client.quit(); } catch {} this._client = null; } }
}

let _backend = null;
export function getCacheBackend() {
  if (_backend) return _backend;
  const t = (process.env.CACHE_DRIVER || 'memory').toLowerCase();
  if (t === 'redis') {
    _backend = new RedisCacheBackend();
    console.log('[cache] backend=redis (L1 内存+异步写回占位；S2 切换为共享缓存)');
  } else {
    _backend = new MemoryCacheBackend();
    console.log('[cache] backend=memory');
  }
  return _backend;
}
