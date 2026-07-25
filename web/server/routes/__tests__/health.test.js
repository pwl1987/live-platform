import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import healthRouter from '../health.js';

function start() {
  const app = express();
  app.use(healthRouter);
  const server = app.listen(0);
  return { server, port: server.address().port };
}

test('/healthz 存活探针恒返回 200', async () => {
  const { server, port } = start();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.status, 'ok');
    assert.ok(typeof body.ts === 'number');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('/health 就绪探针返回结构化检查（不依赖外部可达性）', async () => {
  const { server, port } = start();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    const body = await res.json();
    // 无论 ZLM/docker 是否可达，结构都应完整，且状态码为 200 或 503
    assert.ok([200, 503].includes(res.status), '应为 200 或 503');
    assert.ok(['ok', 'degraded'].includes(body.status));
    assert.ok(body.checks && body.checks.zlm, '应含 zlm 检查');
    assert.ok(body.checks && body.checks.docker, '应含 docker 检查');
    assert.ok(typeof body.checks.zlm.ok === 'boolean');
    assert.ok(typeof body.checks.docker.ok === 'boolean');
    assert.ok(typeof body.ts === 'number');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
