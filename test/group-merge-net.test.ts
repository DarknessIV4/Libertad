// Several people of a saved group who press Call at the same moment end up in one call, and calls in different voice channels stay apart.
// Three nodes of a local test network. Skipped without hyperdht.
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

test('calls started at the same moment become one call; other voice channels keep their own', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmerge-'));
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
  const hangUp = async () => {
    // Members first, so that nothing is passed on
    for (let i = 0; i < 3; i++) for (const p of all) if (p.now().group && p.now().group!.role !== 'admin') p.node.leaveGroup();
    await pause(500);
    for (const p of all) p.node.leaveGroup();
    await until('calls over', () => all.every(p => !p.now().group && !p.now().groups[0].call));
  };
  await hangUp();
  await until('doors linked', () => all.every(p => p.now().groups[0].members.filter(m => !m.self).every(m => m.online)));

  const oneCall = () => {
    const calls = all.map(p => p.now().group);
    return calls.every(g => g?.state === 'active' && g.callId === calls[0]!.callId && g.members.length === 3);
  };
  for (const ring of [true, false, true]) {
    await Promise.all(all.map(p => p.node.callSavedGroup(id, ring)));
    await until('all three in one call', oneCall);
    await pause(1500);
    assert.ok(oneCall(), 'and they stay there');
    assert.equal(all.filter(p => p.now().group!.role === 'admin').length, 1);
    await hangUp();
  }

  // Someone who hung up and presses Call again goes back into the call that is on, not into a second one
  await a.node.callSavedGroup(id, false);
  await until('the others see it', () => [b, c].every(p => p.now().groups[0].call));
  for (let i = 0; i < 2; i++) {
    await b.node.callSavedGroup(id, false);
    await until('Bob is in it', () => b.now().group?.state === 'active' && b.now().group?.callId === a.now().group?.callId);
    b.node.leaveGroup();
    await until('Bob is out', () => !b.now().group && a.now().group?.members.length === 1);
  }
  await hangUp();

  // Two channels: two calls, which are not merged
  assert.equal(await a.node.groupRoles(id, { t: 'channel', name: 'Music', kind: 'voice' }), '');
  await until('everyone sees Music', () => all.every(p => p.now().groups[0].roles?.channels.some(x => x.name === 'Music')));
  const music = a.now().groups[0].roles!.channels.find(x => x.name === 'Music')!.id;
  a.node.useGroupChannel(id, 'voice', '');
  for (const p of [b, c]) p.node.useGroupChannel(id, 'voice', music);
  await Promise.all(all.map(p => p.node.callSavedGroup(id, false)));
  await until('Bob and Cat together in Music', () => b.now().group?.state === 'active' && b.now().group?.callId === c.now().group?.callId && c.now().group?.state === 'active');
  await pause(1500);
  assert.equal(a.now().group?.members.length, 1);
  assert.notEqual(a.now().group?.callId, b.now().group?.callId);
});
