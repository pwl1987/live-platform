import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runJob, buildFfmpegArgs, parseMemoryToBytes, buildQuotaPrefix, __setQuotaPrefix } from './job-runner.js';

// 测试以 node 作为“ffmpeg 替身”：FFMPEG_BIN 指向 stub-bin.mjs（剥离 -threads 后 re-exec node）
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUB_BIN = path.join(__dirname, '__fixtures__', 'stub-bin.mjs');
try {
  fs.chmodSync(STUB_BIN, 0o755);
} catch {
  /* 某些平台忽略 */
}
process.env.FFMPEG_BIN = STUB_BIN;

const STUB = path.join(__dirname, '__fixtures__', 'stub.mjs');

test('buildFfmpegArgs 缺省时注入 -threads 于首位', () => {
  const args = buildFfmpegArgs(['-i', 'x', '-c', 'copy', 'out.mp4']);
  assert.ok(args.includes('-threads'));
  assert.equal(args.indexOf('-threads'), 0);
});

test('buildFfmpegArgs 尊重调用方已显式 -threads', () => {
  const args = buildFfmpegArgs(['-threads', '4', '-i', 'x']);
  assert.equal(args.filter((a) => a === '-threads').length, 1);
});

test('runJob 成功退出返回 done 并捕获 stdout/stderr', async () => {
  const res = await runJob({ id: 'j1', cmd: [STUB, 'echo'] });
  assert.equal(res.status, 'done');
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /STDOUT-OK/);
  assert.match(res.stderr, /STDERR-OK/);
});

test('runJob 非零退出返回 error', async () => {
  const res = await runJob({ id: 'j2', cmd: [STUB, 'fail'] });
  assert.equal(res.status, 'error');
  assert.equal(res.exitCode, 1);
});

test('runJob 超时强杀返回 error', async () => {
  const res = await runJob({ id: 'j3', cmd: [STUB, 'sleep'], timeoutMs: 300 });
  assert.equal(res.status, 'error');
});

test('runJob 向子进程注入 LP_JOB_ID（供 reaper adopt）', async () => {
  const res = await runJob({ id: 'job-xyz', cmd: [STUB, 'env'] });
  assert.equal(res.status, 'done');
  assert.match(res.stdout, /LP_JOB_ID=job-xyz/);
});

test('runJob 注入 LP_JOB_TYPE（默认 unknown）', async () => {
  const res = await runJob({ id: 'jt1', cmd: [STUB, 'env'] });
  assert.equal(res.status, 'done');
  assert.match(res.stdout, /LP_JOB_TYPE=unknown/);
});

test('runJob 注入显式 jobType', async () => {
  const res = await runJob({ id: 'jt2', cmd: [STUB, 'env'], jobType: 'insert' });
  assert.equal(res.status, 'done');
  assert.match(res.stdout, /LP_JOB_TYPE=insert/);
});

test('parseMemoryToBytes 解析各单位与非法输入', () => {
  assert.equal(parseMemoryToBytes('512m'), 512 * 1024 * 1024);
  assert.equal(parseMemoryToBytes('1g'), 1024 ** 3);
  assert.equal(parseMemoryToBytes('2G'), 2 * 1024 ** 3);
  assert.equal(parseMemoryToBytes('1024'), 1024);
  assert.equal(parseMemoryToBytes('1k'), 1024);
  assert.equal(parseMemoryToBytes('bad'), null);
  assert.equal(parseMemoryToBytes(null), null);
  assert.equal(parseMemoryToBytes(''), null);
});

test('buildQuotaPrefix：cpuLimit 不再经 cpulimit 包装（已移除，仅 memLimit 经 prlimit）', () => {
  // cpulimit 会对 ffmpeg 子进程反复发 SIGSTOP/SIGCONT 导致 RTMP 推流握手卡死，已于 FR-8 重构中移除；
  // 故 cpuLimit 不再影响前缀，仅 memLimit + 存在的 prlimitBin 才会生成 prlimit 包装。
  const p = buildQuotaPrefix({ cpuLimit: 2, cpulimitBin: STUB_BIN, prlimitBin: '/nonexistent-pr' });
  assert.deepEqual(p, []);
});

test('buildQuotaPrefix：memLimit 经 prlimit --as 包装（字节）', () => {
  const p = buildQuotaPrefix({ memLimit: '512m', cpulimitBin: '/nonexistent-cpu', prlimitBin: STUB_BIN });
  assert.deepEqual(p, [STUB_BIN, `--as=${512 * 1024 * 1024}`, '--']);
});

test('buildQuotaPrefix：二进制缺失/非法时优雅降级省略', () => {
  assert.deepEqual(buildQuotaPrefix({ cpuLimit: 2, cpulimitBin: '/nonexistent-cpu' }), []);
  assert.deepEqual(buildQuotaPrefix({ memLimit: 'bad', prlimitBin: STUB_BIN }), []);
  assert.deepEqual(buildQuotaPrefix({}), []);
});

test('runJob 应用配额前缀：前缀存在时以入口二进制为 command（cancel 经其转发）', async () => {
  __setQuotaPrefix(() => ['/nonexistent-quota-bin']);
  try {
    const res = await runJob({ id: 'jq', cmd: [STUB, 'echo'] });
    assert.equal(res.status, 'error'); // 入口二进制不存在 → spawn 失败
  } finally {
    __setQuotaPrefix(null); // 复位，避免影响其他用例
  }
});

test('buildFfmpegArgs：-threads 跟随传入 cpuLimit（与 cpulimit 核数同源）', () => {
  const a = buildFfmpegArgs(['-i', 'x'], 4);
  assert.equal(a[0], '-threads');
  assert.equal(a[1], '4');
});

test('runJob 配额二进制缺失时降级为仅 -threads 仍成功（FR-8.1/8.2 降级）', async () => {
  __setQuotaPrefix(() => []); // 模拟 cpulimit/prlimit 二进制缺失 → 省略前缀
  try {
    const res = await runJob({ id: 'jq2', cmd: [STUB, 'echo'], cpuLimit: 2, memLimit: '512m' });
    assert.equal(res.status, 'done'); // 不报错，ffmpeg 直接以 -threads 运行
  } finally {
    __setQuotaPrefix(null);
  }
});
