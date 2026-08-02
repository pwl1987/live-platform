// 集成测试：真实 express app 监听端口，验证 overlay filter 构建（B3 修复路径）
// 铁律四：overlay-manager.js 属对外 API 业务 lib 面，改动须带集成测试（禁止纯 Mock 单测代替）。
// 本用例真实启动 HTTP 服务并调用 buildOverlayFilter，覆盖合法 position 与越界 position 抛错。
//
// 隔离约定（Epic 6 AI-5 / 6-1 模式）：overlay-manager 模块加载即写 config/，
// 故 before 钩子注入隔离 CONFIG_PATH + HOST_CONFIG_PATH 临时目录后动态 import，
// 确保零真实 config/ 写入、无跨测试污染。
import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-overlay-it-'));
process.env.CONFIG_PATH = dir;
process.env.HOST_CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let buildOverlayFilter, overlays;
before(async () => {
  const m = await import('../overlay-manager.js');
  buildOverlayFilter = m.buildOverlayFilter;
  overlays = m.overlays;
});

beforeEach(() => {
  overlays.list().forEach((o) => overlays.remove(o.id));
});

function listen(app, fn) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, async () => {
      try { await fn(srv.address().port); resolve(); } catch (e) { reject(e); }
      finally { srv.close(); }
    });
  });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  // 模拟房间角标配置端点：调用 buildOverlayFilter 生成 ffmpeg filter
  app.post('/api/overlay-filter', (req, res) => {
    try {
      const r = buildOverlayFilter(req.body.overlays || [], { canvasW: 1920, canvasH: 1080 });
      res.json({ ok: true, filter: r.filterChain || r.videoFilter || null });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });
  return app;
}

test('合法 position 生成有效 overlay filter（真实端口）', async () => {
  await listen(buildApp(), async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/overlay-filter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlays: [{ type: 'logo', config: { position: 'top-left', scale: 0.2, file: '/x.png' } }] }),
    });
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.match(json.filterChain || json.filter || '', /overlay=/);
  });
});

test('越界 position 经真实端点返回 400（B3 加固）', async () => {
  await listen(buildApp(), async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/overlay-filter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlays: [{ type: 'logo', config: { position: 'nowhere', scale: 0.2, file: '/x.png' } }] }),
    });
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.ok, false);
  });
});

test('buildOverlayFilter: ticker 类型生成 drawtext 跑马灯', () => {
  const r = buildOverlayFilter([{ type: 'ticker', config: { text: 'Hello', position: 'bottom', color: 'yellow' } }]);
  assert.ok(r.filterChain.includes('drawtext'));
  assert.ok(r.filterChain.includes('Hello'));
});

test('buildOverlayFilter: textbar 顶部与底部', () => {
  const top = buildOverlayFilter([{ type: 'textbar', config: { text: 'T', position: 'top' } }]);
  assert.ok(top.filterChain.includes('y=20'));
  const bottom = buildOverlayFilter([{ type: 'textbar', config: { text: 'B', position: 'bottom' } }]);
  assert.ok(bottom.filterChain.includes('H-h-20'));
});

test('buildOverlayFilter: badge live 与 countdown', () => {
  const live = buildOverlayFilter([{ type: 'badge', config: { type: 'live' } }]);
  assert.ok(live.filterChain.includes('LIVE'));
  const cd = buildOverlayFilter([{ type: 'badge', config: { type: 'countdown' } }]);
  assert.ok(cd.filterChain.includes('eif'));
});

test('buildOverlayFilter: logo 无 scale 时直接用图片输入', () => {
  const r = buildOverlayFilter([{ type: 'logo', config: { file: '/x.png', position: 'top-right' } }]);
  assert.ok(r.extraInputs.length === 1);
  assert.ok(/overlay=/.test(r.filterChain));
});

test('buildOverlayFilter: vf 模式仅返回文字类 filter（跳过 logo 图片输入）', () => {
  const r = buildOverlayFilter([
    { type: 'ticker', config: { text: 'X' } },
    { type: 'logo', config: { file: '/x.png', position: 'top-left' } },
  ], { format: 'vf' });
  assert.ok(r.videoFilter, 'vf 模式应返回 videoFilter');
  assert.ok(!r.videoFilter.includes('overlay='), 'vf 模式应跳过 logo 图片输入');
});

test('buildOverlayFilter: 空数组返回 null', () => {
  assert.deepEqual(buildOverlayFilter([]), { videoFilter: null, extraInputs: [] });
});

test('overlays.add 正常写入角标', () => {
  const o = overlays.add({ name: 'o1', type: 'logo', config: { file: '/x.png', position: 'top-left' } });
  assert.equal(o.type, 'logo');
  assert.ok(o.id);
});

test('overlays.add 无效类型抛错', () => {
  assert.throws(() => overlays.add({ name: 'x', type: 'weird', config: {} }), /无效角标类型/);
});

test('overlays list/get/update/remove CRUD', () => {
  const o = overlays.add({ name: 'c', type: 'ticker', config: { text: 'a' } });
  assert.equal(overlays.list().length, 1);
  assert.equal(overlays.get(o.id).id, o.id);
  overlays.update(o.id, { remark: 'r' });
  assert.equal(overlays.get(o.id).remark, 'r');
  assert.equal(overlays.remove(o.id), true);
  assert.equal(overlays.get(o.id), undefined);
});
