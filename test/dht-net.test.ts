// The shared way every HyperDHT node is started (src/core/dht-net.ts) and what the friend node does with it: a node that has just
// started is tried again with friends once it is warm, and a change of network makes friends who are away be tried at once.
// No network is needed: the DHT is a small fake that counts what it is asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { dhtOptions, setNamedBootstrap, namedBootstrap, warmUp, refreshNode } from '../src/core/dht-net.ts';
import { P2p, FriendStore, type Dht } from '../electron/p2p-core.ts';
import type { P2pState } from '../src/core/p2p-wire.ts';

const KEY = 'ab'.repeat(32);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(10);
  }
}

test('named bootstrap nodes go into the options of every node, and nothing is added when none are named', () => {
  setNamedBootstrap([]);
  assert.equal(dhtOptions(), undefined);
  assert.deepEqual(dhtOptions({ port: 5 }), { port: 5 });
  setNamedBootstrap(['a.example:49737', '10.0.0.2:49737']);
  assert.deepEqual(namedBootstrap(), ['a.example:49737', '10.0.0.2:49737']);
  assert.deepEqual(dhtOptions({ port: 5 }), { port: 5, bootstrap: ['a.example:49737', '10.0.0.2:49737'] });
  assert.deepEqual(dhtOptions(), { bootstrap: ['a.example:49737', '10.0.0.2:49737'] });
  // The list handed over is a copy: changing it does not change the one that is kept
  (dhtOptions() as { bootstrap: string[] }).bootstrap.push('x:1');
  assert.equal(namedBootstrap().length, 2);
  setNamedBootstrap([]);
});

test('warm-up waits for the join, fills the table with lookups, and stops when the network has no more to tell', async () => {
  const log: string[] = [];
  const nodes = { length: 2 };
  const fake = {
    nodes,
    fullyBootstrapped: async () => { log.push('joined'); },
    lookup: async function* () { log.push('lookup'); nodes.length += 5; yield 1; yield 2; }
  };
  await warmUp(fake);
  assert.deepEqual(log, ['joined', 'lookup', 'lookup', 'lookup'].slice(0, log.length));
  assert.ok(nodes.length >= 12);

  // A table that does not grow ends after one round
  let rounds = 0;
  await warmUp({ nodes: { length: 3 }, lookup: async function* () { rounds++; yield 1; } });
  assert.equal(rounds, 1);

  // A node that never says it joined is not waited for longer than the limit; a bare object is fine too
  const t = Date.now();
  await warmUp({ fullyBootstrapped: () => new Promise<void>(() => {}) }, { joinMs: 50 });
  assert.ok(Date.now() - t < 1000);
  await warmUp({});
  // A lookup that throws is only a smaller table
  await warmUp({ nodes: { length: 0 }, lookup: () => { throw new Error('closed'); } });
});

test('refreshing a node and its servers asks each that can, and survives the ones that cannot or throw', () => {
  const asked: string[] = [];
  refreshNode({ refresh: () => asked.push('node') }, [{ refresh: () => asked.push('a') }, {}, { refresh: () => { throw new Error('closing'); } }, { refresh: () => asked.push('b') }]);
  assert.deepEqual(asked, ['node', 'a', 'b']);
  refreshNode({}, []);
  refreshNode({ refresh: () => { throw new Error('destroyed'); } });
});

// A DHT that never reaches anyone: every connection closes at once, as a hole punch that is given up does
function fakeDht() {
  const stats = { connects: 0, refreshes: 0, serverRefreshes: 0, listens: 0 };
  const dht = {
    refresh: () => { stats.refreshes++; },
    connect: () => {
      stats.connects++;
      const s = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
      setTimeout(() => s.destroy(), 1);
      return s;
    },
    createServer: () => ({
      listen: async () => { stats.listens++; },
      close: async () => {},
      refresh: () => { stats.serverRefreshes++; }
    }),
    destroy: async () => {}
  } as unknown as Dht;
  return { dht, stats };
}

async function friendNode(over: { warm?: () => Promise<void> }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dhtnet-'));
  const store = new FriendStore(path.join(dir, 'a.json'));
  store.data.friends.push({ key: KEY, name: 'Bob', status: 'friend' });
  const { dht, stats } = fakeDht();
  const states: P2pState[] = [];
  const node = new P2p({
    dht, store, name: 'Ann',
    keyPair: { publicKey: new Uint8Array(32).fill(1), secretKey: new Uint8Array(64).fill(2) },
    // A long wait between tries: only a nudge can make the next one come soon
    retryMs: [60_000],
    onState: s => states.push(s),
    onAudio: () => {},
    ...over
  });
  return { node, stats };
}

test('a friend who did not answer is tried again as soon as the node is warm, not after the long wait', async () => {
  let warm!: () => void;
  const gate = new Promise<void>(r => { warm = r; });
  const { node, stats } = await friendNode({ warm: () => gate });
  await node.start();
  await until('the first try', () => stats.connects >= 1);
  await sleep(100);
  assert.equal(stats.connects, 1, 'nothing more while the node is cold and the wait is a minute');
  warm();
  await until('the second try after warm-up', () => stats.connects >= 2);
  await node.stop();
});

test('without a warm-up the friend is tried once and then waits, as before', async () => {
  const { node, stats } = await friendNode({});
  await node.start();
  await until('the first try', () => stats.connects >= 1);
  await sleep(200);
  assert.equal(stats.connects, 1);
  await node.stop();
});

test('a change of network refreshes the node and its server and tries the friend who is away at once', async () => {
  const { node, stats } = await friendNode({});
  await node.start();
  await until('the first try', () => stats.connects >= 1);
  await sleep(50);
  assert.equal(stats.connects, 1);
  node.networkChanged();
  assert.equal(stats.refreshes, 1);
  assert.equal(stats.serverRefreshes, 1);
  await until('a new try after the change', () => stats.connects >= 2);
  await node.stop();
  // A node that is stopped ignores it
  node.networkChanged();
  assert.equal(stats.refreshes, 1);
});

test('a warm-up that fails does not stop the node from working', async () => {
  const { node, stats } = await friendNode({ warm: () => Promise.reject(new Error('no network')) });
  await node.start();
  await until('the first try', () => stats.connects >= 1);
  await node.stop();
});

test('every link gets the silence limit, and a probe shortens it for a moment', async () => {
  const { withRelay, probeLink, LINK_TIMEOUT_MS, PROBE_TIMEOUT_MS } = await import('../src/core/dht-net.ts');
  const limits: number[] = [];
  const mk = () => ({ destroyed: false, setTimeout(ms: number) { limits.push(ms); }, on() {}, once() {} });
  const dht = withRelay({ connect: () => mk(), createServer: (_o: object, cb: (s: ReturnType<typeof mk>) => void) => { cb(mk()); return {}; } });
  (dht as { connect(k: Uint8Array): unknown }).connect(new Uint8Array(32));
  (dht as { createServer(o: object, cb: (s: unknown) => void): unknown }).createServer({}, () => {});
  assert.deepEqual(limits, [LINK_TIMEOUT_MS, LINK_TIMEOUT_MS], 'a link made and one received');
  limits.length = 0;
  probeLink(mk());
  assert.deepEqual(limits, [PROBE_TIMEOUT_MS]);
});
