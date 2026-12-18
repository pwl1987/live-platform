import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'node:crypto';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwtest-'));

// 每次加载全新 password 模块（按 env 解析 PWD_FILE），用完还原 env
async function loadPwd(env) {
  const saved = { WEB_PASSWORD: process.env.WEB_PASSWORD, PASSWORD_FILE: process.env.PASSWORD_FILE };
  if ('WEB_PASSWORD' in env && env.WEB_PASSWORD != null) process.env.WEB_PASSWORD = env.WEB_PASSWORD;
  else delete process.env.WEB_PASSWORD;
  process.env.PASSWORD_FILE = env.PASSWORD_FILE || path.join(tmpDir, `pwd-${Math.random().toString(36).slice(2)}.json`);
  const mod = await import(`../password.js?t=${Date.now()}-${Math.random()}`);
  return {
    mod,
    restore: () => {
      if (saved.WEB_PASSWORD === undefined) delete process.env.WEB_PASSWORD;
      else process.env.WEB_PASSWORD = saved.WEB_PASSWORD;
      if (saved.PASSWORD_FILE === undefined) delete process.env.PASSWORD_FILE;
      else process.env.PASSWORD_FILE = saved.PASSWORD_FILE;
    },
  };
}

test('env 优先：WEB_PASSWORD 生效（异步）', async () => {
  const { mod, restore } = await loadPwd({ WEB_PASSWORD: 'SuperSecret123' });
  try {
    const ok = await mod.checkPassword('SuperSecret123');
    assert.equal(ok.ok, true);
    const bad = await mod.checkPassword('wrongpass');
    assert.equal(bad.ok, false);
  } finally { restore(); }
});

test('db 模式：setPassword + checkPassword 异步往返', async () => {
  const { mod, restore } = await loadPwd({});
  try {
    await mod.setPassword('NewStrong123!');
    const ok = await mod.checkPassword('NewStrong123!');
    assert.equal(ok.ok, true);
    assert.equal(ok.mustChange, false);
    const bad = await mod.checkPassword('WrongPass123!');
    assert.equal(bad.ok, false);
    assert.ok(fs.existsSync(process.env.PASSWORD_FILE), '密码文件应已落盘');
  } finally { restore(); }
});

test('generateRandom：字符集正确、含 4 类、无易混 I/O（回归：字母表曾被污染）', async () => {
  const { mod, restore } = await loadPwd({});
  try {
  const allowed = /^[A-HJ-NP-Za-hj-km-np-z2-9!@#$%&*]+$/;
  for (let i = 0; i < 50; i++) {
    const p = mod.generateRandom();
    assert.equal(p.length, 16);
    assert.match(p, allowed, `非法字符: ${p}`);
    assert.ok(/[A-HJ-NP-Z]/.test(p), '应含大写');
    assert.ok(/[a-hj-km-np-z]/.test(p), '应含小写');
    assert.ok(/[2-9]/.test(p), '应含数字');
    assert.ok(/[!@#$%&*]/.test(p), '应含特殊字符');
  }
  } finally { restore(); }
});

test('首次启动：异步生成强密码并落盘', async () => {
  const file = path.join(tmpDir, `gen-${Math.random().toString(36).slice(2)}.json`);
  fs.rmSync(file, { force: true });
  const { mod, restore } = await loadPwd({ PASSWORD_FILE: file });
  try {
    const bad = await mod.checkPassword('anything');
    assert.equal(bad.ok, false); // 生成的密码不是 'anything'
    assert.ok(fs.existsSync(file), '首次启动应生成 password 文件');
  } finally { restore(); }
});

// ===== 两步验证（2FA / TOTP） =====
function totp(secret, time = Math.floor(Date.now() / 1000)) {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const dec = (s) => { s = s.toUpperCase().replace(/=+$/, ''); let b = 0, v = 0; const o = []; for (const c of s) { const i = B32.indexOf(c); if (i < 0) continue; v = (v << 5) | i; b += 5; if (b >= 8) { o.push((v >>> (b - 8)) & 0xff); b -= 8; } } return Buffer.from(o); };
  const counter = Math.floor(time / 30);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', dec(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  return ((h.readUInt32BE(off) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
}

test('2FA：TOTP 密钥生成与校验自洽', async () => {
  const { mod } = await loadPwd({});
  const { secret, otpauth } = mod.generateTwoFactorSecret('tester');
  assert.match(secret, /^[A-Z2-7]+$/);
  assert.ok(otpauth.startsWith('otpauth://totp/'));
  assert.equal(mod.verifyTotp(secret, totp(secret)), true);
  assert.equal(mod.verifyTotp(secret, '000000'), false);
});

test('2FA：启用/校验/恢复码/禁用 全链路', async () => {
  const { mod } = await loadPwd({});
  await mod.setPassword('NewStrong123!');
  const { secret } = mod.generateTwoFactorSecret();
  const { recoveryCodes } = await mod.enableTwoFactor(secret, totp(secret));
  assert.equal(recoveryCodes.length, 10);
  assert.equal(await mod.verifyTwoFactor(totp(secret)), true);
  assert.equal(await mod.consumeRecoveryCode(recoveryCodes[0]), true);
  assert.equal(await mod.consumeRecoveryCode(recoveryCodes[0]), false);
  await mod.disableTwoFactor(totp(secret));
  assert.equal(await mod.verifyTwoFactor(totp(secret)), false);
});
