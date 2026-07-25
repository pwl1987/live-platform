import test from 'node:test';
import assert from 'node:assert/strict';
import { getTuning, getTuningDetail, TUNING_SCHEMA } from '../tuning.js';

const KEYS = TUNING_SCHEMA.map((d) => d.env);
function clearEnv() { for (const k of KEYS) delete process.env[k]; }

test.beforeEach(() => { clearEnv(); });
test.afterEach(() => { clearEnv(); });

test('getTuning 返回分组默认值', () => {
  const t = getTuning();
  assert.equal(t.transcode.TRANSCODE_PRESET, 'veryfast');
  assert.equal(t.transcode.TRANSCODE_VBITRATE, 1000);
  assert.equal(t.hls.HLS_LOW_LATENCY, true);
  assert.equal(t.cache.SQLITE_WAL, true);
  assert.equal(t.cdn.CDN_BASE_URL, '');
});

test('env 覆盖 int / string', () => {
  process.env.TRANSCODE_VBITRATE = '2000';
  process.env.CDN_BASE_URL = 'https://cdn.example.com';
  const t = getTuning();
  assert.equal(t.transcode.TRANSCODE_VBITRATE, 2000);
  assert.equal(t.cdn.CDN_BASE_URL, 'https://cdn.example.com');
});

test('env 布尔解析（false / on）', () => {
  process.env.HLS_LOW_LATENCY = 'false';
  process.env.HLS_FAST_START = 'on';
  const t = getTuning();
  assert.equal(t.hls.HLS_LOW_LATENCY, false);
  assert.equal(t.hls.HLS_FAST_START, true);
});

test('getTuningDetail 含 schema 元数据且 source 标记准确', () => {
  const d = getTuningDetail();
  assert.ok(d.length >= 20);
  const v = d.find((x) => x.env === 'TRANSCODE_VBITRATE');
  assert.equal(v.source, 'default');
  assert.equal(v.value, 1000);
  process.env.TRANSCODE_VBITRATE = '3000';
  const v2 = getTuningDetail().find((x) => x.env === 'TRANSCODE_VBITRATE');
  assert.equal(v2.source, 'env');
  assert.equal(v2.value, 3000);
});
