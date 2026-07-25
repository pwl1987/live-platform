// 单元测试：落盘素材威胁复核（B4 / deferred 1-6b）
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { scanMediaThreats } from '../media-scan.js';

function tmpMedia() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'media-scan-'));
}

test('合法媒体文件不报威胁', async () => {
  const root = tmpMedia();
  try {
    const vids = path.join(root, 'videos');
    fs.mkdirSync(vids, { recursive: true });
    fs.writeFileSync(path.join(vids, 'ok.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(vids, 'clip.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
    const r = await scanMediaThreats(root);
    assert.equal(r.scanned, 2);
    assert.equal(r.threats.length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('检测伪装可执行（ELF 头但命名为 mp4）', async () => {
  const root = tmpMedia();
  try {
    const vids = path.join(root, 'videos');
    fs.mkdirSync(vids, { recursive: true });
    fs.writeFileSync(path.join(vids, 'evil.mp4'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
    const r = await scanMediaThreats(root);
    assert.equal(r.threats.length, 1);
    assert.equal(r.threats[0].reason, 'EXECUTABLE');
    assert.equal(r.threats[0].detected, 'ELF');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('扩展名不在白名单报 EXT_NOT_ALLOWED', async () => {
  const root = tmpMedia();
  try {
    const imgs = path.join(root, 'images');
    fs.mkdirSync(imgs, { recursive: true });
    fs.writeFileSync(path.join(imgs, 'drop.sh'), '#!/bin/sh\necho hi');
    const r = await scanMediaThreats(root);
    assert.equal(r.threats.length, 1);
    assert.equal(r.threats[0].reason, 'EXT_NOT_ALLOWED');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('quarantine 将威胁移入 .quarantine 并从原目录移除', async () => {
  const root = tmpMedia();
  try {
    const imgs = path.join(root, 'images');
    fs.mkdirSync(imgs, { recursive: true });
    fs.writeFileSync(path.join(imgs, 'drop.sh'), 'x');
    const r = await scanMediaThreats(root, { quarantine: true });
    assert.equal(r.threats.length, 1);
    assert.ok(fs.existsSync(path.join(root, '.quarantine')));
    assert.ok(!fs.existsSync(path.join(imgs, 'drop.sh')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
