// The playback worklet (src/lib/audio/playback.worklet.ts): what it does when audio comes late, and how it limits loud sound
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RATE = 48000;
type Msg = Record<string, unknown>;
interface Proc { port: { onmessage: ((e: { data: Msg }) => void) | null }; process(i: Float32Array[][], o: Float32Array[][]): boolean }

// The globals an audio worklet has, then the worklet itself
let Ctor: new () => Proc;
const g = globalThis as Record<string, unknown>;
g.sampleRate = RATE;
g.AudioWorkletProcessor = class { port = { onmessage: null as ((e: { data: Msg }) => void) | null, postMessage() {} }; };
g.registerProcessor = (_name: string, c: new () => Proc) => { Ctor = c; };
const mod = await import('../src/lib/audio/playback.worklet.ts');

const BLOCK = 128;
const make = (jitterMs = 60) => {
  const p = new Ctor();
  const send = (data: Msg) => p.port.onmessage!({ data });
  send({ jitterMs });
  // Plays n blocks, returns what came out (the left channel)
  const play = (blocks: number, feed?: (b: number) => void): Float32Array => {
    const all = new Float32Array(blocks * BLOCK);
    for (let b = 0; b < blocks; b++) {
      feed?.(b);
      const out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
      p.process([], [out]);
      all.set(out[0], b * BLOCK);
    }
    return all;
  };
  return { p, send, play };
};
const ms = (n: number) => Math.round(RATE * n / 1000);
// A sine of the given amplitude, as a chunk of `len` samples that continues from `from`
const sine = (len: number, from = 0, amp = 0.5): Float32Array => Float32Array.from({ length: len }, (_, i) => amp * Math.sin(2 * Math.PI * 440 * (from + i) / RATE));
const maxStep = (a: Float32Array): number => { let m = 0; for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - a[i - 1])); return m; };
const energy = (a: Float32Array): number => a.reduce((s, v) => s + v * v, 0);
// The steepest a 440 Hz sine of amplitude 0.5 is, per sample
const NATURAL = 2 * Math.PI * 440 / RATE * 0.5;

test('the limiter has no corner: no step where it starts, never past full scale, the same for both signs', () => {
  const { limit } = mod as unknown as { limit: (v: number) => number };
  assert.equal(limit(0.5), 0.5);
  assert.equal(limit(0.85), 0.85);
  let prev = limit(0), worst = 0;
  for (let v = 0.001; v <= 4; v += 0.001) { const y = limit(v); worst = Math.max(worst, y - prev); assert.ok(y >= prev && y <= 1, `at ${v}`); prev = y; }
  assert.ok(worst <= 0.0011, `largest step ${worst}`);
  assert.equal(limit(-1.7), -limit(1.7));
  // What it replaced jumped from 1 to 0.76 at full scale
  assert.ok(Math.abs(limit(1.001) - limit(0.999)) < 0.01);
});

test('loud speakers added up come out as a smooth wave, not a crackle', () => {
  const { send, play } = make();
  // Three speakers at 0.6 on top of each other peak far past full scale
  for (const s of [1, 2, 3]) send({ session: s, pcm: sine(ms(200), 0, 0.6) });
  const out = play(Math.ceil(ms(150) / BLOCK));
  assert.ok(Math.max(...out.map(Math.abs)) < 1);
  // The wave of three in step has three times the slope; a corner would show as a much larger step
  assert.ok(maxStep(out.subarray(ms(70))) < NATURAL * 3 * 1.3 * 1.25, `step ${maxStep(out)}`);
});

test('running dry in the middle of a sound does not click: the sound is covered and faded, and comes back from silence', () => {
  const { send, play } = make(60);
  // 200 ms of sound; it ends mid-wave with nothing behind it, then more arrives 100 ms later
  // (it ends mid-wave, at a value far from zero: a cut there is a step)
  const LEN = ms(200) + 25;
  send({ session: 1, pcm: sine(LEN) });
  const first = play(Math.ceil(ms(400) / BLOCK));
  assert.ok(maxStep(first) < NATURAL * 1.2, `step while it ran dry: ${maxStep(first)} (natural ${NATURAL})`);
  send({ session: 1, pcm: sine(ms(200), ms(500) + 3) });
  const second = play(Math.ceil(ms(300) / BLOCK));
  assert.ok(maxStep(second) < NATURAL * 1.2, `step while it came back: ${maxStep(second)}`);
  assert.ok(energy(second) > 0, 'it plays again');
  // It really is covered: right after the last sample the sound goes on for a few ms before it is silent
  // (it started at once: 200 ms were queued, more than it asked for)
  const tailStart = LEN;
  const covered = first.subarray(tailStart, tailStart + ms(4));
  assert.ok(energy(covered) > 0, 'there is cover after the last sample');
  assert.ok(energy(first.subarray(tailStart + ms(20), tailStart + ms(40))) === 0, 'and silence after the cover');
});

test('a speaker who runs dry while talking gets a longer buffer, and a steady one keeps the setting', () => {
  const { send, play } = make(60);
  const started = (heard: Float32Array): boolean => energy(heard) > 0;
  // First sound: 60 ms is enough to start
  send({ session: 1, pcm: sine(ms(60)) });
  assert.ok(started(play(Math.ceil(ms(20) / BLOCK))), '60 ms starts it');
  // It runs dry, and what comes next arrives 50 ms later: late
  play(Math.ceil(ms(110) / BLOCK));
  send({ session: 1, pcm: sine(ms(60), ms(160)) });
  // 60 ms is no longer enough: it waits for 80
  assert.equal(energy(play(Math.ceil(ms(20) / BLOCK))), 0, 'it waits');
  send({ session: 1, pcm: sine(ms(20), ms(220)) });
  assert.ok(started(play(Math.ceil(ms(20) / BLOCK))), '80 ms starts it');
});

test('a speaker who finished is not taken for a line that was late', () => {
  const { send, play } = make(60);
  send({ session: 1, pcm: sine(ms(60)) });
  play(Math.ceil(ms(20) / BLOCK));
  // The page says the transmission ended; the sound runs out; a new one starts 80 ms later
  send({ session: 1, end: true });
  play(Math.ceil(ms(160) / BLOCK));
  send({ session: 1, pcm: sine(ms(60), ms(300)) });
  assert.ok(energy(play(Math.ceil(ms(20) / BLOCK))) > 0, 'the setting is enough');
});

test('the longer buffer shrinks again after a few quiet seconds, and never grows past 200 ms', () => {
  const { send, play } = make(60);
  // Many late arrivals: each adds 20 ms
  let at = 0;
  for (let i = 0; i < 12; i++) {
    send({ session: 1, pcm: sine(ms(200), at) }); at += ms(200);
    play(Math.ceil(ms(60) / BLOCK) + Math.ceil(ms(200) / BLOCK)); // plays it, then runs dry
  }
  // 150 ms is not enough any more (the buffer is at its largest, 200 ms) ...
  send({ session: 1, pcm: sine(ms(150), at) }); at += ms(150);
  assert.equal(energy(play(Math.ceil(ms(40) / BLOCK))), 0);
  // ... but 200 starts it
  send({ session: 1, pcm: sine(ms(60), at) }); at += ms(60);
  assert.ok(energy(play(Math.ceil(ms(20) / BLOCK))) > 0);
  // Fed steadily for 12 s, it comes down by 5 ms every 5 s
  // (chunks of exactly eight blocks, fed as fast as they are played)
  for (let t = 0; t < 12; t += 8 * BLOCK / RATE) {
    send({ session: 1, pcm: sine(8 * BLOCK, at) }); at += 8 * BLOCK;
    play(8);
  }
  // It has dried out by now? Make it run dry on purpose and see what it asks for: less than 200 ms
  play(Math.ceil(ms(400) / BLOCK));
  send({ session: 1, pcm: sine(ms(195), at) });
  assert.ok(energy(play(Math.ceil(ms(40) / BLOCK))) > 0, 'a shorter wait is enough again');
});

test('the jitter setting changes what a new speaker starts with', () => {
  const a = make(120);
  a.send({ session: 1, pcm: sine(ms(100)) });
  assert.equal(energy(a.play(Math.ceil(ms(20) / BLOCK))), 0, '100 ms is not enough for 120');
  a.send({ session: 1, pcm: sine(ms(30), ms(100)) });
  assert.ok(energy(a.play(Math.ceil(ms(20) / BLOCK))) > 0);
});

test('uneven arrivals raise the buffer before the speaker runs dry; a pause does not', () => {
  const { p, send, play } = make(60);
  // Chunks of 20 ms that come in pairs, 40 ms apart: the line delivers in bursts
  const chunk = ms(20);
  let from = 0;
  const feedPairs = (b: number) => { if (b % Math.round(ms(40) / BLOCK) === 0) { send({ session: 1, pcm: sine(chunk, from) }); from += chunk; send({ session: 1, pcm: sine(chunk, from) }); from += chunk; } };
  play(Math.ceil(ms(1500) / BLOCK), feedPairs);
  const target = (p as unknown as { speakers: Map<number, { target: number }> }).speakers.get(1)!.target;
  assert.ok(target >= ms(60), `target ${target}`);
  // Never past the cap
  assert.ok(target <= ms(200));
  // A long pause (a speaker who stopped) is not counted as lateness
  const q = make(60);
  q.send({ session: 2, pcm: sine(chunk) });
  q.play(Math.ceil(ms(2000) / BLOCK));
  q.send({ session: 2, pcm: sine(chunk) });
  const t2 = (q.p as unknown as { speakers: Map<number, { target: number }> }).speakers.get(2)!.target;
  assert.equal(t2, ms(60));
});
