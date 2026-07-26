// Story 6-3 cron 表达式校验：纯函数单测（不依赖 CONFIG_PATH，纯校验逻辑）
import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidCron, assertCron, assertCronConfig, assertCronSource } from '../cron-utils.js';

test('6-3: 合法 5 字段 cron 通过', () => {
  assert.equal(isValidCron('0 20 * * *'), true);
  assert.equal(isValidCron('*/5 9-18 * * 1-5'), true);
});

test('6-3: 合法 6 字段（带秒）通过', () => {
  assert.equal(isValidCron('0 0 20 * * *'), true);
});

test('6-3: 字段数不足不合法（node-cron 仅接受 5/6 字段）', () => {
  assert.equal(isValidCron('* * * *'), false);
  assert.equal(isValidCron('0 20 * *'), false);
});

test('6-3: 数值越界不合法（分钟60 / 小时25 / 月13 / 日32 / 星期8）', () => {
  assert.equal(isValidCron('60 * * * *'), false);   // 分钟越界
  assert.equal(isValidCron('0 25 * * *'), false);   // 小时越界
  assert.equal(isValidCron('0 0 1 13 *'), false);   // 月份越界
  assert.equal(isValidCron('0 0 32 * *'), false);   // 日越界
  assert.equal(isValidCron('0 0 * * 8'), false);    // 星期越界（node-cron 允许 0-7）
});

test('6-3: 非数字 / 任意串不合法', () => {
  assert.equal(isValidCron('abc'), false);
  assert.equal(isValidCron('0 20 * * 2024'), false);
});

test('6-3: 空值可选视为合法（未设置不算非法）', () => {
  assert.equal(isValidCron(null), true);
  assert.equal(isValidCron(undefined), true);
  assert.equal(isValidCron(''), true);
  assert.equal(isValidCron('   '), true);
});

test('6-3: assertCron 不合法抛中文错误', () => {
  assert.throws(() => assertCron('bad', '开始'), /cron 表达式无效/);
  assert.doesNotThrow(() => assertCron('0 20 * * *'));
  assert.doesNotThrow(() => assertCron(''));
});

test('6-3: assertCronConfig 校验 startCron/stopCron', () => {
  assert.doesNotThrow(() => assertCronConfig({ startCron: '0 20 * * *', stopCron: '0 22 * * *' }));
  assert.throws(() => assertCronConfig({ startCron: '99 99 * * *' }, '定时'), /定时开始/);
  assert.throws(() => assertCronConfig({ stopCron: 'nope' }, '定时'), /定时结束/);
  assert.doesNotThrow(() => assertCronConfig(null));
});

test('6-3: assertCronSource 兼容字符串与对象两种提交形态', () => {
  assert.doesNotThrow(() => assertCronSource('0 20 * * *', '定时'));
  assert.throws(() => assertCronSource('xyz', '定时'), /cron 表达式无效/);
  assert.doesNotThrow(() => assertCronSource({ startCron: '0 20 * * *' }, '定时'));
  assert.throws(() => assertCronSource({ startCron: '99 * * * *' }, '定时'), /cron 表达式无效/);
  assert.doesNotThrow(() => assertCronSource(null, '定时'));
  assert.doesNotThrow(() => assertCronSource('', '定时'));
});
