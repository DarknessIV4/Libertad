import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { FrameReader, MAX_FRAME } from '../src/core/p2p-wire.ts';

// The reader that was in use before the chunk list: the new one has to give the same frames, cut anywhere
class OldReader {
  private buf: Uint8Array = new Uint8Array(0);
  push(chunk: Uint8Array): { type: number; payload: Uint8Array }[] | null {
    if (this.buf.length) { const j = new Uint8Array(this.buf.length + chunk.length); j.set(this.buf); j.set(chunk, this.buf.length); this.buf = j; } else this.buf = chunk;
    const out: { type: number; payload: Uint8Array }[] = [];
    let at = 0;
    while (this.buf.length - at >= 4) {
      const len = new DataView(this.buf.buffer, this.buf.byteOffset + at, 4).getUint32(0);
      if (len < 1 || len > MAX_FRAME) return null;
      if (this.buf.length - at - 4 < len) break;
      out.push({ type: this.buf[at + 4], payload: this.buf.slice(at + 5, at + 4 + len) });
      at += 4 + len;
    }
    this.buf = this.buf.slice(at);
    return out;
  }
}

const frame = (type: number, payload: Uint8Array) => { const o = new Uint8Array(5 + payload.length); new DataView(o.buffer).setUint32(0, 1 + payload.length); o[4] = type; o.set(payload, 5); return o; };

test('frames come out the same however the stream is cut', () => {
  for (let round = 0; round < 200; round++) {
    const frames = Array.from({ length: 1 + (round % 9) }, (_, i) => frame(i % 250, randomBytes(Math.floor(Math.random() * (round % 3 ? 300 : 60000)))));
    const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let o = 0; for (const f of frames) { all.set(f, o); o += f.length; }
    const a = new FrameReader(), b = new OldReader();
    const ga: { type: number; payload: Uint8Array }[] = [], gb: typeof ga = [];
    for (let at = 0; at < all.length;) {
      const n = 1 + Math.floor(Math.random() * (round % 2 ? 7 : 20000));
      const chunk = all.subarray(at, at + n); at += n;
      ga.push(...a.push(chunk)!); gb.push(...b.push(chunk)!);
    }
    assert.equal(ga.length, frames.length);
    assert.deepEqual(ga.map(f => [f.type, Buffer.from(f.payload).toString('hex')]), gb.map(f => [f.type, Buffer.from(f.payload).toString('hex')]));
  }
});

test('a payload is a copy of its own, not a view of the stream', () => {
  const r = new FrameReader();
  const chunk = frame(3, new Uint8Array([1, 2, 3]));
  const [f] = r.push(chunk)!;
  chunk.fill(0);
  assert.deepEqual([...f.payload], [1, 2, 3]);
  assert.equal(f.payload.byteOffset, 0);
});

test('a bad length cuts the peer off, also when the four bytes come one by one', () => {
  const r = new FrameReader();
  assert.deepEqual(r.push(new Uint8Array([1, 0])), []);
  assert.deepEqual(r.push(new Uint8Array([0])), []);
  assert.equal(r.push(new Uint8Array([0, 0])), null);
  assert.equal(new FrameReader().push(new Uint8Array([0, 0, 0, 0])), null);
  assert.equal(new FrameReader().push(new Uint8Array([0xff, 0, 0, 0, 1])), null);
});

test('a full 64 KB group chunk (file frame and picture frame) is not cut off', async () => {
  const { FILE_CHUNK, IMG_CHUNK } = await import('../src/core/group-wire.ts');
  assert.equal(FILE_CHUNK, 64 * 1024);
  assert.equal(IMG_CHUNK, 64 * 1024);
  for (const [header, n] of [[49, FILE_CHUNK], [41, IMG_CHUNK]]) {
    const body = randomBytes(header - 1 + n);
    const f = frame(14, body);
    const r = new FrameReader();
    const got = [...r.push(f.subarray(0, 7))!, ...r.push(f.subarray(7))!];
    assert.equal(got.length, 1);
    assert.deepEqual(Buffer.from(got[0].payload), body);
  }
});
