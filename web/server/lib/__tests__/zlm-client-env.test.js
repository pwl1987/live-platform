// ZLM_SECRET 环境变量注入优先（覆盖 reloadSecret 53-54 env-injected 分支）
// 须在动态 import 前注入环境变量，使模块顶层 ZLM_SECRET_ENV 命中
process.env.ZLM_SECRET = 'env-injected-secret';
const zlm = await import('../zlm-client.js');
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('reloadSecret 在 env 注入 secret 时返回 env-injected', async () => {
  const r = await zlm.reloadSecret();
  assert.equal(r.reloaded, false);
  assert.equal(r.reason, 'env-injected');
});

test('getSecret 返回 env 注入的 secret', () => {
  assert.equal(zlm.getSecret(), 'env-injected-secret');
});
