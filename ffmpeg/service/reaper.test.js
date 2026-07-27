import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJobId, listProcEnvs, discoverRunningJobs } from './reaper.js';

test('parseJobId 从 environ 解析 jobId', () => {
  const env = 'PATH=/x\0LP_JOB_MARKER=live-platform\0LP_JOB_ID=abc-123\0';
  assert.equal(parseJobId(env), 'abc-123');
});

test('parseJobId 无标记/空值返回 null', () => {
  assert.equal(parseJobId('PATH=/x\0HOME=/root'), null);
  assert.equal(parseJobId(''), null);
});

test('discoverRunningJobs 扫描伪 /proc 仅发现带标记进程', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  fs.mkdirSync(path.join(root, '100'));
  fs.writeFileSync(path.join(root, '100', 'environ'), 'LP_JOB_MARKER=live-platform\0LP_JOB_ID=job-A\0');
  fs.mkdirSync(path.join(root, '200'));
  fs.writeFileSync(path.join(root, '200', 'environ'), 'PATH=/usr\0');
  fs.mkdirSync(path.join(root, 'notapid')); // 非数字应跳过
  const jobs = discoverRunningJobs(root);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].pid, 100);
  assert.equal(jobs[0].jobId, 'job-A');
  fs.rmSync(root, { recursive: true, force: true });
});

test('discoverRunningJobs 多 job 场景', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  for (const [pid, id] of [['11', 'job-x'], ['22', 'job-y']]) {
    fs.mkdirSync(path.join(root, pid));
    fs.writeFileSync(path.join(root, pid, 'environ'), `LP_JOB_MARKER=live-platform\0LP_JOB_ID=${id}\0`);
  }
  const jobs = discoverRunningJobs(root);
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs.map((j) => j.jobId).sort(), ['job-x', 'job-y']);
  fs.rmSync(root, { recursive: true, force: true });
});
