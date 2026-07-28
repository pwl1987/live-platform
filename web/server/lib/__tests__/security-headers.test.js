import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCspDirectives,
  buildCspString,
  getCspHeaderName,
  getCspFingerprint,
  buildHelmetOptions,
  resolveCookieSameSite,
  resolveCookieSecure,
  buildSessionCookie,
  cookieSecureProdWarning,
  getHstsString,
  getSecurityPosture,
} from '../security-headers.js';

function withEnv(env, fn) {
  const prev = { ...process.env };
  for (const k of Object.keys(env)) process.env[k] = env[k];
  try {
    return fn();
  } finally {
    for (const k of Object.keys(env)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

test('buildCspDirectives: script-src 不含 unsafe-inline（XSS 主防护）', () => {
  const d = buildCspDirectives();
  assert.ok(d['script-src'].includes("'self'"));
  assert.ok(!d['script-src'].includes("'unsafe-inline'"));
});

test('buildCspDirectives: style-src 保留 unsafe-inline（AntD 运行时注入）', () => {
  assert.ok(buildCspDirectives()['style-src'].includes("'unsafe-inline'"));
});

test('buildCspDirectives: 点击劫持/插件/worker 加固', () => {
  const d = buildCspDirectives();
  assert.deepEqual(d['frame-ancestors'], ["'none'"]);
  assert.deepEqual(d['object-src'], ["'none'"]);
  assert.deepEqual(d['base-uri'], ["'self'"]);
  assert.ok(d['worker-src'].includes("'self'"));
});

test('buildCspDirectives: connect-src 默认放开 ws/wss/http/https', () => {
  const c = buildCspDirectives()['connect-src'];
  assert.ok(c.includes('ws:'));
  assert.ok(c.includes('wss:'));
  assert.ok(c.includes('http:'));
  assert.ok(c.includes('https:'));
});

test('buildCspDirectives: CSP_CONNECT_ALLOW_LIST 收紧 connect-src（不再含通配）', () => {
  withEnv({ CSP_CONNECT_ALLOW_LIST: 'https://pull.example.com, wss://stream.example.com' }, () => {
    const c = buildCspDirectives()['connect-src'];
    assert.ok(c.includes('https://pull.example.com'));
    assert.ok(c.includes('wss://stream.example.com'));
    assert.ok(!c.includes('http:'));
    assert.ok(!c.includes('ws:'));
  });
});

test('buildCspString: script-src 无 unsafe-inline，style-src 保留，含 frame-ancestors', () => {
  const s = buildCspString();
  assert.match(s, /script-src 'self'/);
  assert.ok(!/script-src[^;]*unsafe-inline/.test(s));
  assert.match(s, /style-src 'self' 'unsafe-inline'/);
  assert.match(s, /frame-ancestors 'none'/);
});

test('getCspHeaderName: report-only 模式用 Report-Only 头', () => {
  withEnv({ CSP_REPORT_ONLY: 'true' }, () => assert.equal(getCspHeaderName(), 'Content-Security-Policy-Report-Only'));
  withEnv({ CSP_REPORT_ONLY: 'false' }, () => assert.equal(getCspHeaderName(), 'Content-Security-Policy'));
});

test('getCspFingerprint: 12 位 hex', () => {
  assert.match(getCspFingerprint(), /^[0-9a-f]{12}$/);
});

test('buildHelmetOptions: 关闭内置 CSP，frameguard=deny，COEP 开关（COOP 改由 index.js 仅 HTTPS 下发）', () => {
  const o = buildHelmetOptions();
  assert.equal(o.contentSecurityPolicy, false);
  assert.equal(o.frameguard.action, 'deny');
  assert.equal(o.crossOriginOpenerPolicy, false); // 显式关闭 helmet 默认 COOP，改由 index.js 仅 HTTPS 下发
  assert.equal(o.crossOriginEmbedderPolicy, false);
  assert.deepEqual(o.permissionsPolicy.usb, []);
  assert.deepEqual(o.permissionsPolicy.payment, []);
});

test('buildHelmetOptions: COEP_ENABLE=true 开启 require-corp', () => {
  withEnv({ COEP_ENABLE: 'true' }, () => {
    assert.deepEqual(buildHelmetOptions().crossOriginEmbedderPolicy, { policy: 'require-corp' });
  });
});

test('resolveCookieSameSite: 默认 lax，strict/lax/none 保留，非法回落 lax', () => {
  withEnv({ COOKIE_SAMESITE: undefined }, () => assert.equal(resolveCookieSameSite(), 'lax'));
  withEnv({ COOKIE_SAMESITE: 'strict' }, () => assert.equal(resolveCookieSameSite(), 'strict'));
  withEnv({ COOKIE_SAMESITE: 'NONE' }, () => assert.equal(resolveCookieSameSite(), 'none'));
  withEnv({ COOKIE_SAMESITE: 'bogus' }, () => assert.equal(resolveCookieSameSite(), 'lax'));
});

test('resolveCookieSecure: 默认 auto，FORCE 优先，COOKIE_SECURE 覆盖', () => {
  withEnv({ COOKIE_SECURE: undefined, COOKIE_FORCE_SECURE: undefined }, () => assert.equal(resolveCookieSecure(), 'auto'));
  withEnv({ COOKIE_FORCE_SECURE: 'true' }, () => assert.equal(resolveCookieSecure(), true));
  withEnv({ COOKIE_SECURE: 'false' }, () => assert.equal(resolveCookieSecure(), false));
});

test('buildSessionCookie: HttpOnly 强制 true，sameSite/secure 来自解析', () => {
  withEnv({ COOKIE_SAMESITE: 'strict', COOKIE_FORCE_SECURE: 'true' }, () => {
    const c = buildSessionCookie();
    assert.equal(c.httpOnly, true);
    assert.equal(c.sameSite, 'strict');
    assert.equal(c.secure, true);
  });
});

test('cookieSecureProdWarning: 生产且未强制 Secure 返回告警', () => {
  withEnv({ ENV_MODE: 'production', COOKIE_SECURE: 'false', COOKIE_FORCE_SECURE: undefined }, () => {
    assert.match(cookieSecureProdWarning(), /生产环境建议启用 HTTPS/);
  });
});

test('cookieSecureProdWarning: 生产显式 Secure 或非生产不告警', () => {
  withEnv({ ENV_MODE: 'production', COOKIE_FORCE_SECURE: 'true' }, () => assert.equal(cookieSecureProdWarning(), null));
  withEnv({ ENV_MODE: 'development', COOKIE_SECURE: 'false' }, () => assert.equal(cookieSecureProdWarning(), null));
});

test('getHstsString: 默认 1 年 + includeSubDomains，可配 max-age 与 preload', () => {
  withEnv({ HSTS_MAX_AGE: undefined, HSTS_PRELOAD: undefined }, () => {
    assert.equal(getHstsString(), 'max-age=31536000; includeSubDomains');
  });
  withEnv({ HSTS_MAX_AGE: '86400', HSTS_PRELOAD: 'true' }, () => {
    assert.equal(getHstsString(), 'max-age=86400; includeSubDomains; preload');
  });
});

test('getSecurityPosture: 含 fingerprint 与策略摘要', () => {
  withEnv({ CSP_REPORT_ONLY: undefined }, () => {
    const p = getSecurityPosture();
    assert.match(p, /CSP=enforced/);
    assert.match(p, /fingerprint=[0-9a-f]{12}/);
  });
});
