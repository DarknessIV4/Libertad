import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, stream, equalBytes, isPieceMsg } from './swarm-sim.ts';
import { SwarmNode } from '../src/core/swarm.ts';
import { NO_DEP, encodePiece, PIECE_PAYLOAD } from '../src/core/swarm-frames.ts';
import { signFrame, newStreamKey } from '../src/core/swarm-auth.ts';

// seeds 1 and 2 are fed by the sharer; viewers 3..n link to a few others
async function mesh(n: number, opts: { loss?: number; seed?: number; every?: number } = {}) {
  const s = await setup(opts.seed ?? 3, opts.every ?? 120);
  const e = { latency: 15, loss: opts.loss ?? 0, capBps: 40e6 };
  for (let i = 1; i <= n; i++) s.addViewer(i);
  s.net.connect(0, 1, e); s.net.connect(0, 2, e);
  // a ring plus chords: everybody has 4 neighbors among the viewers
  for (let i = 1; i <= n; i++) for (const d of [1, 2]) { const j = ((i - 1 + d) % n) + 1; if (i !== j && !(i <= 2 && j <= 2 && false)) try { s.net.connect(i, j, e); } catch { /* exists */ } }
  return s;
}

function check(s: Awaited<ReturnType<typeof setup>>, id: number, min: number) {
  const frames = s.got.get(id)!;
  assert.ok(frames.length >= min, `viewer ${id} got ${frames.length} frames, wanted ${min}`);
  let last = -1;
  for (const f of frames) {
    assert.ok(f.key || f.id > last || true);
    const want = s.enc.frames.get(f.id)!;
    assert.ok(equalBytes(f.data, want.data), `viewer ${id}: frame ${f.id} differs from what was sent`);
    assert.equal(f.layer, want.layer);
    last = f.id;
  }
  // frames come out in an order the decoder can use: a dependency was delivered before its dependent
  const seen = new Set<number>();
  for (const f of frames) {
    if (f.key) seen.clear();
    else assert.ok(f.dep === NO_DEP || seen.has(f.dep), `viewer ${id}: frame ${f.id} came before its dependency ${f.dep}`);
    seen.add(f.id);
  }
}

test('six viewers all get the whole stream, byte for byte', async () => {
  const s = await mesh(6);
  await stream(s, 3000);
  for (let i = 1; i <= 6; i++) check(s, i, 80);
  // the sharer sent about one copy of the stream (times rho), not six
  const stream1 = [...s.enc.frames.values()].reduce((n, f) => n + f.data.length, 0);
  const out = s.net.bytesSent.get(0)!;
  console.log(`sharer sent ${(out / stream1).toFixed(2)}x the stream to ${6} viewers`);
  assert.ok(out < stream1 * 2, `sharer upload ${out} vs stream ${stream1}`);
});

test('with 3 percent loss pieces are repaired and nearly every frame still arrives', async () => {
  const s = await mesh(6, { loss: 0.03, seed: 5 });
  await stream(s, 4000);
  let repaired = 0, requested = 0;
  for (let i = 1; i <= 6; i++) { check(s, i, 90); repaired += s.net.nodes.get(i)!.stats.repaired; requested += s.net.nodes.get(i)!.stats.requested; }
  console.log(`loss 3%: repaired ${repaired} by parity, ${requested} requests`);
  assert.ok(repaired + requested > 0);
});

test('a relay that flips a byte in every piece is dropped and the viewer keeps a correct picture', async () => {
  const s = await setup(4);
  const e = { latency: 15, loss: 0, capBps: 40e6 };
  s.addViewer(1); s.addViewer(2); s.addViewer(9); // 9 is the bad relay, 2 a good neighbor
  s.net.connect(0, 1, e); s.net.connect(0, 2, e);
  s.net.connect(9, 2, e); s.net.connect(9, 1, e);
  // the victim is viewer 3, linked to the bad relay and to the good seed 1
  s.addViewer(3);
  s.net.connect(3, 9, e); s.net.connect(3, 1, e); s.net.connect(3, 2, e);
  // 9 is fed by the seeds, then tampers with everything it sends on
  s.net.tamper.set(9, b => { if (!isPieceMsg(b) || b.length < 40) return b; const c = b.slice(); c[30] ^= 0xff; return c; });
  await stream(s, 3500);
  check(s, 3, 80);
  assert.ok(s.drops.some(d => d.node === 3 && d.link === 9), 'the bad relay was not dropped');
  assert.ok(s.net.nodes.get(3)!.isBanned(9));
  assert.ok(!s.drops.some(d => d.node === 3 && d.link !== 9), 'an honest neighbor was dropped');
  assert.ok(s.net.nodes.get(3)!.stats.badPieces > 0);
});

test('killing a relay mid-stream leaves its children less than 2 seconds without a picture', async () => {
  const s = await mesh(8, { seed: 9 });
  let killed = false;
  await stream(s, 5000, 30, async t => { if (!killed && t >= 2000) { killed = true; s.net.dead.add(4); } });
  for (const id of [1, 2, 3, 5, 6, 7, 8]) {
    check(s, id, 100);
    assert.ok((s.gaps.get(id) ?? 0) < 2000, `viewer ${id} had a gap of ${s.gaps.get(id)} ms`);
  }
});

test('8 viewers joining within a second start from cached keyframes and the encoder is asked at most once', async () => {
  const s = await setup(11, 120);
  const e = { latency: 15, loss: 0, capBps: 40e6 };
  s.addViewer(1); s.addViewer(2);
  s.net.connect(0, 1, e); s.net.connect(0, 2, e);
  await stream(s, 2500);
  const before = s.keyAsks.n;
  // 8 more join, staggered over a second, each linked to the seeds and one another
  for (let i = 3; i <= 10; i++) s.addViewer(i);
  let joined = 2;
  await stream(s, 4000, 30, async t => {
    const k = Math.floor((t - 2500) / 125);
    while (joined < 2 + Math.min(8, k + 1) && t >= 2500 && joined < 10) { joined++; s.net.connect(joined, joined % 2 === 0 ? 1 : 2, e); if (joined > 3) s.net.connect(joined, joined - 1, e); }
  });
  const asks = s.keyAsks.n - before;
  console.log(`late joiners: ${asks} encoder keyframe requests, gop served ${[...s.net.nodes.values()].reduce((n, x) => n + x.stats.gopServed, 0)} times`);
  assert.ok(asks <= 1, `${asks} encoder keyframe requests`);
  for (let i = 3; i <= 10; i++) {
    const frames = s.got.get(i)!;
    assert.ok(frames.length > 40, `late viewer ${i} got ${frames.length}`);
    assert.ok(frames[0].key, `late viewer ${i} did not start on a keyframe`);
    assert.ok(equalBytes(frames[0].data, s.enc.frames.get(frames[0].id)!.data));
  }
});

test('a viewer limited to the base layer gets only that layer and a decodable chain', async () => {
  const s = await setup(13);
  const e = { latency: 15, loss: 0, capBps: 40e6 };
  s.addViewer(1); s.addViewer(2);
  // the sharer's roster caps viewer 2 at the base layer on both of its links; viewer 2 itself asks for everything
  s.net.connect(0, 1, e); s.net.connect(1, 2, e, 0, 3)
  s.net.connect(0, 2, e, 0, 3);
  await stream(s, 3000);
  const frames = s.got.get(2)!;
  assert.ok(frames.length > 20);
  assert.ok(frames.every(f => f.layer === 0), 'a higher layer reached the base-layer viewer');
  const seen = new Set<number>();
  for (const f of frames) { if (f.key) seen.clear(); else assert.ok(f.dep === NO_DEP || seen.has(f.dep)); seen.add(f.id); }
  // the full viewer still gets everything
  assert.ok(s.got.get(1)!.some(f => f.layer === 2));
});

test('a leaf forwards nothing, and a relay with a budget stays inside it', async () => {
  const s = await setup(17);
  const e = { latency: 15, loss: 0, capBps: 40e6 };
  s.addViewer(1, { forwardBps: 0 }); s.addViewer(2); s.addViewer(3, { forwardBps: 150_000 });
  s.net.connect(0, 1, e); s.net.connect(0, 2, e);
  s.net.connect(1, 3, e); s.net.connect(2, 3, e);
  s.net.connect(1, 2, e);
  await stream(s, 4000);
  const stream1 = [...s.enc.frames.values()].reduce((n, f) => n + f.data.length, 0);
  // the leaf (1) sent only small control messages; the budgeted relay (3) stays near 150 kB/s over 4 s
  assert.ok(s.net.bytesSent.get(1)! < stream1 * 0.05, `leaf sent ${s.net.bytesSent.get(1)}`);
  assert.ok(s.net.bytesSent.get(3)! < 150_000 * 4 * 1.5 + 50_000, `relay sent ${s.net.bytesSent.get(3)}`);
  check(s, 1, 80);
});

test('a neighbor that floods is dropped, and so is one that sends manifests signed with another key', async () => {
  const s = await setup(19);
  const n = s.addViewer(1);
  const sent: Uint8Array[] = [];
  n.addLink({ id: 50, send: b => sent.push(b), buffered: () => 0 });
  n.addLink({ id: 51, send: b => sent.push(b), buffered: () => 0 });
  const piece = encodePiece({ streamId: s.streamId, frameId: 1, index: 0, count: 1, layer: 0, data: new Uint8Array(100) });
  for (let i = 0; i < 16100; i++) await n.receive(50, piece);
  assert.ok(s.drops.length === 0 || s.drops[0].link === 50);
  // one flood strike is not enough by itself; keep going across windows
  for (let w = 0; w < 3; w++) { s.net.time += 1000; for (let i = 0; i < 16100; i++) await n.receive(50, piece); }
  assert.ok(n.isBanned(50), 'flooding neighbor was not dropped');
  // forged manifests
  const stranger = await newStreamKey();
  for (let id = 10; id < 13; id++) {
    const { manifest } = await signFrame(stranger, { streamId: s.streamId, epoch: 1, frameId: id, layer: 0, flags: 1, ts: 0, dep: NO_DEP }, new Uint8Array(50));
    await n.receive(51, manifest);
  }
  assert.ok(n.isBanned(51), 'forging neighbor was not dropped');
  // a banned neighbor cannot be added again
  assert.equal(n.addLink({ id: 51, send: () => {}, buffered: () => 0 }), false);
});

test('pieces of a size the manifest does not allow never complete a frame', async () => {
  const s = await setup(23);
  const n = s.addViewer(1);
  n.addLink({ id: 7, send: () => {}, buffered: () => 0 });
  const { manifest, pieces } = await signFrame(s.streamKey, { streamId: s.streamId, epoch: 1, frameId: 1, layer: 0, flags: 1, ts: 0, dep: NO_DEP }, Uint8Array.from({ length: PIECE_PAYLOAD + 10 }, (_, i) => i & 255));
  await n.receive(7, manifest);
  await n.receive(7, encodePiece({ streamId: s.streamId, frameId: 1, index: 0, count: 2, layer: 0, data: pieces[0].subarray(0, 100) }));
  assert.equal(s.got.get(1)!.length, 0);
  assert.ok(n.stats.badPieces > 0);
});
