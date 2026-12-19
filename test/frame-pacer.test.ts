import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FramePacer } from '../src/core/frame-pacer.ts';

// A small deterministic random source, so the jitter is the same on every run
function rng(seed = 7) {
  let x = seed;
  return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 0x100000000; };
}

// Captured frames: `fps` a second for `seconds`, each arriving up to +-jitter ms away from its place
function capture(fps: number, seconds: number, jitter = 0, seed = 7): number[] {
  const r = rng(seed);
  const out: number[] = [];
  for (let i = 0, n = Math.round(fps * seconds); i < n; i++) out.push(1000 + i * 1000 / fps + (r() * 2 - 1) * jitter);
  return out.sort((a, b) => a - b);
}

// What the pacer keeps of them (the capture's stamp is the time in microseconds)
function run(p: FramePacer, times: number[]): number[] {
  const kept: number[] = [];
  for (const t of times) {
    const c = p.observe(t * 1000, t);
    if (p.isDue(c)) { p.take(c); kept.push(t); }
  }
  return kept;
}

// The rule this replaced: a frame is kept when 0.9 intervals have passed since the last kept one, by the whole-millisecond clock
function oldRule(fps: number, times: number[]): number[] {
  const kept: number[] = [];
  let last = 0;
  for (const t of times) {
    const now = Math.floor(t);
    if (now - last < 1000 / fps * 0.9) continue;
    last = now;
    kept.push(t);
  }
  return kept;
}

const gaps = (k: number[]) => k.slice(1).map((t, i) => t - k[i]);
const spread = (g: number[]) => Math.max(...g) - Math.min(...g);

test('a 60 fps capture sent at 30 fps is spaced evenly even when the capture jitters', () => {
  const frames = capture(60, 10, 4);
  const kept = run(new FramePacer(30), frames);
  const g = gaps(kept);
  // 30 a second, to within the one frame at the edges
  assert.ok(Math.abs(kept.length - 300) <= 1, `${kept.length} frames`);
  // each gap is two capture intervals, moved by at most the jitter of two frames
  assert.ok(Math.max(...g) <= 33.4 + 8.1 && Math.min(...g) >= 33.4 - 8.1, `gaps ${Math.min(...g).toFixed(1)}..${Math.max(...g).toFixed(1)}`);
  // the old rule on the same capture: gaps of one, two and three capture intervals
  const old = gaps(oldRule(30, frames));
  assert.ok(spread(old) > 14, `the old rule spreads ${spread(old).toFixed(1)} ms`);
  assert.ok(spread(g) < spread(old) / 1.5, `new ${spread(g).toFixed(1)} against old ${spread(old).toFixed(1)}`);
});

test('a 144 Hz capture sent at 60 fps keeps 60 a second, each gap near a slot', () => {
  const frames = capture(144, 10, 0.8);
  const kept = run(new FramePacer(60), frames);
  assert.ok(Math.abs(kept.length - 600) <= 2, `${kept.length} frames`);
  const g = gaps(kept);
  // the nearest frame to every slot: a gap is one slot interval, off by at most a capture interval
  const slot = 1000 / 60, src = 1000 / 144;
  for (const x of g) assert.ok(Math.abs(x - slot) <= src * 1.5, `gap ${x.toFixed(1)}`);
});

test('a capture slower than the stream loses no frame (54 fps against 60)', () => {
  const frames = capture(54, 20, 3);
  const kept = run(new FramePacer(60), frames);
  assert.equal(kept.length, frames.length);
});

test('a capture at exactly the stream rate loses no frame to jitter', () => {
  const frames = capture(60, 20, 3);
  const kept = run(new FramePacer(60), frames);
  // two frames that arrive closer together than half an interval are the only ones that may go
  assert.ok(kept.length >= frames.length - 3, `${kept.length} of ${frames.length}`);
});

test('two frames that arrive bunched together are not both sent', () => {
  const p = new FramePacer(60);
  const kept = run(p, [1000, 1016.7, 1021, 1033.4, 1050]);
  assert.deepEqual(kept, [1000, 1016.7, 1033.4, 1050]);
});

test('after a stall the frames that come in a burst are spaced again', () => {
  const p = new FramePacer(60);
  run(p, capture(60, 1));
  // two seconds without a frame, then frames every 2 ms
  const burst = Array.from({ length: 40 }, (_, i) => 4000 + i * 2);
  const kept = run(p, burst);
  const g = gaps(kept);
  assert.ok(kept.length <= 6, `${kept.length} frames from an 80 ms burst`);
  assert.ok(Math.min(...g) >= 1000 / 60 - 8.4, `closest gap ${Math.min(...g)}`);
});

test('the frame rate can be lowered and raised again; going up does not wait out the old slot', () => {
  const p = new FramePacer(60);
  const idle = capture(60, 2);
  run(p, idle.slice(0, 20));
  p.setFps(5);
  // a few frames at 5 fps
  const at = idle[19];
  const slow = run(p, Array.from({ length: 30 }, (_, i) => at + 16.7 * (i + 1)));
  assert.ok(slow.length >= 2 && slow.length <= 4, `${slow.length} frames in half a second at 5 fps`);
  // something moves: back to 60 on the next frame, not 200 ms later
  p.setFps(60);
  const t = at + 16.7 * 31;
  const c = p.observe(t * 1000, t);
  assert.ok(p.isDue(c));
});

test('the newest frame that was dropped can be sent at its slot', () => {
  const p = new FramePacer(30);
  const c0 = p.observe(1_000_000, 1000);
  assert.ok(p.isDue(c0)); p.take(c0);
  const c1 = p.observe(1_010_000, 1010);
  assert.ok(!p.isDue(c1));
  const wait = p.wait(c1);
  assert.ok(Math.abs(wait - (1000 / 30 - 10)) < 0.01, `${wait}`);
  p.takeDue();
  // the slot is used: the next one is an interval later
  const c2 = p.observe(1_020_000, 1020);
  assert.ok(!p.isDue(c2));
  const c3 = p.observe(1_066_700, 1066.7);
  assert.ok(p.isDue(c3));
});

test('timestamps that do not go forward are not used as a clock; the page clock is', () => {
  const p = new FramePacer(30);
  // a capture that stamps every frame 0
  const kept: number[] = [];
  for (let i = 0; i < 120; i++) {
    const now = 5000 + i * 1000 / 60;
    const t = p.observe(0, now);
    if (p.isDue(t)) { p.take(t); kept.push(now); }
  }
  // 2 seconds at 60 in, 30 a second out (the first frames, before the stamps were given up on, are all let through)
  assert.ok(kept.length >= 58 && kept.length <= 66, `${kept.length}`);
});

test('a stamp that goes back (a seek in a film) starts the grid again and keeps the capture clock', () => {
  const p = new FramePacer(30);
  const times = capture(30, 2);
  run(p, times);
  // the film jumps back to its start
  const kept: number[] = [];
  for (let i = 0; i < 60; i++) {
    const t = i * 1000 / 30;
    const c = p.observe(t * 1000, 9000 + t);
    if (p.isDue(c)) { p.take(c); kept.push(t); }
  }
  assert.equal(kept.length, 60);
});

test('setFps ignores nonsense', () => {
  const p = new FramePacer(60);
  p.setFps(0); p.setFps(-5); p.setFps(NaN);
  const kept = run(p, capture(60, 1));
  assert.ok(kept.length >= 58);
});
