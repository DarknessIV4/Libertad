import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitFrame, FrameAssembler, report, parseReport, PAYLOAD, HEADER } from '../src/lib/raw-frames.ts';

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);
const feed = (a: FrameAssembler, msgs: Uint8Array[]) => msgs.map(m => a.push(m));

test('a frame of several pieces comes back whole', () => {
  const data = bytes(PAYLOAD * 3 + 100);
  const msgs = splitFrame(0, true, 1234, data);
  assert.equal(msgs.length, 4);
  assert.equal(msgs[0].length, HEADER + PAYLOAD);
  const out = feed(new FrameAssembler(), msgs);
  assert.deepEqual(out.slice(0, 3).map(r => r.frame), [null, null, null]);
  const f = out[3].frame!;
  assert.ok(f.key);
  assert.equal(f.id, 0);
  assert.equal(f.ts, 1234);
  assert.deepEqual(f.data, data);
});

test('a small and an empty frame are one piece', () => {
  const a = new FrameAssembler();
  assert.equal(splitFrame(0, true, 0, new Uint8Array(0)).length, 1);
  assert.deepEqual(a.push(splitFrame(0, true, 0, bytes(10))[0]).frame?.data, bytes(10));
});

test('joining in the middle of the stream waits for a keyframe and asks for one', () => {
  const a = new FrameAssembler();
  const r = a.push(splitFrame(5, false, 0, bytes(50))[0]);
  assert.equal(r.frame, null);
  assert.equal(r.wantKey, true);
  const k = a.push(splitFrame(6, true, 0, bytes(60))[0]);
  assert.equal(k.frame?.id, 6);
  assert.equal(a.push(splitFrame(7, false, 0, bytes(5))[0]).frame?.id, 7);
});

test('a lost piece loses the frame, and everything after it until a keyframe', () => {
  const a = new FrameAssembler();
  assert.ok(a.push(splitFrame(0, true, 0, bytes(100))[0]).frame);
  const pieces = splitFrame(1, false, 0, bytes(PAYLOAD * 2));
  a.push(pieces[0]); // the second piece never arrives
  const next = a.push(splitFrame(2, false, 0, bytes(100))[0]);
  assert.equal(next.frame, null);
  assert.equal(next.wantKey, true);
  assert.equal(a.lost, 1);
  assert.equal(a.push(splitFrame(3, false, 0, bytes(100))[0]).frame, null);
  assert.equal(a.push(splitFrame(4, true, 0, bytes(100))[0]).frame?.id, 4);
  assert.equal(a.push(splitFrame(5, false, 0, bytes(100))[0]).frame?.id, 5);
});

test('a missing piece inside a frame is noticed, and the rest of its pieces are ignored', () => {
  const a = new FrameAssembler();
  a.push(splitFrame(0, true, 0, bytes(10))[0]);
  const pieces = splitFrame(1, false, 0, bytes(PAYLOAD * 3));
  a.push(pieces[0]);
  const gap = a.push(pieces[2]);
  assert.equal(gap.wantKey, true);
  assert.equal(a.push(pieces[3 - 1]).frame, null);
  assert.equal(a.lost, 1);
});

test('frames that went missing whole are counted', () => {
  const a = new FrameAssembler();
  a.push(splitFrame(0, true, 0, bytes(10))[0]);
  const r = a.push(splitFrame(4, false, 0, bytes(10))[0]);
  assert.equal(r.frame, null);
  assert.equal(r.wantKey, true);
  assert.equal(a.lost, 3);
});

test('frame numbers wrap around', () => {
  const a = new FrameAssembler();
  assert.ok(a.push(splitFrame(0xfffffffe, true, 0, bytes(10))[0]).frame);
  assert.equal(a.push(splitFrame(0xffffffff, false, 0, bytes(10))[0]).frame?.id, 0xffffffff);
  assert.equal(a.push(splitFrame(0, false, 0, bytes(10))[0]).frame?.id, 0);
  assert.equal(a.lost, 0);
});

test('an old frame arriving late is ignored, and a decoder that fell behind can ask for a keyframe', () => {
  const a = new FrameAssembler();
  a.push(splitFrame(0, true, 0, bytes(10))[0]);
  a.push(splitFrame(1, false, 0, bytes(10))[0]);
  assert.equal(a.push(splitFrame(1, false, 0, bytes(10))[0]).frame, null);
  a.needKey = true;
  assert.equal(a.push(splitFrame(2, false, 0, bytes(10))[0]).frame, null);
  assert.equal(a.push(splitFrame(3, true, 0, bytes(10))[0]).frame?.id, 3);
});

test('garbage is ignored and a report round-trips', () => {
  const a = new FrameAssembler();
  assert.equal(a.push(new Uint8Array([1, 2, 3])).frame, null);
  assert.equal(a.push(new Uint8Array(20)).frame, null);
  assert.deepEqual(parseReport(report(3, 59)), { lost: 3, got: 59 });
  assert.deepEqual(parseReport(report(99999, 5)), { lost: 65535, got: 5 });
  assert.equal(parseReport(new Uint8Array([4])), null);
});
