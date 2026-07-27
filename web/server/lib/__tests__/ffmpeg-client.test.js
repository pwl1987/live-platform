import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildJobMessage, submitJob, cancelJob, queryJob, getCapabilities } from '../ffmpeg-client.js';

test('buildJobMessage 产出合法 NDJSON 且含 id/cmd/env', () => {
  const msg = JSON.parse(buildJobMessage({ id: 'j1', cmd: ['-i', 'x'], env: { A: '1' } }));
  assert.equal(msg.id, 'j1');
  assert.deepEqual(msg.cmd, ['-i', 'x']);
  assert.equal(msg.env.A, '1');
});

test('buildJobMessage 透传 type 字段（2-3 协议）', () => {
  const msg = JSON.parse(buildJobMessage({ id: 'j2', cmd: ['-i', 'x'], type: 'transcode', env: {} }));
  assert.equal(msg.type, 'transcode');
});

test('buildJobMessage 缺 cmd 抛错', () => {
  assert.throws(() => buildJobMessage({ id: 'j' }), /cmd/);
});

test('buildJobMessage 无 timeoutMs 时不带该字段', () => {
  const msg = JSON.parse(buildJobMessage({ id: 'j', cmd: ['x'] }));
  assert.equal(msg.timeoutMs, undefined);
});

test('buildJobMessage 透传 cpuLimit/memLimit（FR-8.3）', () => {
  const msg = JSON.parse(buildJobMessage({ id: 'j', cmd: ['x'], cpuLimit: 2, memLimit: '512m', env: {} }));
  assert.equal(msg.cpuLimit, 2);
  assert.equal(msg.memLimit, '512m');
});

test('buildJobMessage 缺 quota 时不带 quota 字段', () => {
  const msg = JSON.parse(buildJobMessage({ id: 'j', cmd: ['x'] }));
  assert.equal(msg.cpuLimit, undefined);
  assert.equal(msg.memLimit, undefined);
});

test('submitJob 连接失败直接 reject（不回退 docker.sock）', async () => {
  const sock = path.join(os.tmpdir(), `lp-nonexistent-${Date.now()}.sock`);
  await assert.rejects(submitJob({ id: 'j', cmd: ['x'], sock }), /禁用 raw docker.sock 回退/);
});

test('submitJob 正常收到 accepted 与 done', async () => {
  const sock = path.join(os.tmpdir(), `lp-svc-${process.pid}.sock`);
  try {
    fs.unlinkSync(sock);
  } catch {
    /* 不存在忽略 */
  }
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) {
        const job = JSON.parse(buf.slice(0, buf.indexOf('\n')));
        s.write(JSON.stringify({ id: job.id, status: 'accepted' }) + '\n');
        s.write(JSON.stringify({ id: job.id, status: 'done', exitCode: 0, stdout: 'OK' }) + '\n');
        s.end();
      }
    });
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    const res = await submitJob({ id: 'happy', cmd: ['-i', 'x'], sock });
    assert.equal(res.status, 'done');
    assert.equal(res.exitCode, 0);
    assert.equal(res.events[0].status, 'accepted');
    assert.equal(res.events[1].status, 'done');
  } finally {
    server.close();
    try {
      fs.unlinkSync(sock);
    } catch {
      /* 忽略 */
    }
  }
});

test('cancelJob 取消在跑 job 收到 cancelled 终态', async () => {
  const sock = path.join(os.tmpdir(), `lp-cancel-${process.pid}.sock`);
  try {
    fs.unlinkSync(sock);
  } catch {
    /* 不存在忽略 */
  }
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) {
        const job = JSON.parse(buf.slice(0, buf.indexOf('\n')));
        if (job.type === 'cancel') {
          s.write(JSON.stringify({ id: job.id, status: 'cancelling' }) + '\n');
          s.write(JSON.stringify({ id: job.id, status: 'cancelled', signal: 'SIGTERM' }) + '\n');
          s.end();
        }
      }
    });
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    const res = await cancelJob({ id: 'c1', sock });
    assert.equal(res.status, 'cancelled');
    assert.equal(res.signal, 'SIGTERM');
  } finally {
    server.close();
    try {
      fs.unlinkSync(sock);
    } catch {
      /* 忽略 */
    }
  }
});

test('getCapabilities 返回服务侧硬件加速列表（R3）', async () => {
  const sock = path.join(os.tmpdir(), `lp-cap-${process.pid}.sock`);
  try {
    fs.unlinkSync(sock);
  } catch {
    /* 不存在忽略 */
  }
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) {
        const job = JSON.parse(buf.slice(0, buf.indexOf('\n')));
        if (job.type === 'capabilities') {
          s.write(JSON.stringify({ id: 'capabilities', status: 'ok', hwaccels: ['cuda', 'vaapi'] }) + '\n');
          s.end();
        }
      }
    });
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    const caps = await getCapabilities({ sock });
    assert.deepEqual(caps.hwaccels, ['cuda', 'vaapi']);
  } finally {
    server.close();
    try {
      fs.unlinkSync(sock);
    } catch {
      /* 忽略 */
    }
  }
});

test('queryJob 返回 registry 状态', async () => {
  const sock = path.join(os.tmpdir(), `lp-query-${process.pid}.sock`);
  try {
    fs.unlinkSync(sock);
  } catch {
    /* 不存在忽略 */
  }
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) {
        const job = JSON.parse(buf.slice(0, buf.indexOf('\n')));
        if (job.type === 'query') {
          s.write(JSON.stringify({ id: job.id, status: 'running', pid: 999 }) + '\n');
          s.end();
        }
      }
    });
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    const st = await queryJob({ id: 'q1', sock });
    assert.equal(st.status, 'running');
    assert.equal(st.pid, 999);
  } finally {
    server.close();
    try {
      fs.unlinkSync(sock);
    } catch {
      /* 忽略 */
    }
  }
});

test('queryJob 超时：服务连接后无响应应 reject（R3 超时保护）', async () => {
  const sock = path.join(os.tmpdir(), `lp-query-timeout-${process.pid}.sock`);
  try { fs.unlinkSync(sock); } catch { /* 忽略 */ }
  // 接受连接但不写任何响应，制造「ffmpeg 返回非约定消息 / 无响应」的挂起场景
  const server = net.createServer(() => { });
  await new Promise((r) => server.listen(sock, r));
  try {
    await assert.rejects(
      () => queryJob({ id: 'qt', sock, timeoutMs: 150 }),
      /超时/,
    );
  } finally {
    server.close();
    try { fs.unlinkSync(sock); } catch { /* 忽略 */ }
  }
});
