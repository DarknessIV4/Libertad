import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, bestLag, latencyWindows, pulseLevel, frameStats, type Series } from '../src/core/bench-math.ts';

// A deterministic stand-in for noise
const noise = (i: number) => Math.sin(i * 12.9898) * 43758.5453 % 1;

function sample(f: (t: number) => number, fps: number, ms: number, shift = 0, jitter = 0, noiseAmp = 0): Series {
  const out: Series = { t: [], v: [] };
  const dt = 1000 / fps;
  for (let i = 0, t = 0; t < ms; i++, t += dt) { out.t.push(t + shift + noise(i) * jitter); out.v.push(f(t) + noise(i + 7) * noiseAmp); }
  return out;
}

test('summarize gives nearest-rank percentiles and ignores NaN', () => {
  const s = summarize([5, 1, 3, 2, 4, NaN, 100, 6, 7, 8]);
  assert.equal(s.n, 9);
  assert.equal(s.min, 1);
  assert.equal(s.max, 100);
  assert.equal(s.p50, 5);
  assert.equal(summarize([]).n, 0);
});

test('the delay between the pulse and a delayed, noisy, thinner copy of it is found', () => {
  const src = sample(pulseLevel, 60, 20000);
  // What the viewer sees: 30 frames a second, 120 ms later, a third of the contrast, with noise
  const rcv = sample(t => 100 + (pulseLevel(t - 120) - 127) / 3, 30, 20000, 0, 2, 1.5);
  const lag = bestLag(src, rcv, 0, rcv.t.length)!;
  assert.ok(Math.abs(lag.ms - 120) < 6, `lag ${lag.ms}`);
  assert.ok(lag.r > 0.95);
  assert.ok(lag.margin > 0.1);
});

test('windows give a median and show a delay that changes', () => {
  const src = sample(pulseLevel, 60, 40000);
  const rcv = sample(t => t < 20000 ? pulseLevel(t - 80) : pulseLevel(t - 200), 30, 40000);
  const res = latencyWindows(src, rcv, { windowMs: 8000, hopMs: 4000 })!;
  assert.ok(res.accepted >= 5);
  assert.ok(res.ms.min < 110 && res.ms.max > 170, JSON.stringify(res.ms));
});

test('a still picture gives no latency, not a wrong one', () => {
  const src = sample(pulseLevel, 60, 20000);
  const rcv = sample(() => 90, 30, 20000, 0, 0, 0.2);
  assert.equal(latencyWindows(src, rcv), null);
});

test('a picture that does not follow the signal gives no latency', () => {
  const src = sample(pulseLevel, 60, 20000);
  const rcv = sample(t => 128 + 60 * Math.sin(t / 777) * Math.cos(t / 313), 30, 20000);
  const res = latencyWindows(src, rcv, { minR: 0.85 });
  assert.equal(res, null);
});

test('the pulse stays in its mild range and changes slowly', () => {
  let lo = 255, hi = 0, maxStep = 0, prev = pulseLevel(0);
  for (let t = 0; t < 30000; t += 16) { const v = pulseLevel(t); lo = Math.min(lo, v); hi = Math.max(hi, v); maxStep = Math.max(maxStep, Math.abs(v - prev)); prev = v; }
  assert.ok(lo >= 40 && hi <= 215);
  assert.ok(maxStep < 12, `step ${maxStep}`);
});

test('frame stats count frames that took over one and a half refreshes', () => {
  const s = frameStats([16.7, 16.7, 16.7, 40, 16.7], 16.7);
  assert.equal(s.janks, 1);
  assert.ok(s.fps > 40 && s.fps < 55);
});
