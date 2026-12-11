import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFileStore, classify, PART_SUFFIX, type FileStoreOptions } from '../electron/filestore-core.ts';

function setup(extra: Partial<FileStoreOptions> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'libertad-fs-'));
  const cache = path.join(root, 'cache');
  const dest = path.join(root, 'dest');
  mkdirSync(cache);
  mkdirSync(dest);
  const stateFile = path.join(root, 'state.json');
  const make = () => createFileStore({ cacheDir: () => cache, stateFile: () => stateFile, ...extra });
  // The store saves its state file in the background; a write still running when the folder is removed makes rmdir
  // fail with ENOTEMPTY, so removing is retried
  const done = () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  return { root, cache, dest, stateFile, make, store: make(), done };
}

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);

test('pieces written out of order end up in the chosen file, and nowhere else', async () => {
  const t = setup();
  const data = bytes(1000);
  const target = path.join(t.dest, 'movie.bin');
  assert.deepEqual(await t.store.begin('a1', target, data.length, 'h1'), { ok: true });
  // The part file sits beside the target while the download runs
  assert.ok(existsSync(target + PART_SUFFIX));
  assert.equal(statSync(target + PART_SUFFIX).size, 1000);
  for (const k of [3, 0, 2, 1]) await t.store.write('a1', k * 250, data.subarray(k * 250, (k + 1) * 250));
  assert.equal(await t.store.finish('a1'), target);
  assert.deepEqual(readFileSync(target), Buffer.from(data));
  assert.deepEqual(readdirSync(t.dest), ['movie.bin'], 'no part file left');
  assert.deepEqual(readdirSync(t.cache), [], 'nothing was cached: one copy only');
  assert.deepEqual(await t.store.where('a1', 'h1'), { kind: 'saved', path: target });
  t.done();
});

test('removing an unfinished download deletes the part file and stops further writes', async () => {
  const t = setup();
  const target = path.join(t.dest, 'x.bin');
  await t.store.begin('b1', target, 100, 'h');
  await t.store.write('b1', 0, bytes(10));
  await t.store.remove('b1');
  assert.deepEqual(readdirSync(t.dest), []);
  await assert.rejects(t.store.write('b1', 10, bytes(10)), /no destination/);
  assert.deepEqual(readdirSync(t.dest), [], 'a late write does not bring the file back');
  t.done();
});

test('a saved file is never deleted by remove', async () => {
  const t = setup();
  const target = path.join(t.dest, 'keep.bin');
  await t.store.begin('c1', target, 4, 'h');
  await t.store.write('c1', 0, bytes(4));
  await t.store.finish('c1');
  await t.store.remove('c1');
  assert.ok(existsSync(target));
  t.done();
});

test('writes past the announced size are refused', async () => {
  const t = setup();
  await t.store.begin('d1', path.join(t.dest, 'y.bin'), 100, 'h');
  await assert.rejects(t.store.write('d1', 95, bytes(10)), /bad write/);
  await assert.rejects(t.store.write('d1', -1, bytes(1)), /bad write/);
  await assert.rejects(t.store.write('d1', 1.5, bytes(1)), /bad write/);
  assert.equal(await t.store.write('d1', 90, bytes(10)), true);
  await t.store.remove('d1');
  t.done();
});

test('too little room on the chosen drive is refused before anything is written', async () => {
  const t = setup({ free: async () => 500 });
  const target = path.join(t.dest, 'big.bin');
  assert.deepEqual(await t.store.begin('e1', target, 1000, 'h'), { ok: false, reason: 'space', free: 500 });
  assert.deepEqual(readdirSync(t.dest), []);
  t.done();
});

test('a folder that cannot be written to is reported, not thrown', async () => {
  const t = setup();
  const r = await t.store.begin('f1', path.join(t.dest, 'missing', 'z.bin'), 10, 'h');
  assert.equal(r.ok, false);
  t.done();
});

test('a retry for the same file starts clean and drops the old part file', async () => {
  const t = setup();
  const first = path.join(t.dest, 'one.bin');
  const second = path.join(t.dest, 'two.bin');
  await t.store.begin('g1', first, 10, 'h');
  await t.store.begin('g1', second, 10, 'h');
  assert.deepEqual(readdirSync(t.dest).sort(), ['two.bin' + PART_SUFFIX]);
  await t.store.remove('g1');
  t.done();
});

test('a finished file that is the wrong size is not put in place', async () => {
  const t = setup();
  const target = path.join(t.dest, 'w.bin');
  await t.store.begin('h1', target, 10, 'h');
  // Cut the part file short behind the store's back
  writeFileSync(target + PART_SUFFIX, Buffer.alloc(5));
  await assert.rejects(t.store.finish('h1'), /wrong size/);
  assert.ok(!existsSync(target));
  await t.store.remove('h1');
  assert.deepEqual(readdirSync(t.dest), []);
  t.done();
});

test('after a restart the leftovers of unfinished downloads are swept, saved files are not', async () => {
  const t = setup();
  const keep = path.join(t.dest, 'done.bin');
  const lost = path.join(t.dest, 'lost.bin');
  await t.store.begin('i1', keep, 4, 'h');
  await t.store.write('i1', 0, bytes(4));
  await t.store.finish('i1');
  await t.store.begin('i2', lost, 100, 'h');
  // An older version's partial file in the cache
  writeFileSync(path.join(t.cache, 'abc.part'), 'x');
  await t.store.flush();

  const restarted = t.make();
  await restarted.sweep();
  assert.ok(existsSync(keep));
  assert.ok(!existsSync(lost + PART_SUFFIX));
  assert.deepEqual(readdirSync(t.cache), []);
  assert.deepEqual(await restarted.where('i1', 'h'), { kind: 'saved', path: keep }, 'the record of saved files survives');
  t.done();
});

test('sweep only deletes part files, whatever the state file says', async () => {
  const t = setup();
  const precious = path.join(t.dest, 'precious.txt');
  writeFileSync(precious, 'mine');
  writeFileSync(t.stateFile, JSON.stringify({ saved: {}, partial: [precious] }));
  await t.make().sweep();
  assert.ok(existsSync(precious));
  t.done();
});

test('a saved file that was moved or changed is forgotten', async () => {
  const t = setup();
  const target = path.join(t.dest, 'm.bin');
  await t.store.begin('j1', target, 4, 'h');
  await t.store.write('j1', 0, bytes(4));
  await t.store.finish('j1');
  assert.equal((await t.store.where('j1', 'other-hash')), null, 'a different announcement is not this file');
  rmSync(target);
  assert.equal(await t.store.where('j1', 'h'), null);
  assert.equal(await t.store.savedPath('j1'), null, 'dropped from the record');
  t.done();
});

test('a file an older version cached is moved out, not copied', async () => {
  const t = setup();
  writeFileSync(t.store.cachedPath('k1'), Buffer.from(bytes(64)));
  assert.deepEqual(await t.store.where('k1', 'h'), { kind: 'cache' });
  const target = path.join(t.dest, 'old.bin');
  writeFileSync(target, 'something older at the target');
  assert.deepEqual(await t.store.moveOut('k1', target, 'h'), { ok: true, path: target });
  assert.deepEqual(readFileSync(target), Buffer.from(bytes(64)));
  assert.deepEqual(readdirSync(t.cache), [], 'it left the cache');
  assert.deepEqual(await t.store.where('k1', 'h'), { kind: 'saved', path: target });
  t.done();
});

test('moving a file that is not in the cache fails cleanly', async () => {
  const t = setup();
  assert.deepEqual(await t.store.moveOut('nope', path.join(t.dest, 'n.bin'), 'h'), { ok: false, reason: 'error' });
  t.done();
});

test('error codes map to what the person is told', () => {
  assert.equal(classify({ code: 'ENOSPC' }), 'space');
  assert.equal(classify({ code: 'EDQUOT' }), 'space');
  assert.equal(classify({ code: 'EFBIG' }), 'toolarge');
  assert.equal(classify({ code: 'EACCES' }), 'error');
  assert.equal(classify(null), 'error');
});

// ─── Picking a download up again ─────────────────────────────────────────────

import { sha256, rootHash } from '../src/core/file-transfer.ts';
import { JOURNAL_SUFFIX } from '../electron/filestore-core.ts';
import { appendFileSync, openSync, writeSync, closeSync } from 'node:fs';

const PIECE = 100;
async function sample(pieces: number) {
  const data = bytes(pieces * PIECE - 30, 5); // the last piece is shorter
  const digests: Uint8Array[] = [];
  for (let k = 0; k < pieces; k++) digests.push(await sha256(data.subarray(k * PIECE, (k + 1) * PIECE)));
  return { data, digests, root: await rootHash(digests) };
}
const slice = (d: Uint8Array, k: number) => d.subarray(k * PIECE, (k + 1) * PIECE);
const flat = (digests: Uint8Array[], ks: number[]) => { const o = new Uint8Array(ks.length * 32); ks.forEach((k, i) => o.set(digests[k], i * 32)); return o; };

test('a stopped download is picked up after a restart: recorded pieces stay, the rest is fetched, the file comes out right', async () => {
  const t = setup();
  const f = await sample(10);
  const target = path.join(t.dest, 'big.bin');
  assert.deepEqual(await t.store.begin('r1', target, f.data.length, f.root, PIECE), { ok: true });
  assert.ok(existsSync(target + JOURNAL_SUFFIX));
  for (const k of [0, 1, 2, 3, 4]) await t.store.write('r1', k * PIECE, slice(f.data, k)); // 3 and 4 are written but never recorded
  await t.store.checkpoint('r1', [0, 1, 2], flat(f.digests, [0, 1, 2]));
  await t.store.flush();

  // The app closes (the handle is simply abandoned) and starts again
  const again = t.make();
  await again.sweep();
  assert.ok(existsSync(target + PART_SUFFIX), 'the part file is kept');
  const r = await again.resume('r1', f.data.length, f.root, PIECE);
  assert.ok(r);
  assert.deepEqual(r.resumed.have, [0, 1, 2], 'only what was recorded');
  assert.deepEqual(r.resumed.digests, flat(f.digests, [0, 1, 2]));
  for (let k = 3; k < 10; k++) await again.write('r1', k * PIECE, slice(f.data, k));
  assert.equal(await again.finish('r1'), target);
  assert.deepEqual(readFileSync(target), Buffer.from(f.data));
  assert.deepEqual(readdirSync(t.dest), ['big.bin'], 'neither part file nor journal is left');
  assert.equal(await again.resume('r1', f.data.length, f.root, PIECE), null, 'nothing to pick up any more');
  t.done();
});

test('a piece that no longer matches its record is not trusted', async () => {
  const t = setup();
  const f = await sample(6);
  const target = path.join(t.dest, 'c.bin');
  await t.store.begin('r2', target, f.data.length, f.root, PIECE);
  for (let k = 0; k < 4; k++) await t.store.write('r2', k * PIECE, slice(f.data, k));
  await t.store.checkpoint('r2', [0, 1, 2, 3], flat(f.digests, [0, 1, 2, 3]));
  // The disk changes the data behind the app's back
  const fd = openSync(target + PART_SUFFIX, 'r+');
  writeSync(fd, Buffer.from([1, 2, 3]), 0, 3, 2 * PIECE + 10);
  closeSync(fd);
  await t.store.flush();
  const r = await t.make().resume('r2', f.data.length, f.root, PIECE);
  assert.deepEqual(r!.resumed.have, [0, 1, 3]);
  t.done();
});

test('a torn last record in the journal only costs that piece', async () => {
  const t = setup();
  const f = await sample(5);
  const target = path.join(t.dest, 'd.bin');
  await t.store.begin('r3', target, f.data.length, f.root, PIECE);
  for (let k = 0; k < 3; k++) await t.store.write('r3', k * PIECE, slice(f.data, k));
  await t.store.checkpoint('r3', [0, 1, 2], flat(f.digests, [0, 1, 2]));
  appendFileSync(target + JOURNAL_SUFFIX, Buffer.from([0, 0, 0, 3, 9, 9, 9])); // power cut in the middle of a record
  await t.store.flush();
  const r = await t.make().resume('r3', f.data.length, f.root, PIECE);
  assert.deepEqual(r!.resumed.have, [0, 1, 2]);
  t.done();
});

test('a resumed file is read once more before it is put in place', async () => {
  const t = setup();
  const f = await sample(4);
  const target = path.join(t.dest, 'e.bin');
  await t.store.begin('r4', target, f.data.length, f.root, PIECE);
  for (let k = 0; k < 2; k++) await t.store.write('r4', k * PIECE, slice(f.data, k));
  await t.store.checkpoint('r4', [0, 1], flat(f.digests, [0, 1]));
  await t.store.flush();
  const again = t.make();
  assert.deepEqual((await again.resume('r4', f.data.length, f.root, PIECE))!.resumed.have, [0, 1]);
  // Changed after it was checked
  const fd = openSync(target + PART_SUFFIX, 'r+');
  writeSync(fd, Buffer.from([7]), 0, 1, 5);
  closeSync(fd);
  for (let k = 2; k < 4; k++) await again.write('r4', k * PIECE, slice(f.data, k));
  await assert.rejects(again.finish('r4'), /corrupt/);
  assert.ok(!existsSync(target), 'not put in place');
  await again.remove('r4');
  assert.deepEqual(readdirSync(t.dest), []);
  t.done();
});

test('suspend keeps the part file and the journal; remove deletes both', async () => {
  const t = setup();
  const f = await sample(4);
  const target = path.join(t.dest, 'g.bin');
  await t.store.begin('r5', target, f.data.length, f.root, PIECE);
  await t.store.write('r5', 0, slice(f.data, 0));
  await t.store.checkpoint('r5', [0], flat(f.digests, [0]));
  assert.equal(await t.store.suspend('r5'), true);
  await assert.rejects(t.store.write('r5', PIECE, slice(f.data, 1)), /no destination/);
  assert.ok(existsSync(target + PART_SUFFIX) && existsSync(target + JOURNAL_SUFFIX));
  assert.deepEqual((await t.store.resume('r5', f.data.length, f.root, PIECE))!.resumed.have, [0]);
  await t.store.remove('r5');
  assert.deepEqual(readdirSync(t.dest), []);
  t.done();
});

test('a different file, a different piece size or a part file that was cut is not resumed', async () => {
  const t = setup();
  const f = await sample(4);
  const target = path.join(t.dest, 'h.bin');
  await t.store.begin('r6', target, f.data.length, f.root, PIECE);
  await t.store.suspend('r6');
  await t.store.flush();
  assert.equal(await t.make().resume('r6', f.data.length, 'f'.repeat(64), PIECE), null);
  assert.equal(await t.make().resume('r6', f.data.length, f.root, PIECE + 1), null);
  writeFileSync(target + PART_SUFFIX, Buffer.alloc(5));
  assert.equal(await t.make().resume('r6', f.data.length, f.root, PIECE), null);
  assert.deepEqual(readdirSync(t.dest), [], 'what could not be used is cleaned up');
  t.done();
});

test('a stopped download nobody picked up for two weeks is swept', async () => {
  const t = setup();
  const f = await sample(3);
  const target = path.join(t.dest, 'old.bin');
  await t.store.begin('r7', target, f.data.length, f.root, PIECE);
  await t.store.suspend('r7');
  await t.store.flush();
  const st = JSON.parse(readFileSync(t.stateFile, 'utf8'));
  st.resumable.r7.at = Date.now() - 15 * 24 * 3600 * 1000;
  writeFileSync(t.stateFile, JSON.stringify(st));
  await t.make().sweep();
  assert.deepEqual(readdirSync(t.dest), []);
  t.done();
});

test('verify reads the resumed pieces again and names the ones that are wrong; a piece fetched again is judged by its new record', async () => {
  const t = setup();
  const f = await sample(5);
  const target = path.join(t.dest, 'v.bin');
  await t.store.begin('v1', target, f.data.length, f.root, PIECE);
  for (let k = 0; k < 4; k++) await t.store.write('v1', k * PIECE, slice(f.data, k));
  await t.store.checkpoint('v1', [0, 1, 2, 3], flat(f.digests, [0, 1, 2, 3]));
  await t.store.flush();
  const again = t.make();
  assert.deepEqual((await again.resume('v1', f.data.length, f.root, PIECE))!.resumed.have, [0, 1, 2, 3]);
  assert.deepEqual(await again.verify('v1'), [], 'nothing changed');
  // Two pieces go wrong after they were checked
  const fd = openSync(target + PART_SUFFIX, 'r+');
  writeSync(fd, Buffer.from([9]), 0, 1, 1 * PIECE + 4);
  writeSync(fd, Buffer.from([9]), 0, 1, 3 * PIECE + 4);
  closeSync(fd);
  assert.deepEqual(await again.verify('v1'), [1, 3]);
  assert.deepEqual(await again.verify('v1'), [], 'they are the caller\'s to fetch again, not reported twice');
  // Piece 1 comes again, right; piece 2 comes again with different content and its own new record
  await again.write('v1', 1 * PIECE, slice(f.data, 1));
  await again.checkpoint('v1', [1], flat(f.digests, [1]));
  const other = Uint8Array.from({ length: PIECE }, (_, i) => i ^ 0x55);
  await again.write('v1', 2 * PIECE, other);
  await again.checkpoint('v1', [2], await sha256(other));
  assert.deepEqual(await again.verify('v1'), []);
  assert.deepEqual(await t.store.verify('nothing').catch(() => 'rejected'), 'rejected', 'unknown download');
  await again.remove('v1');
  t.done();
});
