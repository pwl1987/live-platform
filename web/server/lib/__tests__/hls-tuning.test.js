import test from 'node:test';
import assert from 'node:assert/strict';
import { getTuning } from '../tuning.js';
import { buildHlsConfig, applyHlsTuning } from '../hls-tuning.js';

const HLS_KEYS = ['HLS_SEGMENT_MS', 'HLS_SEG_NUM', 'HLS_FAST_START', 'HLS_LOW_LATENCY'];
function clearEnv() { for (const k of HLS_KEYS) delete process.env[k]; }

test.beforeEach(() => { clearEnv(); });
test.afterEach(() => { clearEnv(); });

test('默认旋钮映射到 ZLM hls 段（segDur=2, segNum=3, fastRegister=1, llhls=1）', () => {
  const cfg = buildHlsConfig(getTuning());
  assert.equal(cfg.hls.segDur, 2);
  assert.equal(cfg.hls.segNum, 3);
  assert.equal(cfg.hls.fastRegister, 1);
  assert.equal(cfg.hls.llhls, 1);
});

test('HLS_SEGMENT_MS 毫秒换算为秒（整数、至少 1s）', () => {
  process.env.HLS_SEGMENT_MS = '1000';
  assert.equal(buildHlsConfig(getTuning()).hls.segDur, 1);
  clearEnv();
  process.env.HLS_SEGMENT_MS = '500'; // < 1000ms 兜底为 1s
  assert.equal(buildHlsConfig(getTuning()).hls.segDur, 1);
});

test('HLS_FAST_START=false 关闭 fastRegister', () => {
  process.env.HLS_FAST_START = 'false';
  assert.equal(buildHlsConfig(getTuning()).hls.fastRegister, 0);
});

test('HLS_LOW_LATENCY=false 关闭 llhls', () => {
  process.env.HLS_LOW_LATENCY = 'false';
  assert.equal(buildHlsConfig(getTuning()).hls.llhls, 0);
});

test('HLS_SEG_NUM 透传窗口切片数', () => {
  process.env.HLS_SEG_NUM = '8';
  assert.equal(buildHlsConfig(getTuning()).hls.segNum, 8);
});

test('组合旋钮全部生效', () => {
  process.env.HLS_SEGMENT_MS = '1500'; // 1.5s 四舍五入为 2
  process.env.HLS_SEG_NUM = '5';
  process.env.HLS_FAST_START = 'on';
  process.env.HLS_LOW_LATENCY = '0';
  const cfg = buildHlsConfig(getTuning());
  assert.deepEqual(cfg.hls, { segDur: 2, segNum: 5, fastRegister: 1, llhls: 0 });
});

test('buildHlsConfig 接受 null/空 tuning 兜底为默认', () => {
  assert.deepEqual(buildHlsConfig(null).hls, { segDur: 2, segNum: 3, fastRegister: 0, llhls: 0 });
  assert.deepEqual(buildHlsConfig({}).hls, { segDur: 2, segNum: 3, fastRegister: 0, llhls: 0 });
});

test('applyHlsTuning ZLM 不可达时快速失败返回 ok:false（不阻断启动）', async () => {
  const r = await applyHlsTuning({ retries: 0, delayMs: 10 });
  assert.equal(r.ok, false);
  assert.ok(r.error);
});
