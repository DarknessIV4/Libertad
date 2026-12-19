// The length of a recording is written into its header, so a player shows it at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setWebmDuration } from '../src/lib/audio/webm-duration.ts';

const el = (id: number[], body: number[]) => [...id, 0x80 | body.length, ...body];
const header = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], [0x77, 0x65, 0x62, 0x6d]));
const info = (extra: number[] = []) => el([0x15, 0x49, 0xa9, 0x66], [...el([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]), ...extra]);
const cluster = el([0x1f, 0x43, 0xb6, 0x75], el([0xe7], [0]));
const file = (inner: number[]) => new Uint8Array([...header, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...inner]);

// The Duration (0x4489) of the result, read back
function durationOf(b: Uint8Array): number | null {
  for (let i = 0; i < b.length - 10; i++) if (b[i] === 0x44 && b[i + 1] === 0x89 && b[i + 2] === 0x88) return new DataView(b.buffer, b.byteOffset).getFloat64(i + 3);
  return null;
}

test('a recording without a length gets one, and the rest of the file is the same', () => {
  const src = file([...info(), ...cluster]);
  const out = setWebmDuration(src, 25_000)!;
  assert.ok(out);
  assert.equal(durationOf(out), 25_000);
  assert.equal(out.length, src.length + 11);
  // The clusters follow unchanged
  assert.deepEqual([...out.subarray(out.length - cluster.length)], cluster);
  // The Info's size grew by what was added
  assert.equal(setWebmDuration(out, 30_000) !== null, true);
  assert.equal(durationOf(setWebmDuration(out, 30_000)!), 30_000);
});

test('a file that is not laid out as expected is left alone', () => {
  assert.equal(setWebmDuration(new Uint8Array([1, 2, 3]), 1000), null);
  assert.equal(setWebmDuration(file([...cluster]), 1000), null);                 // no Info before the first cluster
  assert.equal(setWebmDuration(file([...el([0x11, 0x4d, 0x9b, 0x74], []), ...info(), ...cluster]), 1000), null);   // a SeekHead holds positions
  assert.equal(setWebmDuration(file([...info(), ...cluster]), 0), null);
});
