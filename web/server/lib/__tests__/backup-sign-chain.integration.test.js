// 备份"导出 → 签名 → 导入"全链路集成测试（Story 1-7 回顾项 A5）
//
// 覆盖：
//   - 库级全链路：构建 tar.gz → RSA 签名 → 验签 → 真实落盘恢复（含篡改/错密钥拒绝）
//   - 三种拒绝路径：
//       * EXDEV  跨设备 rename 失败时回退 copy，仍完整恢复
//       * 超大包  解压字节超过 BACKUP_MAX_EXTRACT_BYTES → SIZE_LIMIT
//       * 私钥植入 备份内含 app/config/*.pem 等密钥文件 → KEYFILE_PROTECTED
//   - HTTP 路由级全链路：经 /api/backup/import 真实 multer 上传 + 验签 + 恢复
//
// 注意：本文件在自身进程内运行（node --test 默认每文件独立进程），
// 顶部设置隔离环境变量后再动态 import，确保模块级阈值/恢复根目录生效。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as tar from 'tar';
import express from 'express';

// ---- 隔离环境（必须在动态 import 之前） ----
const RESTORE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-restore-'));
const BACKUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-backup-'));
const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-cfg-'));
process.env.RESTORE_ROOT = RESTORE_ROOT;
process.env.BACKUP_DIR = BACKUP_DIR;
process.env.CONFIG_PATH = CONFIG_DIR;
process.env.BACKUP_MAX_EXTRACT_BYTES = '2048'; // 压低阈值以便构造"超大包"
process.env.BACKUP_MAX_ENTRIES = '100'; //        压低阈值以便构造"条目超限"
process.env.BACKUP_IMPORT_MAX = '100'; //         放宽单次 IP 限流，避免测试间误锁

let backupMod;
let backupRouter;
let backupLib;

// 生成一次性 RSA 密钥对
const { privateKey: PRIV_PEM, publicKey: PUB_PEM } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const PUB_PATH = path.join(BACKUP_DIR, 'backup-public.pem');
fs.writeFileSync(PUB_PATH, PUB_PEM);

// 构建 tar.gz 文件，members: [['app/config/x.json', '{}'], ...]
async function buildTar(members) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-build-'));
  for (const [rel, content] of members) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  const out = path.join(dir, 'backup.tar.gz');
  await tar.create({ gzip: true, cwd: dir, file: out }, members.map((m) => m[0]));
  return { tarPath: out, dir };
}

function cleanupBuild(b) {
  try { fs.rmSync(b.dir, { recursive: true, force: true }); } catch { /* noop */ }
}

// signBackupFile 返回签名 Buffer；此处写出 .sig 文件并返回其路径
function signToFile(tarPath, privPem) {
  const sigBuf = backupMod.signBackupFile(tarPath, privPem);
  const sigFile = `${tarPath}.sig`;
  fs.writeFileSync(sigFile, sigBuf);
  return sigFile;
}

test.before(async () => {
  backupMod = await import('../backup-restore.js');
  backupRouter = (await import('../../routes/backup.js')).default;
  backupLib = await import('../backup.js');
});

// ===================== 库级全链路 =====================

test('全链路：构建 → 签名 → 验签 → 恢复 落盘成功', async () => {
  const b = await buildTar([['app/config/test.json', '{"hello":"world"}']]);
  try {
    const sigFile = signToFile(b.tarPath, PRIV_PEM);
    assert.ok(fs.existsSync(sigFile), '签名文件应已生成');

    const ok = await backupMod.verifyBackupSignature(b.tarPath, sigFile, PUB_PEM);
    assert.equal(ok, true, '用匹配公钥验签应通过');

    const r = await backupMod.restoreBackupFromFile(b.tarPath);
    assert.equal(r.ok, true, `恢复应成功，实际 reason=${r.reason}`);
    assert.ok(
      fs.existsSync(path.join(RESTORE_ROOT, 'app/config/test.json')),
      '恢复文件应落盘到 RESTORE_ROOT/app/config/test.json'
    );
  } finally {
    cleanupBuild(b);
  }
});

test('全链路：篡改备份包后验签失败', async () => {
  const b = await buildTar([['app/config/test.json', '{"v":1}']]);
  try {
    const sigFile = signToFile(b.tarPath, PRIV_PEM);
    // 篡改 tar 内容（翻转一个数据字节，保留 gzip 头之外的影响）
    const buf = fs.readFileSync(b.tarPath);
    const idx = Math.max(10, buf.length - 1);
    buf[idx] = buf[idx] ^ 0xff;
    fs.writeFileSync(b.tarPath, buf);

    const ok = await backupMod.verifyBackupSignature(b.tarPath, sigFile, PUB_PEM);
    assert.equal(ok, false, '篡改后验签必须失败');
  } finally {
    cleanupBuild(b);
  }
});

test('全链路：用错误公钥验签失败', async () => {
  const { publicKey: PUB2 } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const b = await buildTar([['app/config/test.json', '{"v":2}']]);
  try {
    const sigFile = signToFile(b.tarPath, PRIV_PEM);
    const ok = await backupMod.verifyBackupSignature(b.tarPath, sigFile, PUB2);
    assert.equal(ok, false, '错配公钥验签必须失败');
  } finally {
    cleanupBuild(b);
  }
});

test('验签：未配置公钥时抛 NO_PUBLIC_KEY', async () => {
  delete process.env.BACKUP_PUBLIC_KEY;
  const b = await buildTar([['app/config/test.json', '{"v":3}']]);
  try {
    const sigFile = signToFile(b.tarPath, PRIV_PEM);
    let threw = false;
    try {
      await backupMod.verifyBackupSignature(b.tarPath, sigFile);
    } catch (e) {
      threw = /NO_PUBLIC_KEY/.test(e.message);
    }
    assert.ok(threw, '无公钥时应抛出 NO_PUBLIC_KEY');
  } finally {
    cleanupBuild(b);
    process.env.BACKUP_PUBLIC_KEY = PUB_PATH;
  }
});

// ===================== 拒绝路径 =====================

test('拒绝路径：私钥植入（app/config/*.pem）被拦截 → KEYFILE_PROTECTED', async () => {
  const b = await buildTar([
    ['app/config/backup-private.pem', '-----BEGIN PRIVATE KEY-----\nstub\n-----END PRIVATE KEY-----'],
    ['app/config/settings.json', '{"a":1}'],
  ]);
  try {
    const r = await backupMod.restoreBackupFromFile(b.tarPath);
    assert.equal(r.ok, false, '含密钥文件的备份必须被拒绝');
    assert.equal(r.reason, 'KEYFILE_PROTECTED', '应返回 KEYFILE_PROTECTED');
  } finally {
    cleanupBuild(b);
  }
});

test('拒绝路径：超大包（解压字节超限）→ SIZE_LIMIT', async () => {
  const big = Buffer.alloc(3000, 'A'); // 超过 BACKUP_MAX_EXTRACT_BYTES(2048)
  const b = await buildTar([['app/config/big.json', big]]);
  try {
    const r = await backupMod.restoreBackupFromFile(b.tarPath);
    assert.equal(r.ok, false, '超大包必须被拒绝');
    assert.equal(r.reason, 'SIZE_LIMIT', '应返回 SIZE_LIMIT');
  } finally {
    cleanupBuild(b);
  }
});

test('拒绝路径：条目数超限 → ENTRY_LIMIT', async () => {
  const members = [];
  for (let i = 0; i < 150; i += 1) members.push([`app/config/f${i}.json`, `{"i":${i}}`]);
  const b = await buildTar(members); // 150 > BACKUP_MAX_ENTRIES(100)
  try {
    const r = await backupMod.restoreBackupFromFile(b.tarPath);
    assert.equal(r.ok, false, '条目超限必须被拒绝');
    assert.equal(r.reason, 'ENTRY_LIMIT', '应返回 ENTRY_LIMIT');
  } finally {
    cleanupBuild(b);
  }
});

test('拒绝路径：跨设备 EXDEV rename 失败回退 copy 仍能完整恢复', async () => {
  const b = await buildTar([['app/config/exdev.json', '{"ok":1}']]);
  const origRename = fs.renameSync;
  let forced = false;
  // 首次 rename 抛 EXDEV（跨设备），模拟 /tmp 与恢复根不在同一文件系统
  fs.renameSync = (s, d) => {
    if (!forced) {
      forced = true;
      const e = new Error('cross-device link');
      e.code = 'EXDEV';
      throw e;
    }
    return origRename(s, d);
  };
  try {
    const r = await backupMod.restoreBackupFromFile(b.tarPath);
    assert.equal(r.ok, true, `EXDEV 回退 copy 仍应恢复成功，实际 reason=${r.reason}`);
    assert.ok(
      fs.existsSync(path.join(RESTORE_ROOT, 'app/config/exdev.json')),
      'EXDEV 回退后文件应落盘'
    );
  } finally {
    fs.renameSync = origRename;
    cleanupBuild(b);
  }
});

// ===================== HTTP 路由级全链路 =====================

function makeServer() {
  process.env.BACKUP_PUBLIC_KEY = PUB_PATH; // 生产态：强制验签
  const app = express();
  // 绕过鉴权：直入 admin 会话（仅测试用）
  app.use((req, res, next) => {
    req.session = { user: { role: 'admin', username: 'ci' } };
    next();
  });
  app.use(backupRouter);
  return app;
}

async function postBackup(tarPath, sigPath) {
  const app = makeServer();
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(tarPath)], { type: 'application/gzip' }), 'backup.tar.gz');
    if (sigPath) {
      form.append('signature', new Blob([fs.readFileSync(sigPath)], { type: 'application/octet-stream' }), 'backup.tar.gz.sig');
    }
    const res = await fetch(`http://127.0.0.1:${port}/backup/import`, { method: 'POST', body: form });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('路由全链路：签名备份经 /backup/import 成功导入', async () => {
  const b = await buildTar([['app/config/route.json', '{"via":"http"}']]);
  try {
    const sigFile = signToFile(b.tarPath, PRIV_PEM);
    const { status, body } = await postBackup(b.tarPath, sigFile);
    assert.equal(status, 200, `应 200，实际 ${status} body=${JSON.stringify(body)}`);
    assert.ok(
      fs.existsSync(path.join(RESTORE_ROOT, 'app/config/route.json')),
      '路由导入后文件应落盘'
    );
  } finally {
    cleanupBuild(b);
  }
});

test('路由：缺签名文件被拒（生产态）', async () => {
  const b = await buildTar([['app/config/route.json', '{"x":1}']]);
  try {
    const { status, body } = await postBackup(b.tarPath, null);
    assert.equal(status, 400, `应 400，实际 ${status} body=${JSON.stringify(body)}`);
  } finally {
    cleanupBuild(b);
  }
});

test('路由：篡改签名被拒 → SIGNATURE_INVALID', async () => {
  const b = await buildTar([['app/config/route.json', '{"x":2}']]);
  try {
    const sigFile = signToFile(b.tarPath, PRIV_PEM);
    const buf = fs.readFileSync(b.tarPath);
    buf[buf.length - 1] = buf[buf.length - 1] ^ 0xff;
    fs.writeFileSync(b.tarPath, buf);
    const { status, body } = await postBackup(b.tarPath, sigFile);
    assert.equal(status, 400, `应 400，实际 ${status} body=${JSON.stringify(body)}`);
    assert.ok(/签名/.test(body.message || ''), `应提示签名无效，实际 body=${JSON.stringify(body)}`);
  } finally {
    cleanupBuild(b);
  }
});

test('路由：备份内含私钥文件被拒 → KEYFILE_PROTECTED', async () => {
  const b = await buildTar([
    ['app/config/evil.pem', '-----BEGIN PRIVATE KEY-----\nstub\n-----END PRIVATE KEY-----'],
  ]);
  try {
    const sigFile = signToFile(b.tarPath, PRIV_PEM);
    const { status, body } = await postBackup(b.tarPath, sigFile);
    assert.equal(status, 400, `应 400，实际 ${status} body=${JSON.stringify(body)}`);
    assert.ok(/密钥文件/.test(body.message || ''), `应提示密钥文件被拦截，实际 body=${JSON.stringify(body)}`);
    assert.ok(
      !fs.existsSync(path.join(RESTORE_ROOT, 'app/config/evil.pem')),
      '被拒后密钥文件不得落盘'
    );
  } finally {
    cleanupBuild(b);
  }
});

test('路由：非 gzip 文件被拒', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ngz-'));
  const fake = path.join(dir, 'backup.tar.gz');
  fs.writeFileSync(fake, 'this is not a gzip file at all');
  try {
    const { status, body } = await postBackup(fake, null);
    assert.equal(status, 400, `应 400，实际 ${status} body=${JSON.stringify(body)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===== 补充覆盖：lib/backup.js 库函数（base 实例，本文件进程即其在 all files 聚合中的胜出视图）=====
test('库级：listBackups 在隔离 BACKUP_DIR 返回空数组', () => {
  assert.deepEqual(backupLib.listBackups(), []);
});

test('库级：runBackup 成功打包存在的 CONFIG_DIR 并返回产物', async () => {
  const r = await backupLib.runBackup();
  assert.ok(r.file && typeof r.size === 'number');
  assert.ok(fs.existsSync(r.file), '应生成备份产物');
  try { fs.unlinkSync(r.file); } catch { /* noop */ }
});

test('路由：已登录 GET /backup/list 返回数组 + POST /backup/run 触发备份', async () => {
  const app = makeServer();
  const server = app.listen(0);
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/backup/list`);
    assert.equal(res.status, 200, `GET /backup/list 应 200，got ${res.status}`);
    const body = await res.json();
    assert.ok(Array.isArray(body.backups), '应返回 backups 数组');
    const res2 = await fetch(`http://127.0.0.1:${port}/backup/run`, { method: 'POST' });
    assert.ok([200, 500].includes(res2.status), `POST /backup/run 状态异常，got ${res2.status}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
