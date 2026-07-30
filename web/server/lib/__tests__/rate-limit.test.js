// rate-limit 单测：登录失败锁定 + 通用 API 频率限制
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as rl from '../rate-limit.js';

test('checkLoginLock 无记录返回未锁定', () => {
  const r = rl.checkLoginLock('200.1.1.1');
  assert.deepEqual(r, { locked: false, retryAfter: 0 });
});

test('recordLoginFail 累积并在第 5 次锁定', () => {
  for (let i = 1; i <= 4; i++) {
    const r = rl.recordLoginFail('200.2.2.2');
    assert.equal(r.locked, false);
    assert.equal(r.remaining, 5 - i);
  }
  const r = rl.recordLoginFail('200.2.2.2');
  assert.equal(r.locked, true);
  assert.equal(r.remaining, 0);
  assert.ok(r.retryAfter > 0);
  rl.clearLoginFail('200.2.2.2');
});

test('checkLoginLock 锁定中返回 locked + retryAfter', () => {
  for (let i = 0; i < 5; i++) rl.recordLoginFail('200.3.3.3');
  const r = rl.checkLoginLock('200.3.3.3');
  assert.equal(r.locked, true);
  assert.ok(r.retryAfter > 0);
  rl.clearLoginFail('200.3.3.3');
});

test('checkLoginLock 有记录但未达上限返回未锁定', () => {
  rl.recordLoginFail('200.4.4.4'); // count=1
  const r = rl.checkLoginLock('200.4.4.4');
  assert.equal(r.locked, false);
  rl.clearLoginFail('200.4.4.4');
});

test('checkLoginLock 锁定过期后自动清除', () => {
  let now = 1_000_000;
  const m = mock.method(Date, 'now', () => now);
  try {
    for (let i = 0; i < 5; i++) rl.recordLoginFail('200.5.5.5');
    assert.equal(rl.checkLoginLock('200.5.5.5').locked, true);
    now = 1_000_000 + 15 * 60 * 1000 + 1; // 超过 WINDOW_MS -> 过期
    const r = rl.checkLoginLock('200.5.5.5');
    assert.equal(r.locked, false);
    assert.equal(r.retryAfter, 0);
  } finally {
    m.mock.restore();
  }
});

test('clearLoginFail 清除锁定状态', () => {
  for (let i = 0; i < 5; i++) rl.recordLoginFail('200.6.6.6');
  assert.equal(rl.checkLoginLock('200.6.6.6').locked, true);
  rl.clearLoginFail('200.6.6.6');
  assert.equal(rl.checkLoginLock('200.6.6.6').locked, false);
});

test('rateLimit 未超限放行', () => {
  const r = rl.rateLimit('k-a', 3, 60_000);
  assert.equal(r.allowed, true);
});

test('rateLimit 超限拒绝并带 retryAfter', () => {
  const key = 'k-b';
  let last;
  for (let i = 0; i < 3; i++) {
    last = rl.rateLimit(key, 3, 60_000);
    assert.equal(last.allowed, true);
  }
  last = rl.rateLimit(key, 3, 60_000);
  assert.equal(last.allowed, false);
  assert.ok(last.retryAfter > 0);
});
