import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, stream, equalBytes } from './swarm-sim.ts';
import { newStreamKey, randomStreamId, signFrame, pieceMatches, StreamVerifier } from '../src/core/swarm-auth.ts';
import * as F from '../src/core/swarm-frames.ts';

// Item 4: pieces of one packet instead of fourteen. A manifest names its piece size; version 1 manifests still mean 16000.

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);

test('a sized manifest round trips, and a version 1 manifest still means 16000-byte pieces', async () => {
  const key = await newStreamKey();
  const sid = randomStreamId();
  const frame = bytes(5000);
  const base = { streamId: sid, epoch: 1, frameId: 9, layer: 0, flags: 1, ts: 5, dep: F.NO_DEP };
  const small = await signFrame(key, { ...base, pieceSize: F.SMALL_PIECE }, frame);
  assert.equal(small.pieces.length, 5);
  const ps = F.parseManifest(small.manifest)!;
  assert.equal(ps.manifest.pieceSize, F.SMALL_PIECE);
  assert.equal(small.manifest[1], F.VERSION_SIZED);
  assert.equal(F.messageType(small.manifest), F.T_MANIFEST);
  const v = new StreamVerifier(sid, key.alg, key.publicKey);
  const verdict = await v.verify(small.manifest);
  assert.ok('manifest' in verdict && verdict.manifest.pieceSize === F.SMALL_PIECE);
  for (let i = 0; i < 5; i++) assert.ok(await pieceMatches(ps.manifest, i, small.pieces[i]));
  // a piece cut for another size does not match
  assert.equal(await pieceMatches(ps.manifest, 0, frame.subarray(0, 1200)), false);
  // without a size it is the version 1 manifest of before
  const old = await signFrame(key, base, frame);
  assert.equal(old.manifest[1], F.VERSION);
  assert.equal(F.parseManifest(old.manifest)!.manifest.pieceSize, F.PIECE_PAYLOAD);
  assert.equal(old.pieces.length, 1);
  // the version byte is signed: version 1 bytes carrying a version 2 signature do not verify
  const forged = small.manifest.slice(); forged[1] = F.VERSION;
  assert.equal(F.parseManifest(forged), null);
});

test('manifests that name a bad piece size or a wrong count are refused', async () => {
  const key = await newStreamKey();
  const base = { streamId: randomStreamId(), epoch: 1, frameId: 1, layer: 0, flags: 1, ts: 0, dep: F.NO_DEP };
  const { manifest } = await signFrame(key, { ...base, pieceSize: 1100 }, bytes(4000));
  const at = (n: number) => { const m = manifest.slice(); new DataView(m.buffer).setUint16(34, n); return m; };
  assert.ok(F.parseManifest(at(1100)));
  assert.equal(F.parseManifest(at(100)), null);     // below the smallest size
  assert.equal(F.parseManifest(at(16001)), null);   // above the largest
  assert.equal(F.parseManifest(at(2000)), null);    // 4000 bytes in 2000s are 2 pieces, not 4
  await assert.rejects(() => signFrame(key, { ...base, pieceSize: 10 }, bytes(10)));
  // a frame of the largest size has a piece count that parses
  const big = await signFrame(key, { ...base, pieceSize: F.MIN_PIECE }, new Uint8Array(F.MAX_FRAME_BYTES));
  assert.equal(big.pieces.length, F.MAX_PIECES);
  assert.ok(F.parseManifest(big.manifest));
  assert.ok(F.MAX_PIECES < 32768, 'piece numbers must stay below the parity numbers');
});

test('non-final pieces below the smallest size are malformed, and pieces keep parsing at any size', () => {
  const sid = new Uint8Array(8);
  const p = (len: number, index: number, count: number) => F.parsePiece(F.encodePiece({ streamId: sid, frameId: 1, index, count, layer: 0, data: bytes(len) }));
  assert.ok(p(1100, 0, 3));
  assert.ok(p(10, 2, 3));
  assert.equal(p(100, 0, 3), null);
});

test('an old client ignores a sized manifest without a strike (it reads its type as unknown)', async () => {
  const key = await newStreamKey();
  const { manifest } = await signFrame(key, { streamId: randomStreamId(), epoch: 1, frameId: 1, layer: 0, flags: 1, ts: 0, dep: F.NO_DEP, pieceSize: 1100 }, bytes(3000));
  // what a client that only knows version 1 does first
  const oldMessageType = (b: Uint8Array) => (b.length >= 2 && b[1] === F.VERSION ? b[0] : null);
  assert.equal(oldMessageType(manifest), null);
});

async function run(pieceSize: number | undefined, loss: number, seed: number, mtu = 1160) {
  const s = await setup(seed, 60, pieceSize ? { pieceSize } : {});
  s.enc.keySize = 400_000;
  const e = { latency: 15, loss, capBps: 60e6, mtu };
  const n = 6;
  for (let i = 1; i <= n; i++) s.addViewer(i);
  s.net.connect(0, 1, e); s.net.connect(0, 2, e);
  for (let i = 1; i <= n; i++) for (const d of [1, 2]) { const j = ((i - 1 + d) % n) + 1; if (i !== j) try { s.net.connect(i, j, e); } catch { /* exists */ } }
  await stream(s, 6000);
  let frames = 0, requested = 0, repaired = 0;
  for (let i = 1; i <= n; i++) {
    for (const f of s.got.get(i)!) assert.ok(equalBytes(f.data, s.enc.frames.get(f.id)!.data), `viewer ${i} frame ${f.id}`);
    frames += s.got.get(i)!.length; requested += s.net.nodes.get(i)!.stats.requested; repaired += s.net.nodes.get(i)!.stats.repaired;
  }
  return { frames, requested, repaired, sent: s.net.bytesSent.get(0)!, s };
}

test('small pieces: the stream arrives byte for byte, with the loss of a link that loses packets', async () => {
  const small = await run(F.SMALL_PIECE, 0.01, 11);
  const big = await run(undefined, 0.01, 11);
  console.log(`1% packet loss: small pieces ${small.frames} frames (${small.requested} requests, ${small.repaired} by parity); 16000-byte pieces ${big.frames} frames (${big.requested} requests, ${big.repaired} by parity)`);
  // 6 viewers over 6 s at 30 fps: 180 frames each at most
  assert.ok(small.frames >= 6 * 150, `only ${small.frames} frames arrived`);
  assert.ok(small.frames >= big.frames, 'small pieces must not do worse than big ones');
});

test('small pieces cost a few percent in overhead, not more', async () => {
  const small = await run(F.SMALL_PIECE, 0, 12);
  const big = await run(undefined, 0, 12);
  const ratio = small.sent / big.sent;
  console.log(`sharer upload: small ${small.sent}, big ${big.sent}, ratio ${ratio.toFixed(3)}`);
  assert.ok(ratio < 1.12 && ratio > 1, `overhead ${ratio}`);
  assert.ok(small.frames >= 6 * 150);
});

test('a lost keyframe manifest is asked for by the viewer that got its pieces', async () => {
  const s = await setup(21, 600, { pieceSize: F.SMALL_PIECE });
  s.enc.keySize = 300_000;
  const v = s.addViewer(1);
  s.net.connect(0, 1, { latency: 10, loss: 0, capBps: 80e6 });
  // the first two copies of every long manifest are lost; only the answer to a request gets through
  const seen = new Map<number, number>();
  let lost = 0;
  const orig = v.receive.bind(v);
  v.receive = async (from: number, b: Uint8Array) => {
    if (b[0] === F.T_MANIFEST && b.length > 1100) {
      const id = new DataView(b.buffer, b.byteOffset).getUint32(14);
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      if (n <= 2) { lost++; return; }
    }
    return orig(from, b);
  };
  await stream(s, 1500);
  assert.ok(lost >= 2);
  assert.ok(s.got.get(1)!.length > 0, 'no frame came out although the viewer could ask for the manifest');
  assert.ok(s.net.nodes.get(1)!.stats.requested > 0);
});
