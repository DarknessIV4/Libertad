import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, rng, equalBytes, isPieceMsg, type Setup } from './swarm-sim.ts';
import { SwarmNode, type Link, type Frame } from '../src/core/swarm.ts';
import { newStreamKey, randomStreamId } from '../src/core/swarm-auth.ts';
import { NO_DEP, PIECE_PAYLOAD } from '../src/core/swarm-frames.ts';

const bytes = (n: number, seed: number) => { const r = rng(seed); return Uint8Array.from({ length: n }, () => Math.floor(r() * 256)); };
const frameOfPiece = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(10);

// A link whose buffer the test sets by hand; everything sent on it is kept in order
function handLink(id: number) {
  const link = { id, sent: [] as Uint8Array[], level: 0, send(b: Uint8Array) { this.sent.push(b); }, buffered() { return this.level; } };
  return link as typeof link & Link;
}

async function sharerOnly(clock: { t: number }) {
  const key = await newStreamKey();
  return new SwarmNode({ now: () => clock.t, streamId: randomStreamId(), key, rho: 1, rand: rng(5) });
}

test('a keyframe that does not fit into a full link waits for it instead of being lost', async () => {
  const clock = { t: 0 };
  const node = await sharerOnly(clock);
  const link = handLink(1);
  node.addLink(link, 3);
  link.level = 450_000; // full: over the 400 kB mark
  const data = bytes(10 * PIECE_PAYLOAD, 1);
  await node.publish({ id: 0, key: true, layer: 0, ts: 0, dep: NO_DEP, data });
  assert.equal(link.sent.filter(isPieceMsg).length, 0, 'nothing is pushed onto a full link');
  assert.ok(node.stats.held >= 10, `held ${node.stats.held}`);
  // the buffer empties: the link's own callback (or the next tick) sends the rest
  link.level = 0;
  node.sendHeld(1);
  assert.equal(link.sent.filter(isPieceMsg).length, 10, 'all pieces went out');
  assert.equal(node.stats.heldDropped, 0);
});

test('while a link is full the base layer and keyframes are sent before the upper layers', async () => {
  const clock = { t: 0 };
  const node = await sharerOnly(clock);
  const link = handLink(1);
  node.addLink(link, 3);
  link.level = 500_000;
  await node.publish({ id: 0, key: true, layer: 0, ts: 0, dep: NO_DEP, data: bytes(2000, 2) });
  await node.publish({ id: 1, key: false, layer: 2, ts: 33, dep: 0, data: bytes(2000, 3) });
  await node.publish({ id: 2, key: false, layer: 0, ts: 66, dep: 0, data: bytes(2000, 4) });
  link.level = 0;
  node.sendHeld(1);
  const order = link.sent.filter(isPieceMsg).map(frameOfPiece);
  assert.deepEqual(order, [0, 2, 1], 'key, then base layer, then the upper layer');
});

test('pieces that waited longer than their frame is worth are let go', async () => {
  const clock = { t: 0 };
  const node = await sharerOnly(clock);
  const link = handLink(1);
  node.addLink(link, 3);
  link.level = 500_000;
  await node.publish({ id: 0, key: false, layer: 2, ts: 0, dep: NO_DEP, data: bytes(2000, 6) });
  clock.t = 5000;
  link.level = 0;
  node.sendHeld(1);
  assert.equal(link.sent.filter(isPieceMsg).length, 0);
  assert.equal(node.stats.heldDropped, 1);
});

test('what is held back is capped, so a stuck link cannot grow without bound', async () => {
  const clock = { t: 0 };
  const node = await sharerOnly(clock);
  const link = handLink(1);
  node.addLink(link, 3);
  link.level = 900_000;
  for (let i = 0; i < 24; i++) await node.publish({ id: i, key: i === 0, layer: 0, ts: i, dep: i === 0 ? NO_DEP : i - 1, data: bytes(8 * PIECE_PAYLOAD, 10 + i) });
  assert.ok(node.stats.heldDropped > 0, 'the 2 MB cap was reached');
});

test('a keyframe gets a second copy when there is a second link; a delta frame does not', async () => {
  const clock = { t: 0 };
  const node = await sharerOnly(clock);
  const a = handLink(1), b = handLink(2);
  node.addLink(a, 3); node.addLink(b, 3);
  await node.publish({ id: 0, key: true, layer: 0, ts: 0, dep: NO_DEP, data: bytes(3 * PIECE_PAYLOAD, 20) });
  const keyCopies = a.sent.filter(isPieceMsg).length + b.sent.filter(isPieceMsg).length;
  assert.equal(keyCopies, 6, 'both links got every piece of the keyframe');
  a.sent.length = 0; b.sent.length = 0;
  await node.publish({ id: 1, key: false, layer: 2, ts: 33, dep: 0, data: bytes(3 * PIECE_PAYLOAD, 21) });
  assert.equal(a.sent.filter(isPieceMsg).length + b.sent.filter(isPieceMsg).length, 3, 'rho 1: one copy of each piece');
});

// End to end on the simulated network: a big keyframe on a link slower than the frame is big
async function bigKeyRun() {
  const s: Setup = await setup(9, 100000);
  s.addViewer(1);
  const e = { latency: 20, loss: 0, capBps: 20e6 };
  let max = 0;
  const l = s.net.link(0, 1, e);
  const wrapped = { ...l, buffered: () => { const v = l.buffered(); if (v > max) max = v; return v; } };
  s.sharer.addLink(wrapped, 3);
  s.net.nodes.get(1)!.addLink(s.net.link(1, 0, e), 3);
  // 600 kB keyframe, then small deltas
  const key: Frame = { id: 0, key: true, layer: 0, ts: 0, dep: NO_DEP, data: bytes(600_000, 31) };
  await s.sharer.publish(key);
  let id = 1;
  await s.net.advance(3000, 20, async t => {
    if (t % 35 === 0) { const f: Frame = { id, key: false, layer: 0, ts: id * 33, dep: id - 1, data: bytes(2500, 100 + id) }; id++; await s.sharer.publish(f); }
  });
  return { s, max, key };
}

test('end to end: a 600 kB keyframe over 20 Mbit/s arrives whole, nothing is sent twice, and the buffer stays near the mark', async () => {
  const { s, max, key } = await bigKeyRun();
  const got = s.got.get(1)!;
  assert.ok(got.length > 20, `viewer got ${got.length} frames`);
  assert.ok(got[0].key && equalBytes(got[0].data, key.data), 'the keyframe is intact');
  // The viewer may ask for pieces that are only slow; the sharer must not send those again
  const stream = [...s.sharer['frames'].values()].reduce((n, f) => n + f.pieces.reduce((m, p) => m + (p?.length ?? 0), 0), 0);
  // (parity is about 12% on top, and the viewer's own first key request has the keyframe served once more from the cache)
  assert.ok(s.net.bytesSent.get(0)! < stream * 1.75, `sharer sent ${s.net.bytesSent.get(0)} for ${stream} bytes of stream`);
  assert.ok(max <= 400_000 + 6 * PIECE_PAYLOAD, `the link's buffer reached ${max}`);
  assert.equal(s.sharer.stats.heldDropped, 0);
  assert.ok(s.sharer.stats.held > 0);
});
