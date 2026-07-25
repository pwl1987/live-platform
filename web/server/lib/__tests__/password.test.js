import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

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
