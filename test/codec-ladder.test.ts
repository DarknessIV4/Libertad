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
