// A4 CSRF 端到端：自建 app 验证 /api/csrf-token 签发 + 已认证写请求 token 校验
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { auth, csrfProtection, CSRF_COOKIE, issueCsrfToken } from '../../routes/_shared.js';

function listen(app, fn) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, async () => {
      try { await fn(srv.address().port); resolve(); } catch (e) { reject(e); } finally { srv.close(); }
    });
  });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  // 模拟已登录（CSRF 仅对 authed 请求校验）
  app.use((req, res, next) => { req.session = { user: { role: 'admin' } }; next(); });
  app.get('/api/csrf-token', auth, (req, res) => {
    const t = issueCsrfToken();
    res.cookie(CSRF_COOKIE, t, { path: '/api', sameSite: 'lax', httpOnly: false });
    res.json({ token: t });
  });
  app.use('/api', csrfProtection(true));
  app.post('/api/change-password', auth, (req, res) => res.json({ ok: true }));
  app.post('/api/login', (req, res) => res.json({ ok: true })); // 免 CSRF 路径
  return app;
}

test('已认证写缺 token → 403，带 token → 200（double-submit）', async () => {
  await listen(buildApp(), async (port) => {
    const base = `http://127.0.0.1:${port}`;
    const tokRes = await fetch(`${base}/api/csrf-token`);
    assert.equal(tokRes.status, 200);
    const { token } = await tokRes.json();
    assert.match(token, /^[0-9a-f]{64}$/);
    const setCookie = tokRes.headers.get('set-cookie') || '';
    assert.match(setCookie, new RegExp(CSRF_COOKIE));

    const noTok = await fetch(`${base}/api/change-password`, { method: 'POST', headers: { cookie: setCookie } });
    assert.equal(noTok.status, 403);

    const withTok = await fetch(`${base}/api/change-password`, {
      method: 'POST', headers: { cookie: setCookie, 'x-csrf-token': token },
    });
    assert.equal(withTok.status, 200);
  });
});

test('免 CSRF 路径 /login 不被拦截（返回 200 而非 403）', async () => {
  await listen(buildApp(), async (port) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST' });
    assert.equal(r.status, 200);
  });
});
