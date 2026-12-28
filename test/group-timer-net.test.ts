// The counter of a saved group's call, on three nodes of a local test network. Skipped without hyperdht.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { GroupStore } from '../electron/group-store.ts';
import { toHex } from '../src/core/group-wire.ts';
import type { P2pState } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

interface Peer { node: P2p; dht: Dht; friendKey: string; states: P2pState[]; now: () => P2pState }
async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callKeyPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const groupStore = new GroupStore(path.join(dir, `${name}-groups`));
  await groupStore.load();
  const p: Peer = { dht, friendKey: toHex(keyPair.publicKey), states: [], now: () => p.states.at(-1)!, node: null as unknown as P2p };
  p.node = new P2p({ dht, keyPair, callKeyPair, store, name, retryMs: [200, 400], ringMs: 4000, groupGraceMs: 700, groupJoinMs: 8000, groupStore, onState: s => p.states.push(s), onAudio: () => {} });
  return p;
}
async function until(what: string, cond: () => boolean, ms = 30000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

test('the call counter: the same for late joiners, kept while anyone is in the call, gone when all have left, and from 0 for the next call', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtimer-'));
  const net = await createTestnet(4);
  const all = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cat', dir)];
  const [a, b, c] = all;
  for (const p of all) await p.node.start();
  t.after(async () => { for (const p of all) await p.node.stop().catch(() => {}); for (const p of all) await p.dht.destroy().catch(() => {}); await net.destroy(); });

  for (const p of [b, c]) { await a.node.addFriend(p.friendKey); await p.node.addFriend(a.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey, c.friendKey]);
  await until('both rung', () => [b, c].every(p => p.now().group?.state === 'ringing'));
  b.node.acceptGroup(); c.node.acceptGroup();
  await until('everyone knows everyone', () => all.every(p => p.now().groups[0]?.members.length === 3));
  for (const p of [b, c, a]) { p.node.leaveGroup(); await pause(500); }
  const none = () => all.every(p => !p.now().group && !p.now().groups[0].call);
  await until('no call', none);
  await until('doors linked', () => all.every(p => p.now().groups[0].members.filter(m => !m.self).every(m => m.online)));

  const since = (p: Peer) => p.now().groups[0].call?.since;
  const agree = (who: Peer[], start: number) => who.every(p => since(p) !== undefined && Math.abs(since(p)! - start) < 1000);
  const before = Date.now();
  await a.node.callSavedGroup(id, false);
  await until('Ann in the call', () => since(a) !== undefined);
  const start = since(a)!;
  assert.ok(start >= before && start <= Date.now(), 'counts from the moment the call started');
  await until('the others see the same start', () => agree(all, start));

  await pause(3000);
  b.node.joinSavedGroup(id);
  await until('Bob joins late', () => b.now().group?.state === 'active');
  await pause(500);
  assert.ok(agree(all, start), 'a late joiner counts from the start, not from joining');

  // The one who started it leaves: the call goes on under Bob and keeps counting
  a.node.leaveGroup();
  await until('Bob hosts', () => b.now().group?.role === 'admin' && !a.now().group);
  await pause(1500);
  assert.ok(agree(all, start));
  c.node.joinSavedGroup(id);
  await until('Cat joins', () => c.now().group?.state === 'active');
  await pause(500);
  assert.ok(agree(all, start));

  c.node.leaveGroup(); await pause(500); b.node.leaveGroup();
  await until('the counter is gone', none);

  await pause(1000);
  const again = Date.now();
  await c.node.callSavedGroup(id, false);
  await until('a new call', () => all.every(p => since(p) !== undefined && since(p)! >= again - 1000));
});
