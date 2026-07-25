// Story 1-3 安全单测（P1）：会话签名密钥强制随机 + 持久化 + 严格模式治理
// 运行：node --test web/server/lib/__tests__/session-secret.test.js
// 依赖：Node 24 内置 node:test / node:assert（无需额外依赖）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getSessionSecret } from '../session-secret.js';

const STRONG = 'Str0ngEnv-Secret-0123456789abcdef'; // ≥32 位，含大小写+数字+特殊字符

function freshSecretFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sess-'));
  return path.join(dir, 'session-secret.json');
}

// 隔离所有相关环境变量，避免用例互相污染
function isolate(fn) {
  const saved = {
    SESSION_SECRET: process.env.SESSION_SECRET,
    SESSION_SECRET_FILE: process.env.SESSION_SECRET_FILE,
    SESSION_SECRET_STRICT: process.env.SESSION_SECRET_STRICT,
    ENV_MODE: process.env.ENV_MODE,
    SESSION_SECRET_IN_MEMORY: process.env.SESSION_SECRET_IN_MEMORY,
  };
  return async () => {
    delete process.env.SESSION_SECRET;
    delete process.env.SESSION_SECRET_STRICT;
    delete process.env.ENV_MODE;
    delete process.env.SESSION_SECRET_IN_MEMORY;
    process.env.SESSION_SECRET_FILE = freshSecretFile();
    try { await fn(); } finally {
      Object.assign(process.env, saved);
    }
  };
}

test('env SESSION_SECRET 优先返回且不落盘', isolate(async () => {
  process.env.SESSION_SECRET = STRONG;
  const s = getSessionSecret();
  assert.equal(s, STRONG);
  assert.equal(fs.existsSync(process.env.SESSION_SECRET_FILE), false);
}));

test('无 env：首次生成 256-bit 随机会话密钥并持久化', isolate(async () => {
  const f = process.env.SESSION_SECRET_FILE;
  const s = getSessionSecret();
  assert.match(s, /^[0-9a-f]{64}$/, '应为 64 位 hex（256-bit）');
  // 永不是旧的 Date.now() 可预测兜底
  assert.doesNotMatch(s, /^live-platform-secret-\d+$/);
  assert.equal(fs.existsSync(f), true, '密钥应已落盘');
  const data = JSON.parse(fs.readFileSync(f, 'utf-8'));
  assert.equal(data.secret, s);
}));

test('无 env：重启复用已持久化密钥（不重新随机）', isolate(async () => {
  const first = getSessionSecret();
  const second = getSessionSecret();
  assert.equal(second, first, '同路径下两次调用应返回同一持久化密钥');
}));

test('非严格：弱 env 密钥仍被采用但告警', isolate(async () => {
  process.env.SESSION_SECRET = 'short';
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const s = getSessionSecret();
    assert.equal(s, 'short');
    assert.ok(warns.some((w) => w.includes('SESSION_SECRET')), '应告警密钥强度不足');
  } finally { console.warn = orig; }
}));

test('严格模式：缺失 env 直接抛错（启动应失败）', isolate(async () => {
  process.env.SESSION_SECRET_STRICT = 'true';
  assert.throws(() => getSessionSecret(), /严格模式：未设置 SESSION_SECRET/);
}));

test('严格模式：弱 env 密钥直接抛错', isolate(async () => {
  process.env.SESSION_SECRET_STRICT = 'true';
  process.env.SESSION_SECRET = 'weakbutlongenoughlengthpassphrasewithoutcomplexity';
  assert.throws(() => getSessionSecret(), /严格模式：SESSION_SECRET 强度不足/);
}));

test('严格模式：强 env 密钥被采用且不落盘', isolate(async () => {
  process.env.SESSION_SECRET_STRICT = 'true';
  process.env.SESSION_SECRET = STRONG;
  const s = getSessionSecret();
  assert.equal(s, STRONG);
  assert.equal(fs.existsSync(process.env.SESSION_SECRET_FILE), false);
}));

test('复杂度校验：纯字母/纯数字/无特殊字符均判弱', isolate(async () => {
  for (const weak of ['ALLUPPERCASELETTERSxxxxxxxxxxxxxxxxxxx', 'alldigits0123456789012345678901234', 'onlylettersnorequiredspecialsxxxxxxxxx']) {
    process.env.SESSION_SECRET = weak;
    const warns = [];
    const orig = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    try {
      const s = getSessionSecret();
      assert.equal(s, weak, '非严格下弱密钥仍返回');
      assert.ok(warns.some((w) => w.includes('SESSION_SECRET')), `应告警: ${weak}`);
    } finally { console.warn = orig; }
  }
}));

test('损坏密钥文件：非严格下重建并覆盖', isolate(async () => {
  const f = process.env.SESSION_SECRET_FILE;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{ this is not valid json'); // 损坏
  const s = getSessionSecret();
  assert.match(s, /^[0-9a-f]{64}$/, '损坏文件应重新生成');
  const data = JSON.parse(fs.readFileSync(f, 'utf-8')); // 应已被合法 JSON 覆盖
  assert.equal(data.secret, s);
}));

test('内存模式：IN_MEMORY=1 不落盘，返回内存密钥', isolate(async () => {
  process.env.SESSION_SECRET_IN_MEMORY = '1';
  const f = process.env.SESSION_SECRET_FILE;
  const s = getSessionSecret();
  assert.match(s, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(f), false, '内存模式不应写盘');
}));

test('日志绝不泄露密钥原文（仅指纹）', isolate(async () => {
  process.env.SESSION_SECRET = STRONG;
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    getSessionSecret();
  } finally { console.log = orig; }
  const joined = logs.join('\n');
  assert.ok(joined.includes('指纹='), '应打印 sha256 指纹');
  assert.ok(!joined.includes(STRONG), '日志不得包含密钥原文');
}));
