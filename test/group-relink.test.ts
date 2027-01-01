// A link between two members that drops (as a link through a tunnel can): nobody is shown as gone, and a download goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { GroupStore } from '../electron/group-store.ts';
import { toHex } from '../src/core/group-wire.ts';
import type { P2pState, P2pGroupMessage, P2pGroupFileEvent } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }

async function until(what: string, cond: () => boolean, ms = 30000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

async function peer(bootstrap: unknown, name: string, dir: string) {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const sockets = new Set<any>();
  const track = (s: any) => { s.on('error', () => {}); sockets.add(s); s.once('close', () => sockets.delete(s)); return s; };
  const connect = (dht as any).connect.bind(dht), createServer = (dht as any).createServer.bind(dht);
  (dht as any).connect = (...a: unknown[]) => track(connect(...a));
  (dht as any).createServer = (opts: unknown, on: (s: unknown) => void) => createServer(opts, (s: any) => on(track(s)));
  const keyPair = DHT.keyPair(keySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const groupStore = new GroupStore(path.join(dir, `${name}-groups`));
  await groupStore.load();
  const p = {
    dht, friendKey: toHex(keyPair.publicKey), states: [] as P2pState[], chat: [] as P2pGroupMessage[], files: [] as P2pGroupFileEvent[],
    now: () => p.states.at(-1)!, drop: () => { for (const s of sockets) s.destroy(); }, node: null as unknown as P2p
  };
  p.node = new P2p({
    dht, keyPair, callKeyPair: DHT.keyPair(callKeySeed(pem)), store, name, retryMs: [200, 400], ringMs: 4000, groupStore,
    onState: s => p.states.push(s), onAudio: () => {}, onGroupChat: (_id, m) => p.chat.push(m), onGroupFile: e => p.files.push(e)
  });
  return p;
}

test('a dropped link shows nobody offline, and a download goes on', { skip: DHT ? false : 'hyperdht is not installed', timeout: 90_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grelink-'));
  const net = await createTestnet(4);
  const a = await peer(net.bootstrap, 'Ann', dir), b = await peer(net.bootstrap, 'Bob', dir);
  t.after(async () => { for (const p of [a, b]) { await p.node.stop().catch(() => {}); await p.dht.destroy().catch(() => {}); } await net.destroy(); });
  await a.node.start(); await b.node.start();
  await a.node.addFriend(b.friendKey); await b.node.addFriend(a.friendKey);
  await until('friends', () => !!a.now().friends[0]?.online);
  await pause(1000);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  const linked = (p: typeof a) => !!p.now().groups[0]?.members.find(m => !m.self)?.online;
  await until('linked', () => linked(a) && linked(b));

  const bytes = randomBytes(24 * 1024 * 1024);
  const up = a.node.beginGroupFile(id, 'x.bin', bytes.length, '')!;
  for (let o = 0; o < bytes.length; o += 1024 * 1024) await a.node.groupFilePiece(up, o, bytes.subarray(o, o + 1024 * 1024));
  assert.ok(await a.node.endGroupFile(up, ''));
  await until('announced', () => b.chat.some(m => m.file));
  const f = b.chat.find(m => m.file)!.file!;
  assert.equal(f.h, createHash('sha256').update(bytes).digest('hex'));

  const from = b.states.length;
  b.node.getGroupFile(id, f.h);
  await until('some of it', () => b.files.some(e => e.got > 0));
  a.drop(); b.drop();
  await until('done', () => b.files.some(e => e.state === 'done'), 40000);
  assert.ok(!b.files.some(e => e.state === 'failed'), 'it never said failed');
  assert.ok(b.states.slice(from).every(s => s.groups[0]?.members.every(m => m.online)), 'never shown as gone');
});
