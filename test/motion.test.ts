import { test } from 'node:test';
import assert from 'node:assert/strict';
import { differs, IdleTracker, LOOK_EVERY_MS, LOOK_EVERY_ACTIVE_MS, MOTION_W, MOTION_H } from '../src/core/motion.ts';

const grey = (v: number) => new Uint8ClampedArray(MOTION_W * MOTION_H * 4).fill(v);
// one pixel set to white at index i
const withPixels = (base: Uint8ClampedArray, ...at: number[]) => { const c = base.slice(); for (const i of at) { c[i * 4] = 255; c[i * 4 + 1] = 255; c[i * 4 + 2] = 255; } return c; };

test('a copy that differs in two pixels is motion, in one pixel (a caret edge) it is not', () => {
  const a = grey(100);
  assert.equal(differs(a, a.slice()), false);
  assert.equal(differs(a, withPixels(a, 10)), false);
  assert.equal(differs(a, withPixels(a, 10, 5000)), true);
  assert.equal(differs(a, new Uint8ClampedArray(8)), true, 'a copy of another size is a change');
});

test('small changes of colour (compression noise) are not motion', () => {
  const a = grey(100);
  const b = grey(110);
  assert.equal(differs(a, b), false);
});

test('a screen that shows nothing new becomes idle after the idle time, and a change wakes it', () => {
  const t = new IdleTracker(2000, 0);
  const a = grey(100);
  assert.equal(t.look(0, 0, a), null);
  assert.equal(t.tick(1500), null);
  assert.equal(t.tick(2000), true);
  assert.equal(t.idle, true);
  // still nothing new: no event
  assert.equal(t.look(100, 2100, a.slice()), null);
  assert.equal(t.tick(2300), null);
  // a change wakes it
  assert.equal(t.look(200, 2400, withPixels(a, 1, 2, 3)), false);
  assert.equal(t.idle, false);
});

test('a screen that keeps changing never becomes idle', () => {
  const t = new IdleTracker(2000, 0);
  let wall = 0;
  for (let i = 0; i < 50; i++) { wall += 200; t.look(wall, wall, withPixels(grey(100), i + 1, i + 2000)); assert.equal(t.tick(wall), null); }
  assert.equal(t.idle, false);
});

test('a moving screen is looked at less often than an idle one (every look is a read-back)', () => {
  const t = new IdleTracker(2000, 0);
  t.look(1000, 1000, grey(100));
  assert.equal(t.due(1000 + LOOK_EVERY_MS), false, 'active: the short interval is not enough');
  assert.equal(t.due(1000 + LOOK_EVERY_ACTIVE_MS), true);
  // idle: the short interval
  t.tick(5000);
  assert.equal(t.idle, true);
  t.look(5000, 5000, grey(100));
  assert.equal(t.due(5000 + LOOK_EVERY_MS - 1), false);
  assert.equal(t.due(5000 + LOOK_EVERY_MS), true);
});
