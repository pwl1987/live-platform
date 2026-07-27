// zlm-client secret 热加载单测（5-3 / FR-16 / AD-2）
// 覆盖：401 冷却重读重试、冷却期内节流、并发共享单次重读、主动 reloadSecret
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import fs from 'fs';
import * as zlm from '../zlm-client.js';

const CONF = '/tmp/lp-test-zlm-secret.ini';
// 不设置 ZLM_SECRET -> secret 走 config.ini 路径（模块加载时文件不存在 -> 空串）
process.env.ZLM_CONF_INI_PATH = CONF;

function axios401() {
  const e = new Error('Request failed with status code 401');
  e.response = { status: 401, data: {} };
  e.isAxiosError = true;
  return e;
}

function mockRead(secret) {
  // 忽略具体路径：模块加载时 ZLM_CONF_PATH 已在 import 期固定，单测用 mock 统一返回
  return mock.method(fs, 'readFileSync', () => `secret=${secret}\n`);
}

test('401 -> 冷却重读 secret -> 重试成功', async () => {
  let calls = 0;
  mock.method(axios, 'get', async (_url, opts) => {
    calls += 1;
    if (opts.params.secret === 'new') return { data: { code: 0, data: { ok: true } } };
    throw axios401();
  });
  const rm = mockRead('new');
  try {
    const r = await zlm.getServerConfig();
    assert.equal(r.code, 0);
    assert.equal(calls, 2); // 一次 401 + 一次用新 secret 重试
    assert.equal(zlm.getSecret(), 'new');
    assert.ok(rm.mock.calls.length >= 1);
  } finally {
    mock.reset();
  }
});

test('冷却期内 401 不重读（节流，避免重读风暴）', async () => {
  let now = 100000;
  mock.method(Date, 'now', () => now);
  mock.method(axios, 'get', async () => { throw axios401(); });
  const rm = mockRead('old'); // 重读仍是旧值, 模拟 secret 未真正轮换
  try {
    // 主动热加载把 lastReloadAt 钉在 now=100000
    await zlm.reloadSecret();
    const afterReload = rm.mock.calls.length;
    now = 100000 + 1000; // +1s, 处于冷却期内
    await assert.rejects(() => zlm.getServerConfig());
    // 冷却期内不应再次读取 config.ini
    assert.equal(rm.mock.calls.length, afterReload);
  } finally {
    mock.reset();
  }
});

test('reloadSecret 主动热加载更新 getSecret', async () => {
  const rm = mockRead('reloaded');
  try {
    const r = await zlm.reloadSecret();
    assert.equal(r.reloaded, true);
    assert.equal(r.changed, true);
    assert.equal(zlm.getSecret(), 'reloaded');
  } finally {
    mock.reset();
  }
});

test('并发 401 共享单次重读（防风暴）', async () => {
  let now = 300000;
  mock.method(Date, 'now', () => now);
  mock.method(axios, 'get', async () => { throw axios401(); });
  const rm = mockRead('old');
  try {
    // 钉 lastReloadAt 到 now=300000
    await zlm.reloadSecret();
    const afterReload = rm.mock.calls.length;
    now = 300000 + 40000; // 超过 30s 冷却, 放行重读
    await Promise.allSettled([zlm.getServerConfig(), zlm.getServerConfig()]);
    // 两个并发 401 应只产生一次额外重读
    assert.equal(rm.mock.calls.length, afterReload + 1);
  } finally {
    mock.reset();
  }
});

// ============ 5-1 多源 failover（FR-15 / A-2）============
test('addStreamProxy 多源 url 数组用 ; 拼接（A-2 原生多源）', async () => {
  let got = null;
  mock.method(axios, 'get', async (_url, opts) => { got = opts.params; return { data: { code: 0, data: { key: 'k' } } }; });
  try {
    const r = await zlm.addStreamProxy({ app: 'live', stream: 's1', url: ['rtmp://a', 'rtmp://b'] });
    assert.equal(r.code, 0);
    assert.equal(got.url, 'rtmp://a;rtmp://b');
    assert.equal(got.app, 'live');
  } finally { mock.reset(); }
});

test('addStreamProxy 单源 url 不变', async () => {
  let got = null;
  mock.method(axios, 'get', async (_url, opts) => { got = opts.params; return { data: { code: 0, data: { key: 'k' } } }; });
  try {
    await zlm.addStreamProxy({ app: 'live', stream: 's1', url: 'rtmp://a' });
    assert.equal(got.url, 'rtmp://a');
  } finally { mock.reset(); }
});

test('A-2 能力探针默认保守 false；setNativeMultiSourceSupported 可开启', async () => {
  assert.equal(zlm.isNativeMultiSourceSupported(), false);
  zlm.setNativeMultiSourceSupported(true);
  assert.equal(zlm.isNativeMultiSourceSupported(), true);
  zlm.setNativeMultiSourceSupported(false); // 还原，避免影响他测
});

test('probeNativeMultiSource 连通时返回当前能力标志（默认 false 保守）', async () => {
  mock.method(axios, 'get', async () => ({ data: { code: 0, data: { ok: true } } }));
  try {
    const r = await zlm.probeNativeMultiSource();
    assert.equal(r, false);
  } finally { mock.reset(); }
});
