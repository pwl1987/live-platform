// backup-restore 单测（tar 路径穿越/符号链接/越权纯函数）+ 集成（真实 tar 二进制）
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { sanitizeTarPath, validateTarEntries, inspectAndValidate, ALLOWED_RESTORE_ROOTS } from '../backup-restore.js';
import * as tar from 'tar';

test('sanitizeTarPath 规范化普通条目', () => {
  assert.equal(sanitizeTarPath('app/config/x'), 'app/config/x');
  assert.equal(sanitizeTarPath('a/./b'), 'a/b');
});

test('sanitizeTarPath 拒绝绝对路径', () => {
  assert.throws(() => sanitizeTarPath('/etc/passwd'), (e) => e.reason === 'ABSOLUTE_PATH');
});

test('sanitizeTarPath 拒绝 .. 穿越', () => {
  assert.throws(() => sanitizeTarPath('app/config/../../etc'), (e) => e.reason === 'PATH_TRAVERSAL');
});

test('validateTarEntries 接受范围内条目', () => {
  const r = validateTarEntries([
    { name: 'app/config/a', type: 'File' },
    { name: 'app/media/b', type: 'Directory' },
    { name: 'app/data/record/c', type: 'File' },
  ]);
  assert.equal(r.ok, true);
});

test('validateTarEntries 拒绝绝对路径条目', () => {
  assert.throws(() => validateTarEntries([{ name: '/etc/passwd', type: 'File' }]), (e) => e.reason === 'ABSOLUTE_PATH');
});

test('validateTarEntries 拒绝 .. 穿越条目', () => {
  assert.throws(() => validateTarEntries([{ name: 'app/config/../x', type: 'File' }]), (e) => e.reason === 'PATH_TRAVERSAL');
});

test('validateTarEntries 拒绝符号链接', () => {
  assert.throws(() => validateTarEntries([{ name: 'app/config/link', type: 'SymbolicLink' }]), (e) => e.reason === 'SPECIAL_FILE');
});

test('validateTarEntries 拒绝设备文件', () => {
  assert.throws(() => validateTarEntries([{ name: 'app/config/dev', type: 'CharacterDevice' }]), (e) => e.reason === 'SPECIAL_FILE');
});

test('validateTarEntries 拒绝越权目录', () => {
  assert.throws(() => validateTarEntries([{ name: 'etc/passwd', type: 'File' }]), (e) => e.reason === 'OUT_OF_SCOPE');
});

test('ALLOWED_RESTORE_ROOTS 覆盖备份源', () => {
  assert.deepEqual(ALLOWED_RESTORE_ROOTS, ['app/config', 'app/media', 'app/data/record']);
});

// ---------- 集成：用 tar 库打包（成员名确定，跨平台一致）----------
async function buildTar(members) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-test-'));
  const tarPath = path.join(dir, 'test.tar.gz');
  for (const [rel, content, isLink] of members) {
    const fp = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    if (isLink) fs.symlinkSync('/etc/passwd', fp); else fs.writeFileSync(fp, content);
  }
  // 用 tar 库打包；成员名严格等于传入的 rel（含 ../ 等，用于穿越用例）
  await tar.c({ file: tarPath, gzip: true, cwd: dir }, members.map(([rel]) => rel));
  return { tarPath, dir };
}

test('inspectAndValidate 接受干净备份包', async () => {
  const { tarPath, dir } = await buildTar([['app/config/test.json', '{}']]);
  const r = await inspectAndValidate(tarPath);
  assert.equal(r.ok, true);
  assert.ok(r.entries.length >= 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inspectAndValidate 拒绝路径穿越条目 (app/config/../escape)', async () => {
  const { tarPath, dir } = await buildTar([['app/config/../escape.txt', 'evil']]);
  const r = await inspectAndValidate(tarPath);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'PATH_TRAVERSAL');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inspectAndValidate 拒绝符号链接条目', async () => {
  const { tarPath, dir } = await buildTar([['app/config/link', '', true]]);
  const r = await inspectAndValidate(tarPath);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'SPECIAL_FILE');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inspectAndValidate 拒绝越权目录条目 (etc/x)', async () => {
  const { tarPath, dir } = await buildTar([['etc/x', 'y']]);
  const r = await inspectAndValidate(tarPath);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'OUT_OF_SCOPE');
  fs.rmSync(dir, { recursive: true, force: true });
});
