import test from 'node:test';
import assert from 'node:assert/strict';
import { generateUrls, buildCdnUrls } from '../url-generator.js';

// 构造明确 cdn 配置，避免读取真实 env
function cdnCfg(over = {}) {
  return { CDN_BASE_URL: '', CDN_NODES: '', CDN_AUTH_PARAM: '', ...over };
}

test('CDN_BASE_URL 为空时不生成 cdn 段（源站直出）', () => {
  const r = generateUrls('live', 's1', {}, cdnCfg());
  assert.equal(r.cdn, undefined);
  assert.ok(r.public && r.public.play.hls);
});

test('仅设 CDN_BASE_URL（无节点）时取 base host 作为唯一边缘', () => {
  const cfg = cdnCfg({ CDN_BASE_URL: 'https://cdn.example.com' });
  const c = buildCdnUrls('live', 's1', {}, cfg);
  assert.equal(c.enabled, true);
  assert.deepEqual(c.nodes, ['cdn.example.com']);
  assert.equal(c.play[0].node, 'cdn.example.com');
  assert.equal(c.play[0].hls, 'https://cdn.example.com/live/s1/hls.m3u8');
  assert.equal(c.play[0]['http-flv'], 'https://cdn.example.com/live/s1.live.flv');
  assert.equal(c.play[0]['http-ts'], 'https://cdn.example.com/live/s1.live.ts');
});

test('CDN_NODES 多边缘节点全部生成', () => {
  const cfg = cdnCfg({
    CDN_BASE_URL: 'https://cdn.example.com',
    CDN_NODES: 'edge-sh.cdn.com, edge-bj.cdn.com ,edge-gz.cdn.com',
  });
  const c = buildCdnUrls('live', 's1', {}, cfg);
  assert.deepEqual(c.nodes, ['edge-sh.cdn.com', 'edge-bj.cdn.com', 'edge-gz.cdn.com']);
  assert.equal(c.play.length, 3);
  assert.equal(c.play[1].hls, 'https://edge-bj.cdn.com/live/s1/hls.m3u8');
});

test('CDN_AUTH_PARAM + token 追加回源鉴权 query', () => {
  const cfg = cdnCfg({
    CDN_BASE_URL: 'https://cdn.example.com',
    CDN_NODES: 'edge.cdn.com',
    CDN_AUTH_PARAM: 'sign',
  });
  const c = buildCdnUrls('live', 's1', { token: 'abc123' }, cfg);
  assert.equal(c.authParam, 'sign');
  assert.equal(c.play[0].hls, 'https://edge.cdn.com/live/s1/hls.m3u8?sign=abc123');
});

test('CDN_AUTH_PARAM 设了但无 token 时不追加 query', () => {
  const cfg = cdnCfg({
    CDN_BASE_URL: 'https://cdn.example.com',
    CDN_NODES: 'edge.cdn.com',
    CDN_AUTH_PARAM: 'sign',
  });
  const c = buildCdnUrls('live', 's1', {}, cfg);
  assert.equal(c.play[0].hls, 'https://edge.cdn.com/live/s1/hls.m3u8');
});

test('协议跟随 CDN_BASE_URL（http → http）', () => {
  const cfg = cdnCfg({ CDN_BASE_URL: 'http://cdn.example.com' });
  const c = buildCdnUrls('live', 's1', {}, cfg);
  assert.equal(c.play[0].hls, 'http://cdn.example.com/live/s1/hls.m3u8');
});

test('generateUrls 在 CDN 启用时返回 cdn 段，且不含 RTMP/RTSP/SRT/WebRTC', () => {
  const r = generateUrls('live', 's1', {}, cdnCfg({ CDN_BASE_URL: 'https://cdn.example.com', CDN_NODES: 'e1.cdn.com' }));
  assert.ok(r.cdn && r.cdn.enabled);
  assert.ok(r.cdn.play[0].hls);
  assert.equal(r.cdn.play[0].rtmp, undefined);
  assert.equal(r.cdn.play[0].rtsp, undefined);
  assert.equal(r.cdn.play[0].srt, undefined);
  assert.equal(r.cdn.play[0].webrtc, undefined);
});
