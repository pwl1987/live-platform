// 集成测试：复刻 index.js 的 /media 静态挂载（扩展名白名单 + 防目录列表 + nosniff）
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getExt, getUploadConfig } from '../upload-validation.js';

const MEDIA_ALLOWED_EXT = getUploadConfig().mediaExt;

function mountMedia(app, mediaDir) {
  const mediaStatic = express.static(mediaDir, {
    index: false,
    fallthrough: false,
    maxAge: '1h',
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', 'inline');
    },
  });
  app.use('/media', (req, res, next) => {
    const ext = getExt(req.path);
    if (ext && MEDIA_ALLOWED_EXT.has(ext)) return next();
    return res.status(403).json({ error: '不允许的媒体类型' });
  }, mediaStatic);
}

function listen(app, fn) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, async () => {
      try { await fn(srv.address().port); resolve(); } catch (e) { reject(e); }
      finally { srv.close(); }
    });
  });
}

test('合法媒体文件经 /media 静态路由可取用且带 nosniff', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-serve-'));
  const vids = path.join(mediaDir, 'videos');
  fs.mkdirSync(vids, { recursive: true });
  fs.writeFileSync(path.join(vids, 'clip.mp4'), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]));
  const app = express();
  mountMedia(app, mediaDir);
  await listen(app, async (port) => {
    const r = await fetch(`http://127.0.0.1:${port}/media/videos/clip.mp4`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });
  fs.rmSync(mediaDir, { recursive: true, force: true });
});

test('非媒体扩展名经 /media 返回 403', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-serve-'));
  const imgs = path.join(mediaDir, 'images');
  fs.mkdirSync(imgs, { recursive: true });
  fs.writeFileSync(path.join(imgs, 'x.sh'), '#!/bin/sh');
  const app = express();
  mountMedia(app, mediaDir);
  await listen(app, async (port) => {
    const r = await fetch(`http://127.0.0.1:${port}/media/images/x.sh`);
    assert.equal(r.status, 403);
  });
  fs.rmSync(mediaDir, { recursive: true, force: true });
});

test('缺失媒体文件经 /media 返回 404（不会落入 SPA fallback 返回 200 index.html）', async () => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-serve-'));
  const app = express();
  mountMedia(app, mediaDir);
  await listen(app, async (port) => {
    const r = await fetch(`http://127.0.0.1:${port}/media/videos/missing.mp4`);
    // 关键断言：必须是 404，而非 SPA fallback 的 200 + index.html
    assert.equal(r.status, 404);
  });
  fs.rmSync(mediaDir, { recursive: true, force: true });
});
