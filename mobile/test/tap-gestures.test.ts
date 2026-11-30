import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOUBLE_MS, TapGestures, type TapAction, type TapTimers } from '../../src/lib/tap-gestures.ts';

// A clock the test moves by hand, with timers that fire when it passes them
function setup(initiallyShown = false) {
  let t = 1000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: TapTimers = {
    now: () => t,
    set: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
    clear: id => { timers.delete(id as number); }
  };
  const seen: TapAction[] = [];
  let shown = initiallyShown;
  const g = new TapGestures(a => { seen.push(a); if (a.kind === 'reveal') shown = true; }, () => shown, clock);
  const advance = (ms: number) => {
    t += ms;
    for (const [id, x] of [...timers]) if (x.at <= t) { timers.delete(id); x.fn(); }
  };
  return { g, seen, advance, setShown: (v: boolean) => { shown = v; } };
}

test('the first tap with the controls hidden only shows them', () => {
  const { g, seen, advance } = setup(false);
  g.tap(0.5);
  advance(1000);
  assert.deepEqual(seen, [{ kind: 'reveal' }]);
});

test('a tap with the controls shown pauses or plays, after the double tap window', () => {
  const { g, seen, advance } = setup(true);
  g.tap(0.5);
  assert.deepEqual(seen, [], 'not yet: a second tap could follow');
  advance(DOUBLE_MS + 1);
  assert.deepEqual(seen, [{ kind: 'toggle' }]);
});

test('a double tap on the right jumps forward and does not pause', () => {
  const { g, seen, advance } = setup(true);
  g.tap(0.9);
  advance(100);
  g.tap(0.9);
  advance(1000);
  assert.deepEqual(seen, [{ kind: 'seek', dir: 1, taps: 1 }]);
});

test('a double tap on the left jumps back', () => {
  const { g, seen, advance } = setup(true);
  g.tap(0.1);
  advance(100);
  g.tap(0.12);
  advance(1000);
  assert.deepEqual(seen, [{ kind: 'seek', dir: -1, taps: 1 }]);
});

test('a double tap with the controls hidden shows them once and still jumps', () => {
  const { g, seen, advance } = setup(false);
  g.tap(0.9);
  advance(100);
  g.tap(0.9);
  advance(1000);
  assert.deepEqual(seen, [{ kind: 'reveal' }, { kind: 'seek', dir: 1, taps: 1 }]);
});

test('more taps right after a jump keep jumping the same way', () => {
  const { g, seen, advance } = setup(true);
  g.tap(0.9); advance(100); g.tap(0.9);
  advance(200); g.tap(0.9);
  advance(200); g.tap(0.85);
  advance(1000);
  assert.deepEqual(seen.map(a => a.kind === 'seek' ? a.taps : a.kind), [1, 2, 3]);
});

test('the run ends when the taps stop: the next tap is a first tap again', () => {
  const { g, seen, advance } = setup(true);
  g.tap(0.9); advance(100); g.tap(0.9);
  advance(2000);
  g.tap(0.9);
  advance(DOUBLE_MS + 1);
  assert.deepEqual(seen.map(a => a.kind), ['seek', 'toggle']);
});

test('two taps on different sides are not a double tap', () => {
  const { g, seen, advance } = setup(true);
  g.tap(0.1);
  advance(100);
  g.tap(0.9);
  advance(1000);
  assert.deepEqual(seen.map(a => a.kind), ['toggle']);
});

test('the middle of the picture never jumps: two taps there pause or play', () => {
  const { g, seen, advance } = setup(true);
  g.tap(0.5);
  advance(100);
  g.tap(0.5);
  advance(1000);
  assert.ok(seen.every(a => a.kind !== 'seek'));
  assert.ok(seen.some(a => a.kind === 'toggle'));
});
