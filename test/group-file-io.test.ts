import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, openSync, closeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PlacedWriter, PrefixHasher, sha256File, fileDataFrame, openForPlaced } from '../electron/group-file-io.ts';
import { FrameReader } from '../src/core/p2p-wire.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'gfio-'));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

test('PlacedWriter puts chunks where they belong, in any order, and joins neighbours', async () => {
  const data = randomBytes(1_000_003);
  const f = path.join(dir, 'a.bin');
  const w = new PlacedWriter(openForPlaced(f));
  // Chunks of 48 KB, shuffled in three stretches (like three people sending their parts)
  const chunks: [number, number][] = [];
  for (let at = 0; at < data.length; at += 48 * 1024) chunks.push([at, Math.min(48 * 1024, data.length - at)]);
  const thirds = [chunks.slice(0, 7), chunks.slice(7, 14), chunks.slice(14)];
  for (let i = 0; i < 8; i++) for (const t of thirds) if (t[i]) w.add(data.subarray(t[i][0], t[i][0] + t[i][1]), t[i][0]);
  await w.idle();
  assert.equal(w.queued, 0);
  assert.equal(sha(readFileSync(f)), sha(data));
});

test('PlacedWriter reports a failed write and stops', async () => {
  const f = path.join(dir, 'b.bin');
  const fd = openSync(f, 'a');
  closeSync(fd);
  const w = new PlacedWriter(fd);
  w.add(new Uint8Array(10), 0);
  await assert.rejects(w.idle());
  assert.ok(w.error);
  w.add(new Uint8Array(10), 10);
  assert.equal(w.queued, 0);
});

test('PlacedWriter asks its caller to pause when far behind, and to go on after', async () => {
  const f = path.join(dir, 'c.bin');
  const events: boolean[] = [];
  const w = new PlacedWriter(openForPlaced(f), 100_000, 20_000, on => events.push(on));
  for (let i = 0; i < 20; i++) w.add(new Uint8Array(10_000).fill(i), i * 10_000);
  await w.idle();
  assert.deepEqual(events, [true, false]);
  assert.equal(readFileSync(f).length, 200_000);
});

test('PrefixHasher: in order, with no re-read, gives the hash of the file', async () => {
  const data = randomBytes(300_001);
  const f = path.join(dir, 'd.bin');
  writeFileSync(f, data);
  const h = new PrefixHasher();
  for (let at = 0; at < data.length; at += 48 * 1024) assert.ok(h.feed(at, data.subarray(at, at + 48 * 1024)));
  assert.equal(h.pos, data.length);
  assert.equal(await h.finish(f, data.length), sha(data));
});

test('PrefixHasher: bytes out of order are read back from disk, and nothing is counted twice', async () => {
  const data = randomBytes(5_000_000);
  const f = path.join(dir, 'e.bin');
  writeFileSync(f, data);
  const h = new PrefixHasher();
  assert.ok(h.feed(0, data.subarray(0, 100_000)));
  assert.equal(h.feed(2_000_000, data.subarray(2_000_000, 2_048_000)), false);
  assert.equal(h.feed(50_000, data.subarray(50_000, 60_000)), false);
  assert.ok(h.feed(100_000, data.subarray(100_000, 150_000)));
  assert.equal(await h.finish(f, data.length), sha(data));
});

test('PrefixHasher: a download that goes on from a part on disk', async () => {
  const data = randomBytes(7_000_000);
  const f = path.join(dir, 'g.bin');
  writeFileSync(f, data);
  const h = new PrefixHasher();
  h.catchUp(f, 3_000_000);
  // New bytes arrive while the old part is still being read
  for (let at = 3_000_000; at < data.length; at += 48 * 1024) h.feed(at, data.subarray(at, Math.min(data.length, at + 48 * 1024)));
  assert.equal(await h.finish(f, data.length), sha(data));
});

test('PrefixHasher: a short file is an error, not a wrong hash', async () => {
  const f = path.join(dir, 'h.bin');
  writeFileSync(f, randomBytes(1000));
  await assert.rejects(new PrefixHasher().finish(f, 5000));
});

test('sha256File matches node:crypto', async () => {
  const data = randomBytes(4_194_305);
  const f = path.join(dir, 'i.bin');
  writeFileSync(f, data);
  assert.equal(await sha256File(f), sha(data));
});

test('a file-data frame is what rawFrame made of the same body', () => {
  const hash = randomBytes(32), block = randomBytes(1000);
  const old = (type: number, body: Uint8Array) => { const out = new Uint8Array(5 + body.length); new DataView(out.buffer).setUint32(0, 1 + body.length); out[4] = type; out.set(body, 5); return out; };
  const n = 700, at = 100, offset = 123456789012, total = 9876543210987;
  const body = new Uint8Array(48 + n);
  body.set(hash, 0);
  new DataView(body.buffer).setFloat64(32, offset);
  new DataView(body.buffer).setFloat64(40, total);
  body.set(block.subarray(at, at + n), 48);
  assert.deepEqual(new Uint8Array(fileDataFrame(14, hash, offset, total, block, at, n)), old(14, body));
  const got = new FrameReader().push(fileDataFrame(14, hash, offset, total, block, at, n))!;
  assert.equal(got.length, 1);
  assert.equal(got[0].type, 14);
});

test('regularFileSize: a file by its absolute path, nothing else', async () => {
  const { regularFileSize } = await import('../electron/group-file-io.ts');
  const f = path.join(dir, 'reg.bin');
  writeFileSync(f, Buffer.alloc(1234));
  assert.equal(await regularFileSize(f), 1234);
  assert.equal(await regularFileSize(dir), null);
  assert.equal(await regularFileSize('relative.bin'), null);
  assert.equal(await regularFileSize(path.join(dir, 'nope')), null);
  assert.equal(await regularFileSize(42), null);
});

test('cleanup', () => { rmSync(dir, { recursive: true, force: true }); });

test('frames from a slab are the same bytes, and a slab reader gives the same payloads', async () => {
  const { Slab } = await import('../electron/group-file-io.ts');
  const hash = randomBytes(32), block = randomBytes(300_000), slab = new Slab(1 << 20);
  const r = new FrameReader({ slab: true }), plain = new FrameReader();
  const frames: Uint8Array[] = [];
  for (let at = 0; at < block.length; at += 65536) {
    const n = Math.min(65536, block.length - at);
    const f = fileDataFrame(14, hash, at, block.length, block, at, n, slab);
    assert.deepEqual(new Uint8Array(f), new Uint8Array(fileDataFrame(14, hash, at, block.length, block, at, n)));
    frames.push(f);
  }
  const got: Uint8Array[] = [];
  for (const f of frames) for (const x of r.push(f.subarray(0, 100))!.concat(r.push(f.subarray(100))!)) got.push(x.payload);
  assert.equal(got.length, frames.length);
  // earlier payloads are still right after later ones were cut from the same slab, and after the source buffers were changed
  frames.forEach(f => f.fill(0));
  got.forEach((p, i) => assert.deepEqual(Buffer.from(p.subarray(48)), block.subarray(i * 65536, i * 65536 + p.length - 48)));
  void plain;
});
