import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DecodeGate } from '../src/core/decode-gate.ts';

test('nothing but a keyframe starts the decoder', () => {
  const g = new DecodeGate();
  assert.equal(g.admit(false, 0), 'drop');
  assert.equal(g.admit(false, 0), 'drop');
  assert.equal(g.admit(true, 0), 'decode');
  assert.equal(g.admit(false, 0), 'decode');
  assert.equal(g.skipped, 2);
});

test('a delta frame skipped for a long queue breaks the chain until the next keyframe', () => {
  const g = new DecodeGate({ maxQueue: 8 });
  g.admit(true, 0);
  assert.equal(g.admit(false, 3), 'decode');
  assert.equal(g.admit(false, 9), 'drop');
  // the queue is short again, but the frame before this one was never decoded: still nothing
  assert.equal(g.admit(false, 1), 'drop');
  assert.equal(g.admit(false, 0), 'drop');
  assert.equal(g.waitingForKey, true);
  assert.equal(g.admit(true, 0), 'decode');
  assert.equal(g.waitingForKey, false);
  assert.equal(g.admit(false, 0), 'decode');
});

test('a keyframe that comes while the decoder is far behind restarts it instead of queueing behind old picture', () => {
  const g = new DecodeGate({ maxQueue: 8 });
  g.admit(true, 0);
  assert.equal(g.admit(true, 20), 'restart');
  assert.equal(g.restarts, 1);
  assert.equal(g.admit(false, 0), 'decode');
});

test('a decoder error is put right by starting over, until it keeps failing', () => {
  const g = new DecodeGate({ maxErrors: 2, windowMs: 1000 });
  g.admit(true, 0);
  assert.equal(g.failed(0), true);
  assert.equal(g.admit(false, 0), 'drop');
  assert.equal(g.admit(true, 0), 'decode');
  assert.equal(g.failed(100), true);
  // the third error within the window: give up (the caller falls back to the direct stream)
  assert.equal(g.failed(200), false);
  // errors that are far apart do not add up
  const h = new DecodeGate({ maxErrors: 2, windowMs: 1000 });
  for (let t = 0; t < 10_000; t += 2000) assert.equal(h.failed(t), true);
});
