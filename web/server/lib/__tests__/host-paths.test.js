// 6-4：HOST_* 路径集中解析单测（去硬编码）。
// 验证：默认回退到 HOST_ROOT、逐项 env 覆盖、HOST_ROOT 整体覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

test('6-4: 默认回退到 HOST_ROOT（/home/ubuntu/live-platform）', async () => {
  delete process.env.HOST_ROOT;
  delete process.env.HOST_MEDIA_PATH;
  delete process.env.HOST_RECORD_PATH;
  delete process.env.HOST_CONFIG_PATH;
  const m = await import('../host-paths.js?default');
  assert.equal(m.HOST_MEDIA_PATH, path.join('/home/ubuntu/live-platform', 'media'));
  assert.equal(m.HOST_RECORD_PATH, path.join('/home/ubuntu/live-platform', 'data', 'record'));
  assert.equal(m.HOST_CONFIG_PATH, path.join('/home/ubuntu/live-platform', 'config'));
});

test('6-4: 逐项 HOST_* 覆盖优先于 HOST_ROOT', async () => {
  delete process.env.HOST_ROOT;
  process.env.HOST_MEDIA_PATH = '/srv/media';
  process.env.HOST_RECORD_PATH = '/srv/rec';
  process.env.HOST_CONFIG_PATH = '/srv/cfg';
  const m = await import('../host-paths.js?override');
  assert.equal(m.HOST_MEDIA_PATH, '/srv/media');
  assert.equal(m.HOST_RECORD_PATH, '/srv/rec');
  assert.equal(m.HOST_CONFIG_PATH, '/srv/cfg');
});

test('6-4: HOST_ROOT 整体覆盖 + 缺省子路径拼接', async () => {
  process.env.HOST_ROOT = '/opt/deploy';
  delete process.env.HOST_MEDIA_PATH;
  delete process.env.HOST_RECORD_PATH;
  delete process.env.HOST_CONFIG_PATH;
  const m = await import('../host-paths.js?root');
  assert.equal(m.HOST_MEDIA_PATH, path.join('/opt/deploy', 'media'));
  assert.equal(m.HOST_RECORD_PATH, path.join('/opt/deploy', 'data', 'record'));
  assert.equal(m.HOST_CONFIG_PATH, path.join('/opt/deploy', 'config'));
});
