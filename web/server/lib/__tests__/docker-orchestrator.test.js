// Story 2-1 容器资源限额：docker-orchestrator 安全/限额属性单测（不触达 docker.sock）
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContainerSpec, PREFIX } from '../docker-orchestrator.js';

test('2-1: ffmpeg 容器丢弃全部 Linux capabilities', () => {
  const spec = buildContainerSpec({ name: 't1', cmd: ['-i', 'src', '-c', 'copy', 'out'] });
  assert.deepEqual(spec.HostConfig.CapDrop, ['ALL']);
});

test('2-1: ffmpeg 容器根只读 + /tmp 可写 tmpfs（无执行/无 suid）', () => {
  const spec = buildContainerSpec({ name: 't2', cmd: ['-i', 'src'] });
  assert.equal(spec.HostConfig.ReadonlyRootfs, true);
  assert.match(spec.HostConfig.Tmpfs['/tmp'], /rw,noexec,nosuid/);
});

test('2-1: ffmpeg 容器设置 CPU/内存限额（跟随参数）', () => {
  const spec = buildContainerSpec({ name: 't3', cmd: ['-i', 'src'], cpuLimit: 2, memLimit: '256m' });
  assert.equal(spec.HostConfig.Memory, 256 * 1024 * 1024);
  assert.equal(spec.HostConfig.NanoCpus, 2_000_000_000);
});

test('2-1: -threads 注入跟随 CPU 限额且幂等（不覆盖调用方显式值）', () => {
  const spec = buildContainerSpec({ name: 't4', cmd: ['-i', 'src'], cpuLimit: 4 });
  const i = spec.Cmd.indexOf('-threads');
  assert.ok(i >= 0, '应注入 -threads');
  assert.equal(spec.Cmd[i + 1], '4');

  // 调用方已指定 -threads 时不重复注入、不覆盖
  const spec2 = buildContainerSpec({ name: 't5', cmd: ['-threads', '8', '-i', 'src'], cpuLimit: 4 });
  assert.equal(spec2.Cmd.filter((c) => c === '-threads').length, 1);
  assert.equal(spec2.Cmd[spec2.Cmd.indexOf('-threads') + 1], '8');
});

test('2-1: bind 挂载 media/config 只读、record 可写', () => {
  const spec = buildContainerSpec({ name: 't6', cmd: ['-i', 'src'] });
  const binds = spec.HostConfig.Binds;
  assert.ok(binds.some((b) => b.endsWith('/media:ro')), 'media 应只读');
  assert.ok(binds.some((b) => b.endsWith('/config:ro')), 'config 应只读');
  assert.ok(binds.some((b) => b.endsWith('/record') && !b.endsWith(':ro')), 'record 应可写');
});

test('2-1: 非法 memLimit 回退默认 512m', () => {
  const spec = buildContainerSpec({ name: 't7', cmd: ['-i', 'x'], memLimit: 'bogus' });
  assert.equal(spec.HostConfig.Memory, 512 * 1024 * 1024);
});

test('2-1: 容器名前缀约定', () => {
  assert.equal(PREFIX, 'lp-');
});
