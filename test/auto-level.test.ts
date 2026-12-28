import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoLevel } from '../src/lib/audio/auto-level.ts';

// A 10 ms tone at the given RMS level
const tone = (db: number) => Float32Array.from({ length: 480 }, (_, i) => Math.SQRT2 * 10 ** (db / 20) * Math.sin(2 * Math.PI * i / 48));
const rmsOf = (f: Float32Array) => Math.sqrt(f.reduce((a, v) => a + v * v, 0) / f.length);
// Feeds `seconds` of speech at one level and returns the level that comes out at the end, in dBFS
function run(level: AutoLevel, db: number, seconds: number, inputGain = 1): number {
  let out = 0;
  for (let i = 0; i < seconds * 100; i++) { const f = tone(db); out = level.process(f, rmsOf(f), inputGain); }
  return 20 * Math.log10(out);
}
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.5, `${a} should be about ${b}`);

test('a quiet voice is raised to the target and stays there through a long call', () => {
  const l = new AutoLevel();
  near(run(l, -32, 20), -20);
  near(run(l, -32, 3600), -20);
});

test('after loud speech the level comes back by itself', () => {
  const l = new AutoLevel();
  run(l, -32, 20);
  run(l, -6, 30);
  near(run(l, -32, 20), -20);
});

test('it never turns a voice down', () => {
  near(run(new AutoLevel(), -8, 20), -8);
});

test('silence changes nothing', () => {
  const l = new AutoLevel();
  run(l, -32, 20);
  run(l, -80, 600);
  near(run(l, -32, 0.1), -20);
});

test('the input volume slider is not undone', () => {
  // Half the input volume (-6 dB) stays 6 dB under the target
  near(run(new AutoLevel(), -38, 20, 0.5), -26);
});

test('the boost does not push peaks past full scale', () => {
  const l = new AutoLevel();
  run(l, -38, 20);
  const f = tone(-6);
  l.process(f, rmsOf(f), 1);
  assert.ok(Math.max(...f.map(Math.abs)) <= 0.951);
});
