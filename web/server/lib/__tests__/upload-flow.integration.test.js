// 集成测试：真实 express + multer 跑通媒体上传与备份导入全流程（内存校验/安全解压）
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import multer from 'multer';
import fs from 'fs';
import os from 'node:os';
import path from 'node:path';
import { requestIdMiddleware, errorEnvelope, httpStatusFromError } from '../error-envelope.js';
import { getUploadConfig, makeFileFilter, isGzip, BACKUP_ALLOWED_EXT } from '../upload-validation.js';
import { processMediaUpload } from '../media-upload.js';
import { inspectAndValidate } from '../backup-restore.js';
import * as tar from 'tar';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

function listen(app, fn) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, async () => {
      try { await fn(srv.address().port); resolve(); } catch (e) { reject(e); }
      finally { srv.close(); }
    });
  });
}

function buildMediaApp(mediaDir) {
  const app = express();
  app.use(requestIdMiddleware);
  const cfg = getUploadConfig();
  const up = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: cfg.videoMax },
    fileFilter: makeFileFilter(cfg.mediaExt, { allowCompoundExt: false }),
  });
  app.post('/upload', up.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'no file' });
    const result = await processMediaUpload({
      buffer: req.file.buffer, originalname: req.file.originalname, mimetype: req.file.mimetype, type: req.body.type, mediaDir,
    });
    if (!result.ok) return res.status(result.status).json(errorEnvelope(result.status, result.reason, req));
    res.json({ ok: true, stored: result.stored, path: result.path, size: result.size });
  });
  app.use((err, req, res, _next) => {
    const s = httpStatusFromError(err);
    res.status(s).json(errorEnvelope(s, err.message, req));
  });
  return app;
}

function buildBackupApp(bkDir) {
  const app = express();
  app.use(requestIdMiddleware);
  const up = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => { fs.mkdirSync(bkDir, { recursive: true }); cb(null, bkDir); },
      filename: (req, file, cb) => cb(null, `restore-${Date.now()}.tar.gz`),
    }),
    limits: { fileSize: 5 * 1024 ** 3 },
    fileFilter: makeFileFilter(BACKUP_ALLOWED_EXT, { allowCompoundExt: true }),
  });
  app.post('/import', up.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'no file' });
    const fd = fs.openSync(req.file.path, 'r');
    const head = Buffer.alloc(512);
    fs.readSync(fd, head, 0, 512, 0);
    fs.closeSync(fd);
    if (!isGzip(head)) { fs.unlinkSync(req.file.path); return res.status(400).json(errorEnvelope(400, 'NOGZIP', req)); }
    const result = await inspectAndValidate(req.file.path); // 安全校验（不真正解压到 /）
    fs.unlinkSync(req.file.path);
    if (!result.ok) return res.status(400).json(errorEnvelope(400, result.reason, req));
    res.json({ ok: true, entries: result.entries.length });
  });
  app.use((err, req, res, _next) => {
    const s = httpStatusFromError(err);
    res.status(s).json(errorEnvelope(s, err.message, req));
  });
  return app;
}

async function buildTar(members) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-bk-'));
  const tarPath = path.join(dir, 't.tar.gz');
  for (const [rel, content, isLink] of members) {
    const fp = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    if (isLink) fs.symlinkSync('/etc/passwd', fp); else fs.writeFileSync(fp, content);
  }
  // 用 tar 库打包；成员名严格等于传入的 rel（含 ../ 等，用于穿越用例）
  await tar.c({ file: tarPath, gzip: true, cwd: dir }, members.map(([rel]) => rel));
  return { tarPath, dir };
}

// ---------- 媒体上传 ----------
test('合法 png 上传：200 + 随机重命名 + 600 权限 + 目录 700', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const app = buildMediaApp(mediaDir);
  await listen(app, async (port) => {
    const form = new FormData();
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'logo.png');
    form.append('type', 'image');
    const r = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body: form });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.match(body.stored, /^[0-9a-f-]{36}\.png$/);
    const fp = path.join(mediaDir, 'images', body.stored);
    assert.ok(fs.existsSync(fp));
    assert.equal(fs.statSync(fp).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(mediaDir, 'images')).mode & 0o777, 0o700);
  });
});

test('伪装 exe（.png 承载 MZ）被 400 拒绝且不落盘', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const before = fs.readdirSync(mediaDir);
  const app = buildMediaApp(mediaDir);
  await listen(app, async (port) => {
    const form = new FormData();
    form.append('file', new Blob([EXE], { type: 'image/png' }), 'evil.png');
    const r = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body: form });
    assert.equal(r.status, 400);
    const body = await r.json();
    assert.equal(body.code, 400);
  });
  // 未写入任何文件
  assert.deepEqual(fs.readdirSync(mediaDir), before);
});

test('超过图片上限 (10MB) 的视频大小 png 返回 413', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const app = buildMediaApp(mediaDir);
  await listen(app, async (port) => {
    const big = Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]); // > 10MB
    const form = new FormData();
    form.append('file', new Blob([big], { type: 'image/png' }), 'big.png');
    form.append('type', 'image');
    const r = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body: form });
    assert.equal(r.status, 413);
    assert.equal((await r.json()).code, 413);
  });
});

test('双重后缀 photo.jpg.png 在 fileFilter 被 400 拒绝', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const app = buildMediaApp(mediaDir);
  await listen(app, async (port) => {
    const form = new FormData();
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'photo.jpg.png');
    const r = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body: form });
    assert.equal(r.status, 400);
  });
});

// ---------- 备份导入 ----------
test('干净备份包导入：200', async () => {
  const bkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const { tarPath, dir } = await buildTar([['app/config/test.json', '{}']]);
  const app = buildBackupApp(bkDir);
  await listen(app, async (port) => {
    const blob = new Blob([fs.readFileSync(tarPath)], { type: 'application/gzip' });
    const form = new FormData();
    form.append('file', blob, 'backup.tar.gz');
    const r = await fetch(`http://127.0.0.1:${port}/import`, { method: 'POST', body: form });
    assert.equal(r.status, 200);
    assert.ok((await r.json()).entries >= 1);
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('路径穿越备份包导入：400 PATH_TRAVERSAL', async () => {
  const bkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const { tarPath, dir } = await buildTar([['app/config/../escape.txt', 'evil']]);
  const app = buildBackupApp(bkDir);
  await listen(app, async (port) => {
    const blob = new Blob([fs.readFileSync(tarPath)], { type: 'application/gzip' });
    const form = new FormData();
    form.append('file', blob, 'evil.tar.gz');
    const r = await fetch(`http://127.0.0.1:${port}/import`, { method: 'POST', body: form });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).message, 'PATH_TRAVERSAL');
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('含符号链接备份包导入：400 SPECIAL_FILE', async () => {
  const bkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const { tarPath, dir } = await buildTar([['app/config/link', '', true]]);
  const app = buildBackupApp(bkDir);
  await listen(app, async (port) => {
    const blob = new Blob([fs.readFileSync(tarPath)], { type: 'application/gzip' });
    const form = new FormData();
    form.append('file', blob, 'link.tar.gz');
    const r = await fetch(`http://127.0.0.1:${port}/import`, { method: 'POST', body: form });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).message, 'SPECIAL_FILE');
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('越权目录备份包导入：400 OUT_OF_SCOPE', async () => {
  const bkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const { tarPath, dir } = await buildTar([['etc/x', 'y']]);
  const app = buildBackupApp(bkDir);
  await listen(app, async (port) => {
    const blob = new Blob([fs.readFileSync(tarPath)], { type: 'application/gzip' });
    const form = new FormData();
    form.append('file', blob, 'etc.tar.gz');
    const r = await fetch(`http://127.0.0.1:${port}/import`, { method: 'POST', body: form });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).message, 'OUT_OF_SCOPE');
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('非 gzip 上传被 400 拒绝（NOGZIP）', async () => {
  const bkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const app = buildBackupApp(bkDir);
  await listen(app, async (port) => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('not a gzip')], { type: 'application/octet-stream' }), 'bad.tar.gz');
    const r = await fetch(`http://127.0.0.1:${port}/import`, { method: 'POST', body: form });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).message, 'NOGZIP');
  });
});

// ---------- 磁盘水位（直接调用，注入 diskUsageFn）----------
test('磁盘水位超阈值返回 507', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const r = await processMediaUpload({
    buffer: PNG, originalname: 'logo.png', mimetype: 'image/png', type: 'image', mediaDir, diskUsageFn: () => 0.99,
  });
  assert.equal(r.status, 507);
  assert.equal(r.reason, 'DISK_FULL');
});
