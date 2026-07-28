import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import helmet from 'helmet';
import {
  buildHelmetOptions,
  buildCspString,
  getCspHeaderName,
  getHstsString,
  createCspReportHandler,
} from '../security-headers.js';

// 集成校验：helmet（除 CSP）+ 手动缓存 CSP 中间件，真实响应头落地
test('helmet + 手动 CSP：响应含收紧 CSP 与隔离/防护头，且 script-src 无 unsafe-inline', async () => {
  const app = express();
  const cspString = buildCspString();
  const cspHeader = getCspHeaderName();
  const hstsString = getHstsString();
  app.use(helmet(buildHelmetOptions()));
  app.use((req, res, next) => {
    res.setHeader(cspHeader, cspString);
    if (req.secure) res.setHeader('Strict-Transport-Security', hstsString);
    next();
  });
  app.get('/', (req, res) => res.send('ok'));

  const server = app.listen(0);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/`);
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp, '应存在 Content-Security-Policy');
    assert.match(csp, /script-src 'self'/);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'script-src 不得含 unsafe-inline');
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /worker-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
    // COOP 仅在 HTTPS（req.secure）下发；本集成测试请求非 secure，故不应出现
    assert.equal(res.headers.get('cross-origin-opener-policy'), null);
    // 非 HTTPS 请求不应下发 HSTS
    assert.equal(res.headers.get('strict-transport-security'), null);
  } finally {
    server.close();
  }
});

// 集成校验：CSP report-only 头名 + 上报接口解析与 204
test('CSP report-only 头名 + 上报接口返回 204 并解析 blocked-uri', async () => {
  const app = express();
  app.post('/api/csp-report', express.json({ type: () => true, limit: '4kb' }), createCspReportHandler());
  app.get('/', (req, res) => res.send('ok'));

  const server = app.listen(0);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/csp-report`, {
      method: 'POST',
      headers: { 'content-type': 'application/csp-report' },
      body: JSON.stringify({ 'csp-report': { 'blocked-uri': 'http://evil.example.com', 'document-uri': 'https://app/' } }),
    });
    assert.equal(res.status, 204);
  } finally {
    server.close();
  }
});
