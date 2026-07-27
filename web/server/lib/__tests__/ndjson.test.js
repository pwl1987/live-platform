import test from 'node:test';
import assert from 'node:assert/strict';
import { splitNdjson } from '../ndjson.js';

test('splitNdjson 拆分多行', () => {
  const { lines, remainder } = splitNdjson('{"a":1}\n{"b":2}\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  assert.equal(remainder, '');
});

test('splitNdjson 跨块拼接半行', () => {
  let r = splitNdjson('{"a":1}\n{"b":', '');
  assert.deepEqual(r.lines, ['{"a":1}']);
  r = splitNdjson('2}\n', r.remainder);
  assert.deepEqual(r.lines, ['{"b":2}']);
  assert.equal(r.remainder, '');
});

test('splitNdjson 跳过空行', () => {
  const { lines } = splitNdjson('\n\n{"a":1}\n\n');
  assert.deepEqual(lines, ['{"a":1}']);
});
