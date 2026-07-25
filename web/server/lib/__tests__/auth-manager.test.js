import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectWeakTokens } from '../auth-manager.js';

const WEAK = ['testtoken123', 'token123'];

test('detectWeakTokens 命中默认弱 token', () => {
  const cfg = { tokens: ['goodtoken', 'testtoken123', 'token123'] };
  const hit = detectWeakTokens(cfg).sort();
  assert.deepEqual(hit, ['testtoken123', 'token123']);
});

test('detectWeakTokens 无弱 token 返回空', () => {
  assert.deepEqual(detectWeakTokens({ tokens: ['abc', 'xyz'] }), []);
  assert.deepEqual(detectWeakTokens({}), []);
  assert.deepEqual(detectWeakTokens({ tokens: null }), []);
});
