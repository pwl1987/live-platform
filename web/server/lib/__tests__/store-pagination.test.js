// Story 6-2（M-08）分页回归：store.list() 支持可选 {page,limit} 分页，
// 无参向后兼容返回数组；limit 默认 50、硬上限 100。
// 同时覆盖 JSON 与 SQLite 两套实现，确保分页逻辑一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-pag-'));
process.env.CONFIG_PATH = dir;

function runPagination(createCrudStore) {
  const s = createCrudStore('pag.json', []);
  for (let i = 1; i <= 25; i++) s.add({ id: `r${i}`, name: `r${i}`, status: i <= 5 ? 'live' : 'ready' });

  // 分页信封结构
  const p1 = s.list({ page: 1, limit: 10 });
  assert.deepEqual(
    Object.keys(p1).sort(),
    ['items', 'limit', 'live', 'page', 'pages', 'total'],
    '分页信封应包含 items/total/page/limit/pages/live',
  );
  assert.equal(p1.total, 25);
  assert.equal(p1.items.length, 10);
  assert.equal(p1.page, 1);
  assert.equal(p1.limit, 10);
  assert.equal(p1.pages, 3);
  assert.equal(p1.live, 5, '应统计全局 live 房间数');

  // 切片正确
  const p2 = s.list({ page: 2, limit: 10 });
  assert.equal(p2.items.length, 10);
  assert.equal(p2.page, 2);
  const p3 = s.list({ page: 3, limit: 10 });
  assert.equal(p3.items.length, 5);

  // limit 硬上限 100（消除无上限风险）
  const over = s.list({ page: 1, limit: 10000 });
  assert.equal(over.limit, 100, 'limit 应被钳制到上限 100');
  assert.equal(over.items.length, Math.min(100, over.total), '返回条数不超过上限 100');

  // 不传 limit 时默认 50
  const def = s.list({ page: 1 });
  assert.equal(def.limit, 50);

  // 向后兼容：无参数返回完整数组
  const arr = s.list();
  assert.ok(Array.isArray(arr));
  assert.equal(arr.length, 25);
}

test('6-2: store.js (JSON) 列表分页', async () => {
  const { createCrudStore } = await import('../store.js');
  runPagination(createCrudStore);
});

test('6-2: sqlite-driver.js (SQLite) 列表分页', async () => {
  process.env.SQLITE_PATH = path.join(dir, 'pag.sqlite');
  const drv = await import('../drivers/sqlite-driver.js');
  const { createCrudStore } = await import('../store.js');
  runPagination((f, i) => createCrudStore(f, i, drv));
});
