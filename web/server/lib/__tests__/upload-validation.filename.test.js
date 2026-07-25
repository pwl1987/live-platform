// upload-validation 文件名/大小单测（纯逻辑，无 IO）
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  validateFilename, parseBytes, getUploadConfig, DANGEROUS_EXT, makeFileFilter, safeStoredName,
} from '../upload-validation.js';

test('validateFilename 接受合法文件名', () => {
  const r = validateFilename('logo.png');
  assert.equal(r.ok, true);
  assert.equal(r.ext, 'png');
});

test('validateFilename 拒绝空文件名', () => {
  assert.equal(validateFilename('').ok, false);
  assert.equal(validateFilename('').reason, 'EMPTY_NAME');
});

test('validateFilename 拒绝无后缀', () => {
  const r = validateFilename('README');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'EMPTY_EXT');
});

test('validateFilename 拒绝超长文件名 (>255)', () => {
  const r = validateFilename('a'.repeat(300) + '.png');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'LONG_NAME');
});

test('validateFilename 拒绝路径分隔/.. 注入', () => {
  assert.equal(validateFilename('a/../b.png').reason, 'FILENAME_INJECTION');
  assert.equal(validateFilename('a..png').reason, 'FILENAME_INJECTION');
  assert.equal(validateFilename('a\\b.png').reason, 'FILENAME_INJECTION');
});

test('validateFilename 拒绝控制字符', () => {
  const ctrlName = 'a' + String.fromCharCode(0) + 'b.png';
  assert.equal(validateFilename(ctrlName).reason, 'FILENAME_INJECTION');
});

test('validateFilename 拒绝高危可执行后缀', () => {
  for (const ext of ['sh', 'php', 'exe', 'dll', 'py', 'bat']) {
    const r = validateFilename(`evil.${ext}`);
    assert.equal(r.ok, false, `expected .${ext} rejected`);
    assert.equal(r.reason, 'DANGEROUS_EXT');
  }
  assert.ok(DANGEROUS_EXT.has('sh'));
});

test('validateFilename 拒绝双重伪装后缀 (photo.jpg.png)', () => {
  const r = validateFilename('photo.jpg.png');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'DOUBLE_EXT');
});

test('validateFilename 允许复合后缀当 allowCompoundExt=true (archive.tar.gz)', () => {
  assert.equal(validateFilename('archive.tar.gz', { allowCompoundExt: true }).ok, true);
});

test('validateFilename 未显式放开时 tar.gz 视为双重后缀', () => {
  assert.equal(validateFilename('x.tar.gz').reason, 'DOUBLE_EXT');
});

test('parseBytes 解析常见单位', () => {
  assert.equal(parseBytes('10mb'), 10 * 1024 * 1024);
  assert.equal(parseBytes('100mb'), 100 * 1024 * 1024);
  assert.equal(parseBytes('500kb'), 500 * 1024);
  assert.equal(parseBytes('1gb'), 1024 ** 3);
  assert.equal(parseBytes('123'), 123);
  assert.equal(parseBytes('bad', 999), 999);
  assert.equal(parseBytes(undefined, 42), 42);
});

test('getUploadConfig 默认分类型大小上限', () => {
  const cfg = getUploadConfig();
  assert.equal(cfg.imageMax, 10 * 1024 * 1024);
  assert.equal(cfg.videoMax, 100 * 1024 * 1024);
  assert.equal(cfg.totalMax, 200 * 1024 * 1024);
});

test('getUploadConfig 生产环境强制 unsafeTar=false', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevUnsafe = process.env.BACKUP_UNSAFE_TAR;
  process.env.NODE_ENV = 'production';
  process.env.BACKUP_UNSAFE_TAR = 'true';
  assert.equal(getUploadConfig().unsafeTar, false);
  process.env.NODE_ENV = prevEnv;
  process.env.BACKUP_UNSAFE_TAR = prevUnsafe;
});

test('getUploadConfig dev 允许 unsafeTar 开启', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevUnsafe = process.env.BACKUP_UNSAFE_TAR;
  delete process.env.NODE_ENV;
  process.env.BACKUP_UNSAFE_TAR = 'true';
  assert.equal(getUploadConfig().unsafeTar, true);
  process.env.NODE_ENV = prevEnv;
  process.env.BACKUP_UNSAFE_TAR = prevUnsafe;
});

test('makeFileFilter 拒绝双重后缀 (photo.jpg.png)', () => {
  const filter = makeFileFilter(getUploadConfig().mediaExt, { allowCompoundExt: false });
  let captured = null;
  filter({}, { originalname: 'photo.jpg.png', mimetype: 'image/png' }, (err, ok) => { captured = { err, ok }; });
  assert.ok(captured.err);
  assert.equal(captured.err.code, 'FILE_TYPE_REJECTED');
  assert.ok(['DOUBLE_EXT', 'DANGEROUS_EXT'].includes(captured.err.reason));
});

test('safeStoredName 生成随机 UUID + 安全后缀', () => {
  const name = safeStoredName('logo.png');
  assert.match(name, /^[0-9a-f-]{36}\.png$/);
});
