import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SumsCollector, SUMS_CHUNK, encodeDigests, decodeDigests } from '../src/core/piece-sums.ts';
import { sha256, rootHash, FILE } from '../src/core/file-transfer.ts';

async function file(pieces: number) {
  const digests: Uint8Array[] = [];
  for (let k = 0; k < pieces; k++) digests.push(await sha256(Uint8Array.from([k & 255, k >> 8, 7])));
  const flat = new Uint8Array(pieces * 32);
  digests.forEach((d, i) => flat.set(d, i * 32));
  return { digests, flat, root: await rootHash(digests) };
}

// Feeds a collector the way a source would answer, chunk by chunk
async function pull(c: SumsCollector, flat: Uint8Array) {
  let last = 'more';
  for (let w = c.want(); w; w = c.want()) {
    last = await c.accept(w.a, flat.subarray(w.a * 32, (w.a + w.n) * 32));
    if (last !== 'more') break;
  }
  return last;
}

test('digests survive the trip as text', async () => {
  const f = await file(40);
  const back = decodeDigests(encodeDigests(f.flat, 3, 20), SUMS_CHUNK)!;
  assert.deepEqual(back, f.flat.subarray(3 * 32, 23 * 32));
  assert.equal(decodeDigests('not base64!!', SUMS_CHUNK), null);
  assert.equal(decodeDigests(btoa('x'.repeat(33)), SUMS_CHUNK), null, 'not a whole number of digests');
  assert.equal(decodeDigests('', SUMS_CHUNK), null);
  assert.equal(decodeDigests(btoa('x'.repeat(32 * 10)), 5), null, 'more than allowed');
});

test('a chunk of the largest size stays inside the signal limits', async () => {
  const flat = crypto.getRandomValues(new Uint8Array(SUMS_CHUNK * 32));
  const { encodeSignal } = await import('../src/core/share-signal.ts');
  const packets = await encodeSignal(FILE.hashes, JSON.stringify({ i: 'abc', a: 123456, d: encodeDigests(flat, 0, SUMS_CHUNK) }));
  assert.ok(packets.length <= 32, `${packets.length} packets`);
});

test('the list is collected in order from one source and accepted when it hashes to the file hash', async () => {
  const f = await file(1300); // three chunks
  const c = new SumsCollector(1300, f.root);
  assert.deepEqual(c.want(), { a: 0, n: SUMS_CHUNK });
  assert.equal(c.matches(0, f.digests[0]), null, 'nothing is judged before the list is whole and right');
  assert.equal(await pull(c, f.flat), 'ok');
  assert.equal(c.ok, true);
  assert.equal(c.want(), null);
  assert.equal(c.matches(1299, f.digests[1299]), true);
  assert.equal(c.matches(5, f.digests[6]), false);
});

test('a list that does not hash to the file hash is refused, and a new source starts from the beginning', async () => {
  const f = await file(600);
  const lie = f.flat.slice();
  lie[40 * 32 + 3] ^= 1;
  const c = new SumsCollector(600, f.root);
  assert.equal(await pull(c, lie), 'bad');
  assert.equal(c.ok, false);
  assert.deepEqual(c.want(), { a: 0, n: SUMS_CHUNK }, 'the next source is asked from the start');
  assert.equal(await pull(c, f.flat), 'ok');
});

test('answers out of order, of the wrong size or past the end are ignored', async () => {
  const f = await file(600);
  const c = new SumsCollector(600, f.root);
  assert.equal(await c.accept(100, f.flat.subarray(100 * 32, 200 * 32)), 'ignored', 'not the next chunk');
  assert.equal(await c.accept(0, new Uint8Array(33)), 'ignored');
  assert.equal(await c.accept(0, new Uint8Array(0)), 'ignored');
  assert.equal(await c.accept(0, new Uint8Array((SUMS_CHUNK + 1) * 32)), 'ignored', 'larger than a chunk');
  assert.equal(await c.accept(0, f.flat.subarray(0, SUMS_CHUNK * 32)), 'more');
  assert.equal(await c.accept(SUMS_CHUNK, new Uint8Array(200 * 32)), 'ignored', 'runs past the last piece');
  c.restart();
  assert.equal(c.got, 0);
});

test('a source is found by the piece it sent: damaged pieces are the only ones that fail', async () => {
  const f = await file(64);
  const c = new SumsCollector(64, f.root);
  assert.equal(await pull(c, f.flat), 'ok');
  const sentBy = new Map<number, string>();
  const bad: number[] = [];
  for (let k = 0; k < 64; k++) {
    const who = k % 2 ? 'liar' : 'honest';
    sentBy.set(k, who);
    const got = who === 'liar' && k % 6 === 1 ? await sha256(Uint8Array.of(9, 9, 9)) : f.digests[k];
    if (c.matches(k, got) === false) bad.push(k);
  }
  assert.deepEqual(bad, [1, 7, 13, 19, 25, 31, 37, 43, 49, 55, 61]);
  assert.ok(bad.every(k => sentBy.get(k) === 'liar'));
});

test('the new messages have their own numbers, apart from the old ones', () => {
  const nums = Object.values(FILE);
  assert.equal(new Set(nums).size, nums.length);
  assert.equal(FILE.hashReq, 8);
  assert.equal(FILE.hashes, 9);
});
