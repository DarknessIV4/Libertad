import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSize, limitFrom, cleanLimit, formatSize, ABSOLUTE_MAX_FILE, DEFAULT_MAX_FILE } from '../src/core/file-size.ts';

test('sizes are understood with their units', () => {
  assert.equal(parseSize('100 GB'), 100 * 1024 ** 3);
  assert.equal(parseSize('300TB'), 300 * 1024 ** 4);
  assert.equal(parseSize('2 pb'), 2 * 1024 ** 5);
  assert.equal(parseSize('1.5tb'), 1.5 * 1024 ** 4);
  assert.equal(parseSize('2,5 GB'), 2.5 * 1024 ** 3);
  assert.equal(parseSize('500 MB'), 500 * 1024 ** 2);
  assert.equal(parseSize('50'), 50 * 1024 ** 3, 'a bare number is GB');
  for (const bad of ['', 'abc', '10 XB', '-5 GB', '1e3 GB', 'GB']) assert.equal(parseSize(bad), null, bad);
});
test('the limit stays between 1 MB and 5 PB', () => {
  assert.deepEqual(limitFrom('5 PB'), { bytes: ABSOLUTE_MAX_FILE, clamped: false });
  assert.deepEqual(limitFrom('6 PB'), { bytes: ABSOLUTE_MAX_FILE, clamped: true });
  assert.equal(limitFrom('9999999 TB')?.bytes, ABSOLUTE_MAX_FILE);
  assert.equal(limitFrom('1 KB')?.clamped, true);
  assert.equal(limitFrom('nope'), null);
  assert.equal(cleanLimit(undefined), DEFAULT_MAX_FILE);
  assert.equal(cleanLimit(NaN), DEFAULT_MAX_FILE);
  assert.equal(cleanLimit(1e30), ABSOLUTE_MAX_FILE);
  assert.ok(ABSOLUTE_MAX_FILE < Number.MAX_SAFE_INTEGER, 'positions in the group protocol stay exact');
});
test('a size is written back the short way', () => {
  assert.equal(formatSize(DEFAULT_MAX_FILE), '100 GB');
  assert.equal(formatSize(300 * 1024 ** 4), '300 TB');
  assert.equal(formatSize(1.5 * 1024 ** 4), '1.5 TB');
  assert.equal(formatSize(ABSOLUTE_MAX_FILE), '5 PB');
  assert.equal(parseSize(formatSize(1.25 * 1024 ** 3)), 1.25 * 1024 ** 3);
});
