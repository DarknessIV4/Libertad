import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PALETTE, addRecent, cleanRecent } from '../src/core/draw-colors.ts';

test('sixteen different colors', () => {
  assert.equal(new Set(PALETTE.map(p => p[0])).size, 16);
});

test('the last four used, newest first, each once', () => {
  let l: string[] = [];
  for (const c of ['#111111', '#222222', '#333333', '#444444', '#555555']) l = addRecent(l, c);
  assert.deepEqual(l, ['#555555', '#444444', '#333333', '#222222']);
  assert.deepEqual(addRecent(l, '#333333'), ['#333333', '#555555', '#444444', '#222222']);
});

test('a saved list that is not usable is dropped', () => {
  assert.deepEqual(cleanRecent('x'), []);
  assert.deepEqual(cleanRecent(['red', 5, '#abcdef', '#abcdef']), ['#abcdef']);
});
