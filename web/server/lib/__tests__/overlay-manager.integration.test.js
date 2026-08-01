// 集成测试：真实 express app 监听端口，验证 overlay filter 构建（B3 修复路径）
// 铁律四：overlay-manager.js 属对外 API 业务 lib 面，改动须带集成测试（禁止纯 Mock 单测代替）。
// 本用例真实启动 HTTP 服务并调用 buildOverlayFilter，覆盖合法 position 与越界 position 抛错。
//
// 隔离约定（Epic 6 AI-5 / 6-1 模式）：overlay-manager 模块加载即写 config/，
// 故 before 钩子注入隔离 CONFIG_PATH + HOST_CONFIG_PATH 临时目录后动态 import，
// 确保零真实 config/ 写入、无跨测试污染。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-overlay-it-'));
process.env.CONFIG_PATH = dir;
process.env.HOST_CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let buildOverlayFilter;
before(async () => {
  const m = await import('../overlay-manager.js');
  buildOverlayFilter = m.buildOverlayFilter;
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
