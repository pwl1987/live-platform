// upload-validation 纯逻辑单测（需 file-type 安装；缺失时 TYPE_MISMATCH 分支降级跳过）
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getExt, isGzip, makeFileFilter, validateMagic, BACKUP_ALLOWED_EXT, getUploadConfig,
} from '../upload-validation.js';
const MEDIA_ALLOWED_EXT = getUploadConfig().mediaExt;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const GIF = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00]);
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]); // MZ
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]);
const SHEBANG = Buffer.from('#!/bin/sh\nrm -rf /\n');
const GZIP = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]);

test('getExt 正确提取扩展名（含 .tar.gz）', () => {
  assert.equal(getExt('a.PNG'), 'png');
  assert.equal(getExt('b.tar.gz'), 'tar.gz');
  assert.equal(getExt('c.TGZ'), 'tgz');
  assert.equal(getExt('noext'), '');
});

test('isGzip 识别 gzip 魔术字节', () => {
  assert.equal(isGzip(GZIP), true);
  assert.equal(isGzip(PNG), false);
});

test('makeFileFilter 拒绝非法扩展名', () => {
  const filter = makeFileFilter(MEDIA_ALLOWED_EXT);
  let captured = null;
  filter({}, { originalname: 'evil.exe', mimetype: 'application/x-msdownload' }, (err, ok) => { captured = { err, ok }; });
  assert.ok(captured.err);
  assert.equal(captured.err.code, 'FILE_TYPE_REJECTED');
  assert.equal(captured.ok, undefined);
});

test('makeFileFilter 接受合法扩展名与 image MIME', () => {
  const filter = makeFileFilter(MEDIA_ALLOWED_EXT);
  let captured = null;
  filter({}, { originalname: 'logo.png', mimetype: 'image/png' }, (err, ok) => { captured = { err, ok }; });
  assert.equal(captured.err, null);
  assert.equal(captured.ok, true);
});

test('makeFileFilter 拒绝高危 application 子类型（如 x-msdownload）', () => {
  const filter = makeFileFilter(MEDIA_ALLOWED_EXT);
  let captured = null;
  filter({}, { originalname: 'x.png', mimetype: 'application/x-msdownload' }, (err, ok) => { captured = { err, ok }; });
  assert.ok(captured.err);
});

test('makeFileFilter 放行合法 application（如 octet-stream，兼容部分浏览器图片上传）', () => {
  const filter = makeFileFilter(MEDIA_ALLOWED_EXT);
  let captured = null;
  filter({}, { originalname: 'x.png', mimetype: 'application/octet-stream' }, (err, ok) => { captured = { err, ok }; });
  assert.equal(captured.err, null);
  assert.equal(captured.ok, true);
});

test('validateMagic 接受真实 PNG', async () => {
  const r = await validateMagic(PNG, 'png');
  assert.equal(r.ok, true);
});

test('validateMagic 拒绝伪装 EXE（MZ 签名）', async () => {
  const r = await validateMagic(EXE, 'png');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'EXECUTABLE');
});

test('validateMagic 拒绝 ELF', async () => {
  const r = await validateMagic(ELF, 'png');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'EXECUTABLE');
});

test('validateMagic 拒绝脚本 shebang', async () => {
  const r = await validateMagic(SHEBANG, 'png');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'EXECUTABLE');
});

test('validateMagic 拒绝空文件', async () => {
  const r = await validateMagic(Buffer.alloc(0), 'png');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'EMPTY_FILE');
});

test('validateMagic 对无法识别类型但不含危险签名的文件放行（兼容 avi/mov）', async () => {
  // 一段非签名、file-type 无法识别的二进制（模拟 avi 头部，非 MZ/ELF/shebang）
  const aviLike = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49]);
  const r = await validateMagic(aviLike, 'avi');
  assert.equal(r.ok, true);
});

test('BACKUP_ALLOWED_EXT 含 tar.gz/tgz/gz', () => {
  assert.ok(BACKUP_ALLOWED_EXT.has('tar.gz'));
  assert.ok(BACKUP_ALLOWED_EXT.has('tgz'));
  assert.ok(BACKUP_ALLOWED_EXT.has('gz'));
});
