// 登录限流：同 IP 5 次失败锁 15 分钟
// 内存 LRU，定期清理过期项
const FAIL_LIMIT = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 分钟
const _attempts = new Map(); // ip -> { count, lockUntil, firstAt }

setInterval(() => {
  const now = Date.now();
  for (const [ip, info] of _attempts) {
    if (info.lockUntil && info.lockUntil < now) _attempts.delete(ip);
    else if (!info.lockUntil && now - info.firstAt > WINDOW_MS) _attempts.delete(ip);
  }
}, 5 * 60 * 1000).unref();

export function checkLoginLock(ip) {
  const info = _attempts.get(ip);
  if (!info) return { locked: false, retryAfter: 0 };
  if (info.lockUntil && Date.now() < info.lockUntil) {
    return { locked: true, retryAfter: Math.ceil((info.lockUntil - Date.now()) / 1000) };
  }
  if (info.lockUntil && Date.now() >= info.lockUntil) {
    _attempts.delete(ip);
    return { locked: false, retryAfter: 0 };
  }
  return { locked: false, retryAfter: 0 };
}

export function recordLoginFail(ip) {
  const now = Date.now();
  let info = _attempts.get(ip);
  if (!info || (now - info.firstAt > WINDOW_MS && !info.lockUntil)) {
    info = { count: 0, firstAt: now, lockUntil: null };
    _attempts.set(ip, info);
  }
  info.count++;
  if (info.count >= FAIL_LIMIT) {
    info.lockUntil = now + WINDOW_MS;
    return { locked: true, remaining: 0, retryAfter: WINDOW_MS / 1000 };
  }
  return { locked: false, remaining: FAIL_LIMIT - info.count };
}

export function clearLoginFail(ip) {
  _attempts.delete(ip);
}

// 通用限流（API 写操作频率限制）
const _apiCalls = new Map(); // key -> [ts, ts, ts]
export function rateLimit(key, maxCalls, windowMs) {
  const now = Date.now();
  let arr = _apiCalls.get(key) || [];
  arr = arr.filter((t) => now - t < windowMs);
  if (arr.length >= maxCalls) {
    return { allowed: false, retryAfter: Math.ceil((arr[0] + windowMs - now) / 1000) };
  }
  arr.push(now);
  _apiCalls.set(key, arr);
  return { allowed: true };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of _apiCalls) {
    if (arr.every((t) => now - t > 60 * 60 * 1000)) _apiCalls.delete(k);
  }
}, 30 * 60 * 1000).unref();