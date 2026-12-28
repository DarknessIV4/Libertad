import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlayoutSync, HoldQueue, CaptureClock } from '../src/core/swarm-sync.ts';
import { SoundBuffer } from '../src/core/swarm-sync.ts';

// Feeds both kinds for `secs` seconds: video at 60 fps with lag vLag, sound packs every 60 ms with lag aLag.
// The sharer's clock is `off` ms away from the viewer's.
function run(sync: PlayoutSync, vLag: number, aLag: number, secs: number, off = 123456, start = 0) {
  let vHold = 0, aHold = 0;
  for (let t = start; t < start + secs * 1000; t += 10) {
    if (t % 60 === 0) aHold = sync.note('audio', (t - off) >>> 0, t + aLag);
    if (t % 20 === 0) vHold = sync.note('video', (t - off) >>> 0, t + vLag);
  }
  return { vHold, aHold };
}

test('the faster picture is held to the sound', () => {
  const s = new PlayoutSync();
  const { vHold, aHold } = run(s, 50, 150, 4);
  assert.ok(Math.abs(vHold - 120) <= 2, `picture hold ${vHold}`);
  assert.ok(aHold <= 20, `sound hold ${aHold}`); // the slower kind only gets the margin
});

test('the faster sound is held to the picture', () => {
  const s = new PlayoutSync();
  const { vHold, aHold } = run(s, 200, 90, 4);
  assert.ok(vHold <= 20);
  assert.ok(Math.abs(aHold - 130) <= 2, `sound hold ${aHold}`);
});

test('nothing is held without sound', () => {
  const s = new PlayoutSync();
  let h = 0;
  for (let t = 0; t < 5000; t += 20) h = s.note('video', t, t + 60);
  assert.equal(h, 0);
  assert.equal(s.skewMs(5000), null);
});

test('two clocks that do not agree (an old sharer) are left alone', () => {
  const s = new PlayoutSync();
  const { vHold, aHold } = run(s, 50, 5050, 4);
  assert.equal(vHold, 0); assert.equal(aHold, 0);
});

test('stamps that wrap past 2^32 still line up', () => {
  const s = new PlayoutSync();
  let vHold = 0;
  for (let t = 0; t < 4000; t += 10) {
    const stamp = (4294967296 - 1000 + t) >>> 0;
    if (t % 60 === 0) s.note('audio', stamp, t + 150);
    if (t % 20 === 0) vHold = s.note('video', stamp, t + 50);
  }
  assert.ok(Math.abs(vHold - 120) <= 2, `picture hold ${vHold}`);
});

test('the hold never passes the maximum, and the trim moves it', () => {
  const s = new PlayoutSync({ maxHoldMs: 100 });
  assert.equal(run(s, 0, 400, 4).vHold, 100);
  const t = new PlayoutSync({ trimMs: () => 40 });
  assert.ok(Math.abs(run(t, 50, 150, 4).vHold - 160) <= 2);
  const u = new PlayoutSync({ trimMs: () => -40 });
  assert.ok(Math.abs(run(u, 50, 150, 4).aHold - 60) <= 2);
});

test('a stream that loses its sound stops being held', () => {
  const s = new PlayoutSync();
  run(s, 50, 150, 4);
  let h = -1;
  for (let t = 4000; t < 9000; t += 20) h = s.note('video', (t - 123456) >>> 0, t + 50);
  assert.equal(h, 0);
});

test('the skew is reported', () => {
  const s = new PlayoutSync();
  run(s, 50, 150, 4);
  assert.equal(s.skewMs(4000), 100);
});

test('the queue keeps order and releases on time', () => {
  const q = new HoldQueue<string>();
  q.push('a', 100); q.push('b', 50); q.push('c', 200);
  assert.equal(q.next(), 100);
  assert.deepEqual(q.take(99), []);
  assert.deepEqual(q.take(100), ['a', 'b']);
  assert.deepEqual(q.take(300), ['c']);
  assert.equal(q.next(), null);
});

test('sound timestamps on another clock are mapped onto the page clock', () => {
  const c = new CaptureClock();
  const base = 9_000_000_000_000; // microseconds, nothing like the page clock
  for (let t = 1000; t < 3000; t += 10) c.observe(base + t * 1000, t + (t % 30 === 0 ? 8 : 2));
  const s = c.stamp(base + 3000 * 1000, 3000)!;
  assert.ok(Math.abs(s - 3002) <= 6, `stamp ${s}`);
  assert.equal(new CaptureClock().stamp(5, 0), null);
});

test('sound buffer: swapped packs come out in the order they were captured, after the cushion', () => {
  const b = new SoundBuffer<number>(60, 250);
  assert.ok(b.push(0, 0, 1000));
  assert.ok(b.push(2, 80, 1085));
  assert.ok(b.push(1, 40, 1090), 'the older of two swapped packs is kept');
  assert.deepEqual(b.take(1059), []);
  assert.deepEqual(b.take(1300), [0, 1, 2]);
});

test('sound buffer: repeats and packs older than what played are refused, a restarted clock is not', () => {
  const b = new SoundBuffer<number>();
  assert.ok(b.push(1, 10_000, 1000));
  assert.ok(!b.push(1, 10_000, 1001));
  b.take(2000);
  assert.ok(!b.push(0, 9_960, 2000));
  assert.ok(b.push(2, 100, 2000));
});

test('sound buffer: the cushion follows the jitter and stays inside its limits', () => {
  const b = new SoundBuffer<number>(60, 250);
  b.push(0, 0, 1000);
  assert.equal(b.cushionMs, 60);
  b.push(1, 40, 1190);
  assert.equal(b.cushionMs, 160);
  b.push(2, 80, 2080);
  assert.equal(b.cushionMs, 250);
});
