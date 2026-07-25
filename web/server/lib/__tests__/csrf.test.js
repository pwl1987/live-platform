// Story 2-x / A4 CSRF（NFR-SEC-03）：csrfProtection 中间件单测（不依赖真实 server）
import test from 'node:test';
import assert from 'node:assert/strict';
import { csrfProtection, issueCsrfToken, CSRF_COOKIE } from '../../routes/_shared.js';

function mockReq(over = {}) {
  const headers = over.headers || {};
  return {
    method: over.method || 'GET',
    path: over.path || '/',
    session: over.session,
    headers,
    get(name) {
      const k = String(name).toLowerCase();
      const key = Object.keys(headers).find((h) => h.toLowerCase() === k);
      return key ? headers[key] : undefined;
    },
  };
}

function mockRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status(c) { statusCode = c; return res; },
    json(b) { body = b; return res; },
    get statusCode() { return statusCode; },
    get body() { return body; },
  };
  return res;
}

function run(over, enabled = true) {
  const res = mockRes();
  let nexted = false;
  const next = () => { nexted = true; };
  const req = mockReq(over);
  csrfProtection(enabled)(req, res, next);
  return { res, nexted, status: res.statusCode, body: res.body };
}

test('issueCsrfToken: 64 位 hex', () => {
  assert.match(issueCsrfToken(), /^[0-9a-f]{64}$/);
});

test('CSRF 关闭：直接放行', () => {
  const r = run({ method: 'POST', path: '/rooms', session: { user: { role: 'admin' } } }, false);
  assert.equal(r.nexted, true);
});

test('安全方法(GET)放行', () => {
  const r = run({ method: 'GET', path: '/rooms', session: { user: { role: 'admin' } } });
  assert.equal(r.nexted, true);
});

test('免 CSRF 路径放行: /login /csrf-token /csp-report /hook/*', () => {
  for (const p of ['/login', '/csrf-token', '/csp-report', '/hook/on_publish']) {
    const r = run({ method: 'POST', path: p, session: { user: { role: 'admin' } } });
    assert.equal(r.nexted, true, `应跳过 ${p}`);
  }
});

test('未登录 POST 放行（无身份可冒用）', () => {
  const r = run({ method: 'POST', path: '/rooms', session: undefined });
  assert.equal(r.nexted, true);
});

test('已登录 POST 缺 token → 403', () => {
  const r = run({ method: 'POST', path: '/rooms', session: { user: { role: 'admin' } } });
  assert.equal(r.nexted, false);
  assert.equal(r.status, 403);
});

test('已登录 POST cookie==header → 放行', () => {
  const tok = 'abc123';
  const r = run({
    method: 'POST', path: '/rooms', session: { user: { role: 'admin' } },
    headers: { cookie: `${CSRF_COOKIE}=${tok}`, 'x-csrf-token': tok },
  });
  assert.equal(r.nexted, true);
});

test('已登录 POST cookie!=header → 403', () => {
  const r = run({
    method: 'POST', path: '/rooms', session: { user: { role: 'admin' } },
    headers: { cookie: `${CSRF_COOKIE}=a`, 'x-csrf-token': 'b' },
  });
  assert.equal(r.status, 403);
});
