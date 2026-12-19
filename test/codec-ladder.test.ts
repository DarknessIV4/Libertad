import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codecOrder, StepDown } from '../src/core/codec-ladder.ts';

test('AV1 goes first only when asked for', () => {
  assert.deepEqual(codecOrder(false), ['video/H264', 'video/VP9', 'video/VP8']);
  assert.deepEqual(codecOrder(true), ['video/AV1', 'video/H264', 'video/VP9', 'video/VP8']);
});

test('one slow sample changes nothing, two in a row step down', () => {
  const s = new StepDown({ fps: 60, height: 1080, codec: 'video/AV1' }, 'quality', codecOrder(true));
  assert.equal(s.sample(10), null);
  assert.equal(s.sample(0), null);
  assert.equal(s.sample(10), null);
  assert.deepEqual(s.sample(10), { fps: 40, height: 1080, codec: 'video/AV1' });
});

test('quality mode lowers the frame rate first, fps mode the height first', () => {
  const q = new StepDown({ fps: 30, height: 1080, codec: 'video/AV1' }, 'quality', codecOrder(true));
  q.sample(9); assert.equal(q.sample(9)?.fps, 20);
  const f = new StepDown({ fps: 30, height: 1080, codec: 'video/AV1' }, 'fps', codecOrder(true));
  f.sample(9); assert.equal(f.sample(9)?.height, 810);
});

test('with nothing left to lower the codec moves down the ladder and ends on VP8, then stays', () => {
  const s = new StepDown({ fps: 15, height: 540, codec: 'video/AV1' }, 'quality', codecOrder(true));
  const seen: string[] = [];
  for (let i = 0; i < 20; i++) { const r = s.sample(99); if (r) seen.push(r.codec); }
  assert.deepEqual(seen, ['video/H264', 'video/VP9', 'video/VP8']);
  assert.equal(s.shape.codec, 'video/VP8');
});

// ─── Giving back what was taken ───
const calm = (s: StepDown, n: number, cost = 0) => { let r = null; for (let i = 0; i < n; i++) r = s.sample(0, cost) ?? r; return r; };
const down = (s: StepDown) => { s.sample(9); return s.sample(9); };
const T = { after: 10, maxAfter: 80, window: 5, loadMs: 700 };

test('after a calm stretch the frame rate comes back, one step at a time, never above the start', () => {
  const s = new StepDown({ fps: 60, height: 1080, codec: 'video/H264' }, 'quality', ['video/H264'], { minFps: 15, minHeight: 1080 }, 4, T);
  down(s); down(s);
  assert.equal(s.shape.fps, 26);
  assert.equal(s.state, 'frame rate 26 of 60');
  // not before the calm stretch is over
  for (let i = 0; i < 9; i++) assert.equal(s.sample(0, 3), null);
  assert.equal(s.sample(0, 3)?.fps, 39);
  assert.equal(s.ups, 1);
  calm(s, 10, 3);
  assert.equal(s.shape.fps, 59);
  calm(s, 10, 3);
  assert.equal(s.shape.fps, 60);
  assert.equal(s.state, null);
  // fully back: nothing more to give back
  assert.equal(calm(s, 50, 3), null);
  assert.equal(s.shape.fps, 60);
});

test('a busy sample starts the calm stretch over', () => {
  const s = new StepDown({ fps: 60, height: 1080, codec: 'video/H264' }, 'quality', ['video/H264'], { minFps: 15, minHeight: 1080 }, 4, T);
  down(s);
  for (let i = 0; i < 9; i++) s.sample(0, 3);
  s.sample(6);               // one busy sample (not two: nothing is lowered further)
  for (let i = 0; i < 9; i++) assert.equal(s.sample(0, 3), null);
  assert.ok(s.sample(0, 3));
});

test('the encoder\'s own frame time decides whether a step up is affordable', () => {
  const s = new StepDown({ fps: 60, height: 1080, codec: 'video/H264' }, 'quality', ['video/H264'], { minFps: 15, minHeight: 1080 }, 4, T);
  down(s);                   // 40
  // 20 ms a frame at 60 fps is 1200 ms of work a second: no
  assert.equal(calm(s, 30, 20), null);
  assert.equal(s.shape.fps, 40);
  // the load goes (7 ms a frame): the very next calm sample takes the step
  assert.equal(s.sample(0, 7)?.fps, 60);
});

test('a step up that is followed by a step down makes the next wait twice as long; one that holds does not', () => {
  const s = new StepDown({ fps: 60, height: 1080, codec: 'video/H264' }, 'quality', ['video/H264'], { minFps: 15, minHeight: 1080 }, 4, T);
  down(s);
  calm(s, 10, 3);
  assert.equal(s.shape.fps, 60);
  // too early: busy again inside the window
  down(s);
  assert.equal(s.shape.fps, 40);
  for (let i = 0; i < 19; i++) assert.equal(s.sample(0, 3), null, `sample ${i}`);
  assert.equal(s.sample(0, 3)?.fps, 60);
  // this one holds for longer than the window, so the wait is back to normal
  calm(s, 10, 3);
  down(s);
  for (let i = 0; i < 9; i++) assert.equal(s.sample(0, 3), null);
  assert.ok(s.sample(0, 3));
});

test('the wait doubles after every step up that did not hold, and stops growing at its limit', () => {
  const s = new StepDown({ fps: 60, height: 1080, codec: 'video/H264' }, 'quality', ['video/H264'], { minFps: 15, minHeight: 1080 }, 4, T);
  const waits: number[] = [];
  for (let round = 0; round < 6; round++) {
    down(s);
    let n = 1;
    while (!s.sample(0, 3)) n++;
    waits.push(n);
  }
  assert.deepEqual(waits, [10, 20, 40, 80, 80, 80]);
});

test('the last thing taken is the first given back (height before frame rate in quality mode)', () => {
  const s = new StepDown({ fps: 60, height: 1440, codec: 'video/H264' }, 'quality', ['video/H264'], { minFps: 30, minHeight: 720 }, 4, T);
  // frame rate to its floor, then the height
  down(s); down(s);           // 60 -> 40 -> 30 (floor)
  down(s);                    // height 1080
  assert.equal(s.shape.height, 1080);
  assert.equal(s.shape.fps, 30);
  calm(s, 10, 2);
  assert.equal(s.shape.height, 1440);
  assert.equal(s.shape.fps, 30);
  calm(s, 10, 2);
  assert.equal(s.shape.fps, 45);
});

test('a codec comes back only when there is a lot of room', () => {
  const ladder = ['video/AV1', 'video/H264', 'video/VP8'] as const;
  const s = new StepDown({ fps: 15, height: 540, codec: 'video/AV1' }, 'quality', [...ladder], { minFps: 15, minHeight: 540 }, 4, T);
  down(s);
  assert.equal(s.shape.codec, 'video/H264');
  // 40 ms a frame at 15 fps: 600 ms a second; a codec that costs 3 times as much does not fit
  assert.equal(calm(s, 30, 40), null);
  assert.equal(s.shape.codec, 'video/H264');
  assert.equal(calm(s, 10, 10)?.codec, 'video/AV1');
});

test('exhausted says when nothing is left to give up', () => {
  const s = new StepDown({ fps: 30, height: 1080, codec: 'video/H264' }, 'quality', ['video/H264'], { minFps: 15, minHeight: 1080 }, 4, T);
  assert.equal(s.exhausted, false);
  down(s);
  assert.equal(s.shape.fps, 20);
  down(s);
  assert.equal(s.shape.fps, 15);
  assert.equal(s.exhausted, true);
  assert.equal(down(s), null);
});
