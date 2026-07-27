/* eslint-disable @typescript-eslint/ban-ts-comment -- 零依赖 node:test 单测，不进入前端 tsc 构建，需跳过类型检查 */
// @ts-nocheck
// 零依赖 node:test 单测（node --experimental-strip-types --test 运行），不进入 tsc -b 前端构建
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSourceConfig } from './sourceConfig.ts';

test('push 模式 → 仅 mode + autoRetry', () => {
  assert.deepEqual(buildSourceConfig({ mode: 'push', autoRetry: false }), { mode: 'push', autoRetry: false });
  assert.deepEqual(buildSourceConfig({ mode: 'push' }), { mode: 'push', autoRetry: true });
});

test('pull 单源 → 写 url 字段，failover 关闭', () => {
  const r = buildSourceConfig({ mode: 'pull', type: 'rtsp', urls: [' rtsp://a ', ''], autoRetry: true });
  assert.deepEqual(r, { mode: 'pull', type: 'rtsp', autoRetry: true, url: 'rtsp://a', failover: { enabled: false } });
});

test('pull 多源 + failover 启用 → 写 urls[] + failover 配置', () => {
  const r = buildSourceConfig({
    mode: 'pull', type: 'rtsp', urls: ['rtsp://a', 'rtsp://b'],
    failover: { enabled: true, strategy: 'native', autoRevert: false }, autoRetry: true,
  });
  assert.deepEqual(r, {
    mode: 'pull', type: 'rtsp', autoRetry: true,
    urls: ['rtsp://a', 'rtsp://b'],
    failover: { enabled: true, strategy: 'native', autoRevert: false },
  });
});

test('pull 多源但 failover 未启用 → 写 urls[] + failover.enabled:false', () => {
  const r = buildSourceConfig({
    mode: 'pull', type: 'rtsp', urls: ['rtsp://a', 'rtsp://b'],
    failover: { enabled: false }, autoRetry: true,
  });
  assert.deepEqual(r, {
    mode: 'pull', type: 'rtsp', autoRetry: true,
    urls: ['rtsp://a', 'rtsp://b'],
    failover: { enabled: false },
  });
});

test('空白地址被过滤（trim + 去空）', () => {
  const r = buildSourceConfig({ mode: 'pull', type: 'rtsp', urls: ['', '  ', 'rtsp://c'], autoRetry: true });
  assert.deepEqual(r, { mode: 'pull', type: 'rtsp', autoRetry: true, url: 'rtsp://c', failover: { enabled: false } });
});
