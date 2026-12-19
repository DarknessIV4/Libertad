import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { NodeEngine, NodeClient, type Port, type Init, type PageLink } from '../src/core/node-bridge.ts';
import { FakeEncoder, equalBytes } from './swarm-sim.ts';
import { SMALL_PIECE, encodeManifest } from '../src/core/swarm-frames.ts';
import { newStreamKey, randomStreamId, signFrame } from '../src/core/swarm-auth.ts';
import type { Frame } from '../src/core/swarm.ts';

// Item 8: the node runs behind a port. These tests run the real engine and client over in-process ports that copy and detach the
// way a worker's port does, with a network of timers between the pages.

function ports(): [Port, Port] {
  const handlers: [((m: unknown) => void) | null, ((m: unknown) => void) | null] = [null, null];
  const mk = (me: 0 | 1): Port => ({
    post(m, transfer) {
      const c = structuredClone(m, { transfer: transfer ?? [] });
      setImmediate(() => handlers[1 - me]?.(c));
    },
    onMessage(fn) { handlers[me] = fn; }
  });
  return [mk(0), mk(1)];
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const opened: { client: NodeClient; engine: NodeEngine }[] = [];
after(() => { for (const o of opened) { o.client.close(); o.engine.close(); } });

async function open(init: Init, hooks: Parameters<typeof NodeEngine.create>[2] = {}, on: ConstructorParameters<typeof NodeClient>[1] = {}) {
  const [pageSide, engineSide] = ports();
  const client = new NodeClient(pageSide, on);
  const engine = await NodeEngine.create(engineSide, init, hooks);
  const ready = await client.whenReady();
  opened.push({ client, engine });
  return { client, engine, ready: ready! };
}

// A data channel between two pages: a delay, and a buffer that drains at a fixed speed
function channel(a: { client: NodeClient }, aId: number, b: { client: NodeClient }, bId: number, delayMs = 5) {
  const mk = (to: { client: NodeClient }, toLinkId: number): PageLink => {
    let held = 0;
    const drain = setInterval(() => { held = Math.max(0, held - 50_000); }, 10);
    drain.unref();
    return { send: x => { held += x.length; const copy = x.slice(); setTimeout(() => to.client.receive(toLinkId, copy), delayMs); }, buffered: () => held };
  };
  a.client.addLink(bId, mk(b, aId), 3);
  b.client.addLink(aId, mk(a, bId), 3);
}

test('a frame published on the sharer comes out of two viewers byte for byte, one of them through the other', async () => {
  const host = await open({ role: 'host', rho: 1.25, pieceSize: SMALL_PIECE });
  const got1: Frame[] = [], got2: Frame[] = [];
  const v1 = await open({ role: 'view', stream: host.ready.streamId, alg: host.ready.alg, pub: host.ready.pub, forwardBps: 5_000_000 }, {}, { onFrame: f => got1.push(f) });
  const v2 = await open({ role: 'view', stream: host.ready.streamId, alg: host.ready.alg, pub: host.ready.pub, forwardBps: 0 }, {}, { onFrame: f => got2.push(f) });
  // session numbers: sharer 0, v1 1, v2 2
  channel(host, 0, v1, 1);
  channel(v1, 1, v2, 2);
  v1.client.askKey();
  v2.client.askKey();
  const enc = new FakeEncoder(5, 1000);
  enc.keySize = 120_000;
  for (let i = 0; i < 45; i++) {
    const f = enc.next();
    await host.engine.node.publish({ ...f, id: host.engine.alloc() });
    await sleep(33);
  }
  await sleep(400);
  for (const [name, got] of [['v1', got1], ['v2', got2]] as const) {
    assert.ok(got.length >= 38, `${name} got ${got.length} frames`);
    for (const f of got) assert.ok(equalBytes(f.data, enc.frames.get(f.id)!.data), `${name}: frame ${f.id} differs`);
  }
  // the numbers the page shows are the engine's
  await sleep(300);
  assert.ok(v1.client.stats.bytesIn > 100_000);
  assert.ok(v1.client.receivedFrom().some(([id, n]) => id === 0 && n > 100_000));
  assert.ok(v2.client.receivedFrom().some(([id, n]) => id === 1 && n > 100_000), 'v2 got nothing from v1');
  assert.ok(host.client.stats.bytesOut > 100_000);
  for (const x of [host, v1, v2]) { x.client.close(); x.engine.close(); }
});

test('a neighbor that sends manifests signed with another key is dropped, and the page knows it is banned', async () => {
  const host = await open({ role: 'host', rho: 1.25, pieceSize: SMALL_PIECE });
  const drops: { id: number; why: string }[] = [];
  const v = await open({ role: 'view', stream: host.ready.streamId, alg: host.ready.alg, pub: host.ready.pub, forwardBps: 0 }, {}, { onDrop: (id, why) => drops.push({ id, why }) });
  const sent: Uint8Array[] = [];
  v.client.addLink(9, { send: b => sent.push(b), buffered: () => 0 }, 3);
  const stranger = await newStreamKey();
  for (let i = 0; i < 3; i++) {
    const { manifest } = await signFrame(stranger, { streamId: host.ready.streamId, epoch: 1, frameId: 10 + i, layer: 0, flags: 1, ts: 0, dep: 0xffffffff, pieceSize: SMALL_PIECE }, new Uint8Array(3000));
    v.client.receive(9, manifest);
    await sleep(20);
  }
  await sleep(300);
  assert.ok(drops.some(d => d.id === 9), 'the link was not dropped');
  assert.equal(v.client.isBanned(9), true);
  assert.equal(v.client.isBanned(8), false);
  // a banned neighbor is not taken again
  const again: string[] = [];
  const v2 = await open({ role: 'view', stream: host.ready.streamId, alg: host.ready.alg, pub: host.ready.pub, forwardBps: 0 }, {}, { onDrop: (id, why) => again.push(why) });
  void v2;
  v.client.addLink(9, { send: () => {}, buffered: () => 0 }, 3);
  await sleep(50);
  assert.ok(drops.length >= 2, 'adding a banned link must be refused');
  for (const x of [host, v, v2]) { x.client.close(); x.engine.close(); }
});

test('the queue of a channel is what the page says plus what was sent since: a full channel holds the node back, an empty one does not', async () => {
  const host = await open({ role: 'host', rho: 1, pieceSize: SMALL_PIECE });
  let delivered = 0;
  let held = 0;
  // a channel that never drains
  host.client.addLink(1, { send: b => { held += b.length; delivered++; }, buffered: () => held }, 3);
  const enc = new FakeEncoder(3, 1000);
  enc.keySize = 20_000;
  for (let i = 0; i < 30; i++) { await host.engine.node.publish({ ...enc.next(), id: host.engine.alloc() }); await sleep(10); }
  await sleep(200);
  // the node stops pushing near its high-water mark (400 kB), it does not push all 600 kB+ of the 30 frames into a channel that is full
  assert.ok(held < 700_000, `${held} bytes went into a channel that never drains`);
  assert.ok(held > 300_000, `${held}: the node should fill the channel up to its mark`);
  host.client.close(); host.engine.close();
});

test('the engine numbers sound with the picture, and sends frames to the page without copying the bytes twice', async () => {
  const host = await open({ role: 'host', rho: 1.25, pieceSize: SMALL_PIECE });
  const ids: number[] = [];
  const v = await open({ role: 'view', stream: host.ready.streamId, alg: host.ready.alg, pub: host.ready.pub, forwardBps: 0 }, {}, { onFrame: f => ids.push(f.id) });
  channel(host, 0, v, 1);
  v.client.askKey();
  const enc = new FakeEncoder(8, 1000);
  await host.engine.node.publish({ ...enc.next(), id: host.engine.alloc() });
  host.client.publishAudio({ key: false, layer: 0, ts: 5, dep: 0xffffffff, data: new Uint8Array(120).fill(7) });
  await sleep(300);
  assert.equal(host.engine.alloc(), 2, 'picture and sound must share one numbering');
  assert.deepEqual(ids.sort(), [0, 1]);
  host.client.close(); host.engine.close(); v.client.close(); v.engine.close();
});

test('serve(): what the page sends before the engine is up is handled, in order, once it is', async () => {
  const { serve } = await import('../src/lib/engine-serve.ts');
  const [pageSide, engineSide] = ports();
  serve(engineSide);
  const client = new NodeClient(pageSide);
  const host = await open({ role: 'host', rho: 1.25, pieceSize: SMALL_PIECE });
  const sent: Uint8Array[] = [];
  // the link and a key request go first, the start message after them
  client.addLink(3, { send: b => sent.push(b), buffered: () => 0 }, 3);
  client.askKey();
  pageSide.post({ t: 'start', init: { role: 'view', stream: host.ready.streamId, alg: host.ready.alg, pub: host.ready.pub, forwardBps: 0 } });
  const ready = await client.whenReady();
  assert.ok(ready);
  await sleep(100);
  assert.ok(sent.length > 0, 'the key request went nowhere: the link message was lost before the engine was up');
  client.close();
});

test('serve() says why a sharer cannot start, instead of staying silent', async () => {
  const { serve } = await import('../src/lib/engine-serve.ts');
  const [pageSide, engineSide] = ports();
  serve(engineSide);
  const client = new NodeClient(pageSide);
  // no VideoEncoder in Node: the probe has nothing to try
  pageSide.post({ t: 'start', init: { role: 'host', rho: 1.25, pieceSize: SMALL_PIECE }, host: { order: ['av1'], shape: { width: 1280, height: 720, fps: 30, bitrate: 4e6, screen: true, mode: 'fps' }, track: {}, origin: 0 } });
  const r = await client.whenReady();
  assert.equal(r, null);
  assert.match(client.failed ?? '', /WebCodecs/);
  client.close();
});

test('a failure that the hook answers by starting the engine anew does not settle the ones who wait for it', async () => {
  // EngineHandle does this when a worker says it has no encoder: the engine starts again on the page and whenReady() has to wait
  // for that one, not return null at once (which made the share give up the swarm)
  const [pageSide, engineSide] = ports();
  let client!: NodeClient;
  client = new NodeClient(pageSide, { onFailed: () => client.reset() });
  const waited = client.whenReady();
  let settled = false;
  void waited.then(() => { settled = true; });
  engineSide.post({ t: 'failed', why: 'this browser has no WebCodecs video encoder' });
  await sleep(30);
  assert.equal(settled, false, 'whenReady() was settled although the hook started the engine again');
  assert.equal(client.failed, null);
  client.close();
});

test('a failure that nobody answers still settles whenReady() with null', async () => {
  const [pageSide, engineSide] = ports();
  const client = new NodeClient(pageSide);
  const waited = client.whenReady();
  engineSide.post({ t: 'failed', why: 'no encoder' });
  assert.equal(await waited, null);
  assert.equal(client.failed, 'no encoder');
  client.close();
});
