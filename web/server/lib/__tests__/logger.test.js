// Story 2-2：结构化日志 + requestId + 敏感字段脱敏
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pino from 'pino';
import pinoHttp from 'pino-http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, unlinkSync } from 'node:fs';
import { createLogger, SENSITIVE_PATHS } from '../logger.js';
import { requestIdMiddleware } from '../error-envelope.js';

// 基于临时文件的目的地（pino.destination 支持文件路径，sync 模式即时落盘）
// 避免普通 Writable 作为 destination 时 child logger 异步写入难以捕获的问题。
function tmpSink() {
  const file = join(tmpdir(), `lp-logtest-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  const dest = pino.destination({ dest: file, sync: true, append: false });
  return { file, dest };
}

function readSink(file) {
  try {
    return readFileSync(file, 'utf8');
  } finally {
    try { unlinkSync(file); } catch { /* ignore */ }
  }
}

function parseLines(s) {
  return s.split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

test('logger 输出结构化 JSON 且含 time 字段', () => {
  const { file, dest } = tmpSink();
  const log = createLogger({ stream: dest, level: 'info' });
  log.info({ component: 'test', foo: 'bar' }, 'hello');
  const lines = parseLines(readSink(file));
  const last = lines.at(-1);
  assert.equal(last.component, 'test');
  assert.equal(last.foo, 'bar');
  assert.equal(last.msg, 'hello');
  assert.ok(typeof last.time === 'number');
});

test('敏感字段被 redact（顶层/嵌套/通配）', () => {
  const { file, dest } = tmpSink();
  const log = createLogger({ stream: dest, level: 'info' });
  log.info({
    user: 'admin',
    password: 'supersecret',
    token: 'abc123',
    nested: { secret: 'topsecret', other: 'keep' },
  });
  const raw = readSink(file);
  const last = parseLines(raw).at(-1);
  assert.equal(last.password, '[REDACTED]');
  assert.equal(last.token, '[REDACTED]');
  assert.equal(last.nested.secret, '[REDACTED]');
  assert.equal(last.user, 'admin');
  assert.equal(last.nested.other, 'keep');
  // 明文不得出现
  assert.ok(!raw.includes('supersecret'));
  assert.ok(!raw.includes('topsecret'));
});

test('pino-http 访问日志带 reqId 且脱敏认证头', async () => {
  const { file } = tmpSink();
  const dest = pino.destination({ dest: file, sync: true, append: false });
  const app = express();
  app.use(requestIdMiddleware);
  // 自建 pino 实例（带 redact + file dest），与 index.js 用同一套脱敏路径与 genReqId/customProps
  app.use(pinoHttp({
    level: 'info',
    redact: { paths: SENSITIVE_PATHS, censor: '[REDACTED]', remove: false },
    genReqId: (req) => req.id,
    customProps: (req) => ({ reqId: req.id }),
  }, dest));
  app.get('/ping', (req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/ping`, {
    headers: { cookie: 'session=xyz', authorization: 'Bearer tok' },
  });
  const rid = res.headers.get('x-request-id');
  await res.json();
  await new Promise((r) => server.close(r));
  const raw = readSink(file);
  const lines = parseLines(raw);
  const access = lines.find((l) => l.reqId);
  // 请求链路：响应头带回的 X-Request-Id 应出现在访问日志中（关联溯源，AC: 每条含 requestId）
  assert.ok(rid, '响应应带回 X-Request-Id');
  assert.ok(access, '访问日志应含 reqId 字段');
  assert.equal(access.reqId, rid);
  // 脱敏（AC: 日志中无明文敏感字段）
  assert.ok(!raw.includes('session=xyz'), 'cookie 明文不应出现在日志');
  assert.ok(!raw.includes('Bearer tok'), 'authorization 明文不应出现在日志');
  assert.ok(raw.includes('[REDACTED]'), '敏感头应被 redact 为 [REDACTED]');
});

test('404 响应体含 requestId（错误溯源闭环）', async () => {
  const app = express();
  app.use(requestIdMiddleware);
  app.use('/api', (req, res) => {
    res.status(404).json({ requestId: req.id, error: 'Not Found' });
  });
  const server = app.listen(0);
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/missing`);
  const body = await res.json();
  await new Promise((r) => server.close(r));
  assert.equal(res.status, 404);
  assert.ok(body.requestId, '响应应含 requestId 以便关联日志');
  assert.equal(res.headers.get('x-request-id'), body.requestId);
});
