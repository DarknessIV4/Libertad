import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RawSender, type Hub } from '../../src/lib/raw-video.ts';
import { FrameAssembler, keyRequest, report } from '../../src/lib/raw-frames.ts';

// A data channel that records what is sent and lets the test decide how full it is
function fakeChannel() {
  const handlers = new Map<string, ((e: unknown) => void)[]>();
  const sent: Uint8Array[] = [];
  const dc = {
    readyState: 'open',
    bufferedAmount: 0,
    binaryType: '',
    addEventListener(type: string, cb: (e: unknown) => void) { handlers.set(type, [...(handlers.get(type) ?? []), cb]); },
    send(m: Uint8Array) { sent.push(m); },
    close() { dc.readyState = 'closed'; }
  };
  return { dc: dc as unknown as RTCDataChannel, raw: dc, sent, emit: (type: string, e: unknown = {}) => handlers.get(type)?.forEach(cb => cb(e)) };
}

function fakeHub() {
  let listener: ((f: { key: boolean; ts: number; data: Uint8Array }) => void) | null = null;
  const calls = { keyFrames: 0, bitrates: [] as number[] };
  const hub: Hub = {
    subscribe(cb) { listener = cb; return () => { listener = null; }; },
    keyFrame() { calls.keyFrames++; },
    setBitrate(bps) { calls.bitrates.push(bps); }
  };
  return { hub, calls, frame: (key: boolean, size = 1000) => listener?.({ key, ts: 1_000_000, data: new Uint8Array(size).fill(key ? 1 : 2) }), listening: () => listener !== null };
}

test('a viewer starts on a keyframe: it is asked for, deltas wait for it', () => {
  const h = fakeHub(), c = fakeChannel();
  const tx = new RawSender(c.dc, 4_000_000, h.hub);
  assert.ok(h.listening());
  assert.equal(h.calls.keyFrames, 1);
  h.frame(false);
  assert.equal(c.sent.length, 0);
  h.frame(true);
  h.frame(false);
  const rx = new FrameAssembler();
  const frames = c.sent.map(m => rx.push(m).frame).filter(Boolean);
  assert.deepEqual(frames.map(f => f!.key), [true, false]);
  tx.close();
});

test('a clogged channel drops frames, asks for a keyframe, and resumes with one', () => {
  const h = fakeHub(), c = fakeChannel();
  const tx = new RawSender(c.dc, 4_000_000, h.hub);
  h.frame(true);
  const before = c.sent.length;
  c.raw.bufferedAmount = 5_000_000;
  h.frame(false);
  assert.equal(c.sent.length, before, 'nothing is sent into a full channel');
  c.raw.bufferedAmount = 0;
  h.frame(false);
  assert.equal(c.sent.length, before, 'deltas stay out until a keyframe');
  h.frame(true);
  assert.ok(c.sent.length > before);
  h.frame(false);
  const rx = new FrameAssembler();
  const frames = c.sent.map(m => rx.push(m).frame).filter(Boolean);
  assert.equal(frames.length, 3);
  tx.close();
});

test('the encoder follows the connection: down fast when it overflows or loses, up slowly when it keeps up', () => {
  const h = fakeHub(), c = fakeChannel();
  const tx = new RawSender(c.dc, 8_000_000, h.hub);
  const start = tx.target;
  const now = Date.now();
  c.raw.bufferedAmount = 9_000_000;
  tx.adapt(now + 1000);
  assert.ok(tx.target < start);
  const low = tx.target;
  c.raw.bufferedAmount = 0;
  tx.adapt(now + 2000);
  assert.equal(tx.target, low, 'a calm second is not enough');
  tx.adapt(now + 6000);
  assert.ok(tx.target > low);
  // The viewer reports losing frames
  c.emit('message', { data: report(10, 50).buffer });
  const before = tx.target;
  tx.adapt(now + 7000);
  assert.ok(tx.target < before);
  assert.ok(tx.target >= 1_000_000, 'never below the floor');
  tx.close();
});

test('the encoder is never told more than the sharer allows, and goes back to its own rate at the end', () => {
  const h = fakeHub(), c = fakeChannel();
  const tx = new RawSender(c.dc, 2_000_000, h.hub);
  assert.ok(h.calls.bitrates.every(b => b <= 2_000_000));
  for (let i = 0; i < 20; i++) tx.adapt(Date.now() + 10_000 * (i + 1));
  assert.ok(tx.target <= 2_000_000);
  tx.close();
  assert.equal(h.calls.bitrates.at(-1), 0);
});

test('a keyframe request from the viewer reaches the encoder, and a closed channel stops everything', () => {
  const h = fakeHub(), c = fakeChannel();
  const tx = new RawSender(c.dc, 4_000_000, h.hub);
  const n = h.calls.keyFrames;
  const later = Date.now() + 700;
  const realNow = Date.now;
  Date.now = () => later;
  try { c.emit('message', { data: keyRequest().buffer }); } finally { Date.now = realNow; }
  assert.equal(h.calls.keyFrames, n + 1);
  c.emit('close');
  assert.equal(h.listening(), false);
  h.frame(true);
  assert.equal(c.sent.length, 0);
  tx.close();
});
