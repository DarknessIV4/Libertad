// People of a saved group who lose the network come back into the one call, not into one of their own.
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

interface Peer { cut: (on: boolean) => void; node: P2p; dht: Dht; friendKey: string; states: P2pState[]; now: () => P2pState }
async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  // Pulls the network cable: every link is cut, and none can be made until it is put back
  let off = false;
  const sockets = new Set<any>();
  const track = (s: any) => { s.on('error', () => {}); if (off) s.destroy(); else { sockets.add(s); s.once('close', () => sockets.delete(s)); } return s; };
  const connect = (dht as any).connect.bind(dht), createServer = (dht as any).createServer.bind(dht);
  (dht as any).connect = (...a: unknown[]) => track(connect(...a));
  (dht as any).createServer = (opts: unknown, on: (s: unknown) => void) => createServer(opts, (s: any) => { track(s); if (!off) on(s); });
  const cut = (on: boolean) => { off = on; if (on) for (const s of sockets) s.destroy(); };
  const keyPair = DHT.keyPair(keySeed(pem));
  const callKeyPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const groupStore = new GroupStore(path.join(dir, `${name}-groups`));
  await groupStore.load();
  const p: Peer = { cut, dht, friendKey: toHex(keyPair.publicKey), states: [], now: () => p.states.at(-1)!, node: null as unknown as P2p };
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

async function crew(t: any) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grecon-'));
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
  const oneCall = () => {
    const calls = all.map(p => p.now().group);
    return calls.every(g => g?.state === 'active' && g.callId === calls[0]!.callId && g.members.length === 3);
  };
  await until('all in the call', oneCall);
  await until('doors linked', () => all.every(p => p.now().groups[0]?.members.length === 3 && p.now().groups[0].members.filter(m => !m.self).every(m => m.online)));
  return { all, a, b, c, id, oneCall };
}

test('a host who drops and comes back ends up in the same call as the others', needDht, async t => {
  const { a, b, c, oneCall } = await crew(t);
  const old = a.now().group!.callId;
  a.cut(true);
  await until('the others passed the call on', () => [b, c].every(p => p.now().group?.state === 'active' && p.now().group!.callId !== old) && b.now().group!.callId === c.now().group!.callId);
  a.cut(false);
  await until('one call again', oneCall, 60000);
  await pause(3000);
  assert.ok(oneCall(), 'and they stay there');
});

test('a member who drops and presses Call before being linked again is moved into the call that is on', needDht, async t => {
  const { c, id, oneCall } = await crew(t);
  c.cut(true);
  await until('Cat is out', () => !c.now().group);
  await c.node.callSavedGroup(id, false);
  c.cut(false);
  await until('one call again', oneCall, 60000);
});

// Nobody presses anything: a device that lost the call starts it again by itself (handover), alone while it is offline
test('a member who drops and comes back is not left in a call of their own', needDht, async t => {
  const { a, b, c } = await crew(t);
  const id = a.now().group!.callId;
  c.cut(true);
  await until('Cat lost the call', () => c.now().group?.callId !== id);
  await pause(8000);
  c.cut(false);
  const settled = () => [a, b].every(p => p.now().group?.callId === id) && (!c.now().group || c.now().group!.callId === id);
  await until('doors linked again', () => c.now().groups[0].members.filter(m => !m.self).every(m => m.online), 60000);
  await pause(5000);
  await until('no solo call', settled, 60000);
});
