import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newStreamKey, randomStreamId, signFrame, StreamVerifier, pieceMatches, PieceBuffer, Strikes } from '../src/core/swarm-auth.ts';
import { parseManifest, PIECE_PAYLOAD, FLAG_KEY, encodePiece, parsePiece } from '../src/core/swarm-frames.ts';

const frame = (n: number, seed = 3) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);

async function setup() {
  const key = await newStreamKey();
  const streamId = randomStreamId();
  return { key, streamId, verifier: new StreamVerifier(streamId, key.alg, key.publicKey) };
}
const base = (streamId: Uint8Array, frameId: number, epoch = 1) => ({ streamId, epoch, frameId, layer: 0, flags: FLAG_KEY, ts: 1000 + frameId, dep: frameId > 1 ? frameId - 1 : 0xffffffff });

test('a signed frame verifies and its pieces match the manifest', async () => {
  const { key, streamId, verifier } = await setup();
  const data = frame(PIECE_PAYLOAD * 2 + 77);
  const { manifest, pieces } = await signFrame(key, base(streamId, 1), data);
  const r = await verifier.verify(manifest);
  assert.ok('manifest' in r);
  if (!('manifest' in r)) return;
  assert.equal(pieces.length, 3);
  for (let i = 0; i < pieces.length; i++) assert.equal(await pieceMatches(r.manifest, i, pieces[i]), true);
});

test('a relay that flips one byte in a piece is caught before forwarding', async () => {
  const { key, streamId, verifier } = await setup();
  const { manifest, pieces } = await signFrame(key, base(streamId, 1), frame(PIECE_PAYLOAD + 10));
  const r = await verifier.verify(manifest);
  assert.ok('manifest' in r);
  if (!('manifest' in r)) return;
  const bad = pieces[1].slice(); bad[3] ^= 1;
  assert.equal(await pieceMatches(r.manifest, 1, bad), false);
  assert.equal(await pieceMatches(r.manifest, 0, pieces[0]), true);
  // a piece of the wrong size is refused as well
  assert.equal(await pieceMatches(r.manifest, 1, pieces[1].subarray(0, 5)), false);
});

test('a manifest altered in flight fails its signature', async () => {
  const { key, streamId, verifier } = await setup();
  const { manifest } = await signFrame(key, base(streamId, 1), frame(100));
  const bad = manifest.slice(); bad[19] ^= 1; // the flags
  assert.deepEqual(await verifier.verify(bad), { reject: 'signature' });
});

test('a manifest of another stream, or signed with another key, is rejected', async () => {
  const { key, streamId, verifier } = await setup();
  const other = randomStreamId();
  assert.deepEqual(await verifier.verify((await signFrame(key, base(other, 1), frame(10))).manifest), { reject: 'stream' });
  const stranger = await newStreamKey();
  assert.deepEqual(await verifier.verify((await signFrame(stranger, base(streamId, 1), frame(10))).manifest), { reject: 'signature' });
});

test('a replayed frame is rejected, and so is one far behind the newest', async () => {
  const { key, streamId, verifier } = await setup();
  const m1 = (await signFrame(key, base(streamId, 1), frame(10))).manifest;
  assert.ok('manifest' in await verifier.verify(m1));
  assert.deepEqual(await verifier.verify(m1), { reject: 'replay' });
  assert.ok('manifest' in await verifier.verify((await signFrame(key, base(streamId, 1000), frame(10))).manifest));
  assert.deepEqual(await verifier.verify((await signFrame(key, base(streamId, 2), frame(10))).manifest), { reject: 'old' });
});

test('manifests that arrive out of order within the window are accepted', async () => {
  const { key, streamId, verifier } = await setup();
  for (const id of [5, 3, 4]) assert.ok('manifest' in await verifier.verify((await signFrame(key, base(streamId, id), frame(10))).manifest));
});

test('an older epoch is a replay, a newer epoch restarts the order', async () => {
  const { key, streamId, verifier } = await setup();
  assert.ok('manifest' in await verifier.verify((await signFrame(key, base(streamId, 50, 2), frame(10))).manifest));
  assert.deepEqual(await verifier.verify((await signFrame(key, base(streamId, 51, 1), frame(10))).manifest), { reject: 'replay' });
  assert.ok('manifest' in await verifier.verify((await signFrame(key, base(streamId, 1, 3), frame(10))).manifest));
});

test('ECDSA P-256 works as the fallback algorithm', async () => {
  const key = await newStreamKey('ECDSA');
  assert.equal(key.alg, 'ECDSA');
  const streamId = randomStreamId();
  const v = new StreamVerifier(streamId, key.alg, key.publicKey);
  const { manifest, pieces } = await signFrame(key, base(streamId, 1), frame(500));
  const r = await v.verify(manifest);
  assert.ok('manifest' in r);
  if ('manifest' in r) assert.equal(await pieceMatches(r.manifest, 0, pieces[0]), true);
});

test('the overhead of a manifest is small', async () => {
  const { key, streamId } = await setup();
  const { manifest } = await signFrame(key, base(streamId, 1), frame(100_000));
  // 7 pieces: fixed 34 + 7*16 + 64 signature
  assert.equal(manifest.length, 34 + 7 * 16 + 64);
  assert.equal(parseManifest(manifest)?.manifest.hashes.length, 7);
});

test('pieces that come before their manifest wait, and expire', () => {
  const b = new PieceBuffer(1000, 200);
  b.add(7, 0, new Uint8Array(100), 4, 0);
  b.add(7, 1, new Uint8Array(100), 5, 50);
  assert.equal(b.take(7, 100).length, 2);
  b.add(8, 0, new Uint8Array(100), 4, 0);
  assert.equal(b.take(8, 500).length, 0, 'older than 200 ms');
  // the byte cap holds
  for (let i = 0; i < 50; i++) b.add(9, i, new Uint8Array(100), 4, 1000);
  assert.ok(b.size <= 1000);
});

test('three strikes within 10 seconds end the link, and the neighbor stays banned', () => {
  const s = new Strikes();
  assert.equal(s.add(9, 0), false);
  assert.equal(s.add(9, 4000), false);
  assert.equal(s.add(9, 9000), true);
  assert.equal(s.isBanned(9), true);
  const t = new Strikes();
  t.add(1, 0); t.add(1, 6000);
  assert.equal(t.add(1, 12000), false, 'the first one is too old to count');
  assert.equal(t.isBanned(1), false);
});

test('a piece survives its own encoding', async () => {
  const sid = randomStreamId();
  const p = { streamId: sid, frameId: 9, index: 0, count: 1, layer: 1, data: frame(40) };
  assert.deepEqual(parsePiece(encodePiece(p)), p);
});
