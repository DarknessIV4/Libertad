import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Journal, encodeHeader, encodeRecord, replay, pickChecks, verifyPieces, acceptHashList, crc32,
  HEADER_BYTES, RECORD_BYTES, type JournalMeta, type PartIO, type LogIO
} from '../src/core/resume-journal.ts';
import { sha256, rootHash } from '../src/core/file-transfer.ts';

const PIECE = 4096;
// Small deterministic generator so a failing run can be repeated
function rng(seed: number) { let s = seed >>> 0; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32; }

function makeFile(count: number, seed = 1): { data: Uint8Array; meta: JournalMeta; digests: Uint8Array[] } {
  const r = rng(seed);
  const size = count * PIECE - 123; // a short last piece
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = Math.floor(r() * 256);
  const meta: JournalMeta = { id: 'abc123', root: '0'.repeat(64), size, pieceBytes: PIECE, count };
  return { data, meta, digests: [] };
}
const piece = (f: { data: Uint8Array; meta: JournalMeta }, k: number) => f.data.subarray(k * PIECE, Math.min(f.meta.size, (k + 1) * PIECE));

// A disk where writes are only safe after sync(). A crash keeps the synced bytes plus a random part of what was not.
class Disk {
  synced: Uint8Array;
  dirty: { at: number; bytes: Uint8Array }[] = [];
  constructor(size = 0) { this.synced = new Uint8Array(size); }
  view(): Uint8Array {
    let size = this.synced.length;
    for (const w of this.dirty) size = Math.max(size, w.at + w.bytes.length);
    const out = new Uint8Array(size);
    out.set(this.synced);
    for (const w of this.dirty) out.set(w.bytes, w.at);
    return out;
  }
  write(at: number, bytes: Uint8Array) { this.dirty.push({ at, bytes: bytes.slice() }); }
  sync() { this.synced = this.view(); this.dirty = []; }
  crash(random: () => number) {
    // Any subset of the unsynced writes may have reached the disk, and the last one of them may be cut short
    const kept: typeof this.dirty = [];
    for (const w of this.dirty) {
      const x = random();
      if (x < 0.4) continue;
      kept.push(x < 0.6 ? { at: w.at, bytes: w.bytes.subarray(0, Math.floor(random() * w.bytes.length)) } : w);
    }
    this.dirty = kept;
    this.sync();
  }
}
const partIO = (d: Disk): PartIO => ({ sync: async () => d.sync(), read: async (o, n) => d.view().slice(o, o + n) });
const logIO = (d: Disk): LogIO => ({
  read: async () => d.view(),
  append: async b => d.write(d.view().length, b),
  truncate: async n => { const v = d.view().slice(0, n); d.synced = v; d.dirty = []; },
  sync: async () => d.sync()
});

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('records and the header round-trip, and a journal of another file is not accepted', () => {
  const f = makeFile(10);
  const d = new Uint8Array(32).fill(7);
  const bytes = new Uint8Array(HEADER_BYTES + 2 * RECORD_BYTES);
  bytes.set(encodeHeader(f.meta));
  bytes.set(encodeRecord(3, d), HEADER_BYTES);
  bytes.set(encodeRecord(9, d), HEADER_BYTES + RECORD_BYTES);
  const r = replay(bytes, f.meta)!;
  assert.deepEqual([...r.have], [0, 0, 0, 1, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(r.order, [3, 9]);
  assert.deepEqual([...r.digests.subarray(96, 128)], [...d]);
  assert.equal(replay(bytes, { ...f.meta, id: 'other' }), null);
  assert.equal(replay(bytes, { ...f.meta, size: f.meta.size + 1 }), null);
  assert.equal(replay(bytes, { ...f.meta, root: 'f'.repeat(64) }), null);
});

test('a torn last record is dropped, a damaged one in the middle is skipped, the rest stays', () => {
  const f = makeFile(10);
  const d = (n: number) => new Uint8Array(32).fill(n);
  const bytes = new Uint8Array(HEADER_BYTES + 3 * RECORD_BYTES + 17);
  bytes.set(encodeHeader(f.meta));
  [1, 2, 3].forEach((k, i) => bytes.set(encodeRecord(k, d(k)), HEADER_BYTES + i * RECORD_BYTES));
  bytes.set(encodeRecord(4, d(4)).subarray(0, 17), HEADER_BYTES + 3 * RECORD_BYTES);
  bytes[HEADER_BYTES + RECORD_BYTES + 10] ^= 0xff; // damage record 2
  const r = replay(bytes, f.meta)!;
  assert.deepEqual([...r.have].map((v, k) => v ? k : -1).filter(k => k >= 0), [1, 3]);
  assert.equal(r.skipped, 1);
  assert.equal(r.goodLength, HEADER_BYTES + 3 * RECORD_BYTES);
});

test('a record that names a piece that does not exist is ignored', () => {
  const f = makeFile(4);
  const bytes = new Uint8Array(HEADER_BYTES + RECORD_BYTES);
  bytes.set(encodeHeader(f.meta));
  bytes.set(encodeRecord(99, new Uint8Array(32)), HEADER_BYTES);
  const r = replay(bytes, f.meta)!;
  assert.equal(r.skipped, 1);
  assert.equal(r.have.reduce((a, b) => a + b, 0), 0);
});

test('open on an empty or foreign journal starts fresh; reopening keeps what was flushed', async () => {
  const f = makeFile(8);
  const part = new Disk(f.meta.size), log = new Disk();
  const first = await Journal.open(f.meta, logIO(log), partIO(part));
  assert.ok(first.fresh);
  for (const k of [0, 1, 2]) { part.write(k * PIECE, piece(f, k)); first.journal.record(k, await sha256(piece(f, k))); }
  await first.journal.flush();
  const again = await Journal.open(f.meta, logIO(log), partIO(part));
  assert.ok(!again.fresh);
  assert.deepEqual(again.state.order, [0, 1, 2]);
  const other = await Journal.open({ ...f.meta, id: 'zzz' }, logIO(log), partIO(part));
  assert.ok(other.fresh, 'a different file does not inherit the records');
});

test('reopening cuts a torn tail so that later records line up', async () => {
  const f = makeFile(8);
  const part = new Disk(f.meta.size), log = new Disk();
  const j = (await Journal.open(f.meta, logIO(log), partIO(part))).journal;
  part.write(0, piece(f, 0)); j.record(0, await sha256(piece(f, 0))); await j.flush();
  log.synced = new Uint8Array([...log.synced, 1, 2, 3, 4, 5]); // garbage left by a crash
  const o = await Journal.open(f.meta, logIO(log), partIO(part));
  assert.equal(log.view().length, HEADER_BYTES + RECORD_BYTES);
  part.write(PIECE, piece(f, 1)); o.journal.record(1, await sha256(piece(f, 1))); await o.journal.flush();
  assert.deepEqual((await Journal.open(f.meta, logIO(log), partIO(part))).state.order, [0, 1]);
});

test('CRASH MODEL: after any crash, every piece the journal names is on disk and correct', async () => {
  const count = 40;
  for (let seed = 1; seed <= 150; seed++) {
    const r = rng(seed * 7919);
    const f = makeFile(count, seed);
    const part = new Disk(f.meta.size), log = new Disk();
    let state = await Journal.open(f.meta, logIO(log), partIO(part));
    const shuffled = (list: number[]) => list.slice().sort(() => r() - 0.5);
    let todo = shuffled(Array.from({ length: count }, (_, i) => i));
    let crashes = 0, steps = 0;
    while (todo.length && ++steps < 5000) {
      const k = todo.shift()!;
      part.write(k * PIECE, piece(f, k));
      state.journal.record(k, await sha256(piece(f, k)));
      if (r() < 0.3) await state.journal.flush();
      if (r() < 0.12) {
        // Power cut: the journal object is gone with the process, both files keep a random part of their unsynced writes
        part.crash(r); log.crash(r);
        crashes++;
        state = await Journal.open(f.meta, logIO(log), partIO(part));
        const named = Array.from({ length: count }, (_, i) => i).filter(i => state.state.have[i]);
        assert.deepEqual(await verifyPieces(named, f.meta, state.state, partIO(part)), [], `seed ${seed}: the journal named pieces that are not correct on disk`);
        // What the journal does not have is fetched again, exactly as a resumed download does
        todo = shuffled(Array.from({ length: count }, (_, i) => i).filter(i => !state.state.have[i]));
      }
    }
    await state.journal.flush();
    const end = await Journal.open(f.meta, logIO(log), partIO(part));
    assert.equal(end.state.have.reduce((a, b) => a + b, 0), count, `seed ${seed}: everything recorded at the end (${crashes} crashes)`);
    assert.deepEqual(await verifyPieces(Array.from({ length: count }, (_, i) => i), f.meta, end.state, partIO(part)), [], `seed ${seed}: the finished file is intact`);
  }
});

test('CRASH MODEL control: recording BEFORE syncing the data would break the guarantee', async () => {
  // The same model with the rule broken on purpose, to show the test above could fail
  let broken = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed * 104729);
    const f = makeFile(20, seed);
    const part = new Disk(f.meta.size), log = new Disk();
    await Journal.open(f.meta, logIO(log), partIO(part));
    for (let k = 0; k < 20; k++) {
      part.write(k * PIECE, piece(f, k));
      log.write(log.view().length, encodeRecord(k, await sha256(piece(f, k))));
      log.sync(); // journal made durable, data not
    }
    part.crash(r);
    const s = replay(log.view(), f.meta)!;
    const bad = await verifyPieces(Array.from({ length: 20 }, (_, i) => i).filter(i => s.have[i]), f.meta, s, partIO(part));
    if (bad.length) broken++;
  }
  assert.ok(broken > 30, `the broken order lost data in ${broken} of 60 runs`);
});

test('pickChecks takes the newest records and a sample; verifyPieces finds a piece that was damaged', async () => {
  const f = makeFile(50);
  const part = new Disk(f.meta.size), log = new Disk();
  part.write(0, f.data); part.sync();
  const j = (await Journal.open(f.meta, logIO(log), partIO(part))).journal;
  for (let k = 0; k < 50; k++) j.record(k, await sha256(piece(f, k)));
  await j.flush();
  const s = (await Journal.open(f.meta, logIO(log), partIO(part))).state;
  const picks = pickChecks(s, 5, 3, rng(3));
  for (const k of [45, 46, 47, 48, 49]) assert.ok(picks.includes(k), `newest ${k}`);
  assert.deepEqual(await verifyPieces(picks, f.meta, s, partIO(part)), []);
  part.synced[7 * PIECE + 100] ^= 1; // one bit flips
  assert.deepEqual(await verifyPieces([6, 7, 8], f.meta, s, partIO(part)), [7]);
  part.synced = part.synced.slice(0, 30 * PIECE); // file cut short
  assert.deepEqual(await verifyPieces([29, 30, 49], f.meta, s, partIO(part)), [30, 49]);
});

test('a list of piece digests is accepted only if it hashes to the file root', async () => {
  const digests = [1, 2, 3].map(n => new Uint8Array(32).fill(n));
  const root = await rootHash(digests);
  const flat = new Uint8Array(96);
  digests.forEach((d, i) => flat.set(d, i * 32));
  assert.ok(await acceptHashList(flat, root));
  flat[40] ^= 1;
  assert.ok(!(await acceptHashList(flat, root)));
  assert.ok(!(await acceptHashList(new Uint8Array(33), root)));
  assert.ok(!(await acceptHashList(new Uint8Array(0), root)));
});
