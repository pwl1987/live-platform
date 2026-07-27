// zlm-cli.sh 逃生舱单测（5-2 / FR-16 / UX-S0-01）
// 仅覆盖不依赖 ZLM 的纯本地逻辑：help/version/dry-run/secret 读取
// 通过 child_process 调用仓库 scripts/zlm-cli.sh，避免 ZLM 依赖
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../../scripts/zlm-cli.sh', import.meta.url));

function run(args, env = {}) {
  return execFileSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('--help 列出 takeover/filler 子命令', () => {
  const out = run(['--help']);
  assert.match(out, /takeover/);
  assert.match(out, /filler/);
});

test('--version 输出版本号', () => {
  const out = run(['--version']);
  assert.match(out, /zlm-cli 1\.0\.0/);
});

test('--dry-run takeover 打印 addStreamProxy 与参数', () => {
  const out = run(['--dry-run', 'takeover', 'myroom', 'rtsp://cam/src']);
  assert.match(out, /addStreamProxy/);
  assert.match(out, /stream=myroom/);
  assert.match(out, /url=rtsp:\/\/cam\/src/);
});

test('--dry-run filler 打印 addStreamProxy 与垫片参数', () => {
  const out = run(['--dry-run', 'filler', 'myroom', 'rtsp://filler/loop']);
  assert.match(out, /addStreamProxy/);
  assert.match(out, /stream=myroom/);
  assert.match(out, /url=rtsp:\/\/filler\/loop/);
});

test('secret 从 config.ini 读取并输出前 8 位', () => {
  const tmp = '/tmp/lp-zlm-secret-test.ini';
  fs.writeFileSync(tmp, '[api]\nsecret=abcdef123456\n');
  try {
    const out = run(['secret'], { ZLM_CONF_INI_PATH: tmp });
    assert.match(out, /secret source: file/);
    assert.match(out, /abcdef12/);
  } finally {
    fs.unlinkSync(tmp);
  }
});

test('secret 无配置时报告 none', () => {
  const out = run(['secret'], { ZLM_CONF_INI_PATH: '/nonexistent/path.ini' });
  assert.match(out, /secret source: none/);
});
