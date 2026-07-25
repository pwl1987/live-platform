// CORS 白名单单测（Story 1-4 / H-03）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCorsOrigins,
  isWellFormedOrigin,
  classifyCorsEntry,
  buildCorsOptions,
} from '../cors-config.js';

const savedEnv = { ...process.env };

function withEnv(patch, fn) {
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  Object.assign(process.env, patch);
  try {
    return fn();
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

function allowFor(opt, origin) {
  let r = 'unset';
  opt.origin(origin, (_, allowed) => { r = allowed; });
  return r;
}

test('parseCorsOrigins: 逗号分隔、去空白、去引号、过滤空项', () => {
  assert.deepEqual(
    parseCorsOrigins(' https://a.example.com , "https://b.example.com", , https://c.example.com '),
    ['https://a.example.com', 'https://b.example.com', 'https://c.example.com'],
  );
});

test('parseCorsOrigins: 空/非字符串返回空数组', () => {
  assert.deepEqual(parseCorsOrigins(''), []);
  assert.deepEqual(parseCorsOrigins(undefined), []);
  assert.deepEqual(parseCorsOrigins(null), []);
});

test('isWellFormedOrigin: 仅完整 http(s) origin 合法', () => {
  assert.equal(isWellFormedOrigin('https://console.example.com'), true);
  assert.equal(isWellFormedOrigin('http://localhost:5173'), true);
  assert.equal(isWellFormedOrigin('ftp://x.com'), false);
  assert.equal(isWellFormedOrigin('https://x.com/path'), false); // 带 path
  assert.equal(isWellFormedOrigin('not-a-url'), false);
  assert.equal(isWellFormedOrigin('javascript:alert(1)'), false);
});

test('isWellFormedOrigin: 拒绝 query/hash/控制字符/IP 字面量/超长', () => {
  assert.equal(isWellFormedOrigin('https://x.com?y=1'), false); // query
  assert.equal(isWellFormedOrigin('https://x.com#frag'), false); // hash
  assert.equal(isWellFormedOrigin('https://x.com\r\n'), false); // CRLF 注入
  assert.equal(isWellFormedOrigin('http://127.0.0.1:3000'), false); // IP 字面量
  assert.equal(isWellFormedOrigin('http://[::1]:3000'), false); // IPv6 字面量
  assert.equal(isWellFormedOrigin('x'.repeat(3000)), false); // 超长
});

test('classifyCorsEntry: 安全泛域名合法，危险通配拒绝', () => {
  assert.deepEqual(classifyCorsEntry('*.example.com'), { type: 'wildcard', base: 'example.com' });
  assert.equal(classifyCorsEntry('*').type, 'invalid'); // 全局通配
  assert.equal(classifyCorsEntry('*.com').type, 'invalid'); // TLD 级通配
  assert.equal(classifyCorsEntry('**.example.com').type, 'invalid'); // 多重通配
  assert.equal(classifyCorsEntry('*.127.0.0.1').type, 'invalid'); // 通配 IP
});

test('buildCorsOptions: 精确 + 安全泛域名命中，畸形/兄弟域拒绝', () => {
  withEnv({ CORS_ORIGINS: 'https://app.example.com, *.example.com' }, () => {
    const opt = buildCorsOptions();
    assert.equal(allowFor(opt, 'https://app.example.com'), true); // 精确
    assert.equal(allowFor(opt, 'https://admin.example.com'), true); // 泛域名子域
    assert.equal(allowFor(opt, 'https://example.com'), false); // apex 需单独配置
    assert.equal(allowFor(opt, 'https://evil.example.com.au'), false); // 兄弟域
    assert.equal(allowFor(opt, 'https://app.example.com:8080'), false); // 端口篡改=不同 origin
    assert.equal(allowFor(opt, 'http://127.0.0.1'), false); // IP 不命中
  });
});

test('buildCorsOptions: 默认白名单为空 → 仅同源', () => {
  withEnv({}, () => {
    const opt = buildCorsOptions();
    assert.equal(opt.summary, 'SAME_ORIGIN_ONLY');
    assert.equal(allowFor(opt, undefined), true); // 同源/curl
    assert.equal(allowFor(opt, 'https://evil.example.com'), false);
  });
});

test('buildCorsOptions: 配置 CORS_ORIGINS 后白名单内放行、外拒绝', () => {
  withEnv({ CORS_ORIGINS: 'https://console.example.com, http://localhost:5173' }, () => {
    const opt = buildCorsOptions();
    assert.equal(opt.summary, 'WHITELIST(2)');
    assert.equal(allowFor(opt, 'https://console.example.com'), true);
    assert.equal(allowFor(opt, 'http://localhost:5173'), true);
    assert.equal(allowFor(opt, 'https://evil.example.com'), false);
  });
});

test('buildCorsOptions: 非法 origin 被忽略，仅保留合法项', () => {
  withEnv({ CORS_ORIGINS: 'https://good.example.com, ftp://bad.com, not-url, *' }, () => {
    const opt = buildCorsOptions();
    assert.equal(opt.summary, 'WHITELIST(1)');
    assert.equal(allowFor(opt, 'https://good.example.com'), true);
    assert.equal(allowFor(opt, 'ftp://bad.com'), false);
  });
});

test('buildCorsOptions: CORS_ALLOW_ALL=true 非生产反射任意来源', () => {
  withEnv({ CORS_ALLOW_ALL: 'true' }, () => {
    const opt = buildCorsOptions();
    assert.equal(opt.summary, 'ALLOW_ALL');
    assert.equal(allowFor(opt, 'https://anything.example.com'), true);
  });
});

test('buildCorsOptions: 生产环境 CORS_ALLOW_ALL=true 启动失败', () => {
  withEnv({ CORS_ALLOW_ALL: 'true', ENV_MODE: 'production' }, () => {
    assert.throws(() => buildCorsOptions(), /生产环境禁止 CORS_ALLOW_ALL/);
  });
});

test('buildCorsOptions: maxAge 预检缓存已配置', () => {
  withEnv({}, () => {
    const opt = buildCorsOptions();
    assert.equal(opt.maxAge, 86400);
  });
});

test('buildCorsOptions.getStats: 计数与一致性指纹自包含', () => {
  withEnv({ CORS_ORIGINS: 'https://a.example.com, *.example.com' }, () => {
    const opt = buildCorsOptions();
    assert.equal(allowFor(opt, 'https://a.example.com'), true);
    assert.equal(allowFor(opt, 'https://evil.other.com'), false); // 非白名单 → 拒绝
    const s = opt.getStats();
    assert.equal(s.whitelistCount, 2);
    assert.equal(s.allowedTotal, 1);
    assert.equal(s.deniedTotal, 1);
    assert.match(s.fingerprint, /^[0-9a-f]{12}$/);
  });
});
