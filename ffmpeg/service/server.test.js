import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { watchAdoptedJobs, processJob } from './server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(__dirname, '__fixtures__', 'stub.mjs');

test('watchAdoptedJobs 在外部进程退出后将 adopt 项推进为 done（修复 AC3 未续报终态）', async () => {
  const child = spawn('node', [STUB, 'sleep', '3000']);
  const reg = new Map();
  reg.set('adopt-x', { status: 'adopted', pid: child.pid });
  const timer = watchAdoptedJobs({ registry: reg, intervalMs: 30 });
  child.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 150));
  clearInterval(timer);
  assert.equal(reg.get('adopt-x').status, 'done');
  assert.equal(reg.get('adopt-x').adopted, true);
});

test('watchAdoptedJobs 不触碰非 adopted 项', async () => {
  const reg = new Map();
  reg.set('other', { status: 'running' });
  const timer = watchAdoptedJobs({ registry: reg, intervalMs: 20 });
  await new Promise((r) => setTimeout(r, 80));
  clearInterval(timer);
  assert.equal(reg.get('other').status, 'running');
});

const STUB_BIN = path.join(__dirname, '__fixtures__', 'stub-bin.mjs');
try {
  fs.chmodSync(STUB_BIN, 0o755);
} catch {
  /* 某些平台忽略 */
}

function makeSock() {
  return { writes: [], destroyed: false, write(s) { this.writes.push(s); }, on() {} };
}
function lastMsg(s) {
  return s.writes.length ? JSON.parse(s.writes[s.writes.length - 1]) : null;
}
function waitUntil(fn, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const t = setInterval(() => {
      let v;
      try {
        v = fn();
      } catch {
        v = false;
      }
      if (v) {
        clearInterval(t);
        resolve(v);
      } else if (Date.now() - start > timeout) {
        clearInterval(t);
        reject(new Error('waitUntil timeout'));
      }
    }, 20);
  });
}

test('processJob submit 注入 LP_JOB_TYPE 并经 registry 追踪', async () => {
  process.env.FFMPEG_BIN = STUB_BIN;
  const { processJob } = await import('./server.js');
  const s = makeSock();
  processJob(JSON.stringify({ id: 't-type', cmd: [STUB, 'env'], jobType: 'fake-live' }), s);
  await waitUntil(() => lastMsg(s) && lastMsg(s).status === 'done');
  assert.equal(lastMsg(s).status, 'done');
  assert.match(lastMsg(s).stdout, /LP_JOB_TYPE=fake-live/);
});

test('processJob submit 透传顶层 type 到 ffmpeg 进程 LP_JOB_TYPE（2-3 协议）', async () => {
  process.env.FFMPEG_BIN = STUB_BIN;
  const { processJob } = await import('./server.js');
  const s = makeSock();
  processJob(JSON.stringify({ id: 't-type2', cmd: [STUB, 'env'], type: 'transcode' }), s);
  await waitUntil(() => lastMsg(s) && lastMsg(s).status === 'done');
  assert.match(lastMsg(s).stdout, /LP_JOB_TYPE=transcode/);
});

test('processJob cancel 回报 cancelled 终态（SIGTERM）', async () => {
  process.env.FFMPEG_BIN = STUB_BIN;
  const { processJob } = await import('./server.js');
  const s1 = makeSock();
  processJob(JSON.stringify({ id: 't-cancel', cmd: [STUB, 'sleep', '3000'] }), s1);
  await waitUntil(() => lastMsg(s1) && ['accepted', 'running'].includes(lastMsg(s1).status));
  const s2 = makeSock();
  processJob(JSON.stringify({ type: 'cancel', id: 't-cancel' }), s2);
  await waitUntil(() => lastMsg(s2) && lastMsg(s2).status === 'cancelled');
  assert.equal(lastMsg(s2).status, 'cancelled');
  assert.equal(lastMsg(s2).signal, 'SIGTERM');
});

test('processJob cancel 未知/未运行 id 回报 error', async () => {
  const { processJob } = await import('./server.js');
  const s = makeSock();
  processJob(JSON.stringify({ type: 'cancel', id: 'nope' }), s);
  await waitUntil(() => lastMsg(s));
  assert.equal(lastMsg(s).status, 'error');
});

test('processJob query 运行中返回 registry 状态', async () => {
  process.env.FFMPEG_BIN = STUB_BIN;
  const { processJob } = await import('./server.js');
  const s1 = makeSock();
  processJob(JSON.stringify({ id: 't-query', cmd: [STUB, 'sleep', '3000'] }), s1);
  await waitUntil(() => lastMsg(s1) && ['accepted', 'running'].includes(lastMsg(s1).status));
  const s3 = makeSock();
  processJob(JSON.stringify({ type: 'query', id: 't-query' }), s3);
  await waitUntil(() => lastMsg(s3));
  assert.ok(['accepted', 'running'].includes(lastMsg(s3).status));
});

test('processJob query 未知 id 返回 unknown', async () => {
  const { processJob } = await import('./server.js');
  const s = makeSock();
  processJob(JSON.stringify({ type: 'query', id: 'ghost' }), s);
  await waitUntil(() => lastMsg(s));
  assert.equal(lastMsg(s).status, 'unknown');
});

test('processJob capabilities 回报服务侧硬件加速列表（R3）', async () => {
  const { processJob } = await import('./server.js');
  const HWACCELS = path.join(__dirname, '__fixtures__', 'hwaccels-stub.mjs');
  const saved = process.env.FFMPEG_BIN;
  process.env.FFMPEG_BIN = HWACCELS;
  try {
    const s = makeSock();
    processJob(JSON.stringify({ type: 'capabilities' }), s);
    await waitUntil(() => lastMsg(s));
    assert.deepEqual(lastMsg(s).hwaccels, ['cuda', 'vaapi', 'vdpau']);
    assert.equal(lastMsg(s).status, 'ok');
  } finally {
    process.env.FFMPEG_BIN = saved;
  }
});
