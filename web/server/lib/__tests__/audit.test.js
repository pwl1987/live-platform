// 操作审计门面单测：验证 logAudit/listAudit/clearAudit 在统一 driver 抽象下的契约行为。
// 6-1 隔离：动态 import 前设置隔离 CONFIG_PATH。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-audit-ut-'));
process.env.CONFIG_PATH = dir;
process.env.HOST_CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let logAudit, listAudit, clearAudit;
before(async () => {
  const m = await import('../audit.js');
  logAudit = m.logAudit;
  listAudit = m.listAudit;
  clearAudit = m.clearAudit;
});

test('audit.logAudit 调用不抛（driver 无审计能力时降级为无操作）', () => {
  assert.doesNotThrow(() => logAudit({ action: 'login', user: 'admin', ip: '1.2.3.4', detail: 'ok' }));
});

test('audit.listAudit 返回 rows/total 结构', () => {
  const r = listAudit({});
  assert.ok(Array.isArray(r.rows));
  assert.equal(typeof r.total, 'number');
});

test('audit.clearAudit 返回数字', () => {
  assert.equal(typeof clearAudit({}), 'number');
});
