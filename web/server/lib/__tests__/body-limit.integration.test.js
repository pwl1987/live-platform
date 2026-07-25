// 集成测试：真实 express + multer 验证 1mb body 上限与上传 fileFilter 拒绝
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import multer from 'multer';
import { requestIdMiddleware, errorEnvelope, httpStatusFromError } from '../error-envelope.js';
import { makeFileFilter, getUploadConfig } from '../upload-validation.js';
const MEDIA_ALLOWED_EXT = getUploadConfig().mediaExt;

function buildApp() {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.post('/api/json', (req, res) => res.json({ ok: true, size: JSON.stringify(req.body).length }));
  const up = multer({ storage: multer.memoryStorage(), fileFilter: makeFileFilter(MEDIA_ALLOWED_EXT) });
  app.post('/api/upload', up.single('file'), (req, res) => res.json({ ok: true, name: req.file?.originalname }));
  // 全局错误处理（与 index.js 一致）
  app.use((err, req, res, _next) => {
    const status = httpStatusFromError(err);
    res.status(status).json(errorEnvelope(status, err.message || 'Internal Server Error', req));
  });
  return app;
}

function listen(app, fn) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, async () => {
      try { await fn(srv.address().port); resolve(); } catch (e) { reject(e); }
      finally { srv.close(); }
    });
  });
}

test('超过 1mb 的 JSON 请求被 413 拒绝且返回统一信封', async () => {
  const app = buildApp();
  await listen(app, async (port) => {
    const big = 'x'.repeat(1024 * 1024 + 10); // > 1mb
    const r = await fetch(`http://127.0.0.1:${port}/api/json`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: big }),
    });
    assert.equal(r.status, 413);
    const body = await r.json();
    assert.equal(body.code, 413);
    assert.ok(body.requestId);
    assert.match(body.message, /request entity too large|payload/i);
  });
});

test('合法小 JSON 请求正常处理', async () => {
  const app = buildApp();
  await listen(app, async (port) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/json`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
  });
});

test('伪装 exe（扩展名 .exe）上传被 400 拒绝', async () => {
  const app = buildApp();
  await listen(app, async (port) => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from([0x4d, 0x5a, 0x90])], { type: 'application/x-msdownload' }), 'evil.exe');
    const r = await fetch(`http://127.0.0.1:${port}/api/upload`, { method: 'POST', body: form });
    assert.equal(r.status, 400);
    const body = await r.json();
    assert.equal(body.code, 400);
    assert.equal(body.error, body.message);
  });
});

test('合法 png 上传通过 fileFilter', async () => {
  const app = buildApp();
  await listen(app, async (port) => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'logo.png');
    const r = await fetch(`http://127.0.0.1:${port}/api/upload`, { method: 'POST', body: form });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.name, 'logo.png');
  });
});
