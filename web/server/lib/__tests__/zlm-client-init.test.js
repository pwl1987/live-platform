// 初始装载从 config.ini 读取 secret（覆盖 zlm-client 37-38 分支：读成功 console.log）
// 须在动态 import 前写真实配置文件并设置路径（ZLM_SECRET 不注入时走 ini 路径）
import fs from 'fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const CONF = '/tmp/lp-zlm-init-secret.ini';
fs.writeFileSync(CONF, 'secret=init-secret-value\n');
process.env.ZLM_CONF_INI_PATH = CONF;
const zlm = await import('../zlm-client.js');

test('初始装载从 config.ini 读取 secret', () => {
  assert.equal(zlm.getSecret(), 'init-secret-value');
});
