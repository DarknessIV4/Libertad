import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanLimit, overLimit } from '../src/core/yt-limit.ts';

const f = (path: string, size: number, time: number) => ({ path, size, time });
const names = (l: { path: string }[]) => l.map(x => x.path);

test('the limit is 1024 MB and on until changed', () => {
  assert.deepEqual(cleanLimit(undefined), { on: true, mb: 1024 });
  assert.deepEqual(cleanLimit({ on: false, mb: 2000 }), { on: false, mb: 2000 });
  assert.equal(cleanLimit({ mb: 1 }).mb, 150);
  assert.equal(cleanLimit({ mb: NaN }).mb, 1024);
});

test('the oldest files go, only as many as needed', () => {
  const files = [f('new', 40, 3), f('old', 40, 1), f('mid', 40, 2)];
  assert.deepEqual(names(overLimit(files, 120)), []);
  assert.deepEqual(names(overLimit(files, 100)), ['old']);
  assert.deepEqual(names(overLimit(files, 50)), ['old', 'mid']);
});

test('the file just downloaded stays', () => {
  assert.deepEqual(names(overLimit([f('a', 40, 1), f('b', 40, 2)], 50, 'a')), ['b']);
});
