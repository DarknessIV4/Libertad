// Files of any kind in a group: the signed message, the disk store, and two members on a local test network handing a file over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { GroupStore, groupIdOf, newGroupSecret, setGroupShare } from '../electron/group-store.ts';
import { msgBytes, parseGroupMsg, parseGroupFile, toHex, MAX_GROUP_FILE } from '../src/core/group-wire.ts';
import type { P2pState, P2pGroupMessage, P2pGroupFileEvent } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

const H = 'ab'.repeat(32);
const base = { id: '0123456789abcdef', author: 'a'.repeat(64), name: 'Ann', at: 5, text: '', sig: 'c'.repeat(128) };

test('a file in a message: checked as it is, signed with the file in it, never with a picture too', () => {
  const file = { h: H, n: 1234, name: 'report final.pdf', mime: 'application/pdf' };
  assert.deepEqual(parseGroupMsg({ ...base, file })?.file, file);
  // any kind is fine, the kind is only a label
  assert.ok(parseGroupFile({ ...file, name: 'x.exe', mime: 'application/x-msdownload' }));
  assert.ok(parseGroupFile({ ...file, mime: '' }));
  for (const bad of [
    { ...file, h: 'zz' }, { ...file, n: 0 }, { ...file, n: MAX_GROUP_FILE + 1 }, { ...file, n: 1.5 }, { ...file, name: '' },
    { ...file, name: '../evil' }, { ...file, name: 'a\u0000b' }, { ...file, mime: 'not a type' }, { ...file, name: 'x'.repeat(201) }
  ]) assert.equal(parseGroupFile(bad), null, JSON.stringify(bad));
  assert.equal(parseGroupMsg({ ...base, file, img: { h: H, mime: 'image/png', n: 1 } }), null);
  const g = groupIdOf(newGroupSecret());
  const m = { id: base.id, author: base.author, name: base.name, at: base.at, text: '', file };
  assert.notDeepEqual(msgBytes(g, m), msgBytes(g, { ...m, file: { ...file, h: 'cd'.repeat(32) } }));
  assert.notDeepEqual(msgBytes(g, m), msgBytes(g, { ...m, file: { ...file, name: 'other.pdf' } }));
  // a message without a file keeps the layout it always had
  assert.match(new TextDecoder().decode(msgBytes(g, { ...m, file: undefined, text: 'hi' })), /^libertad\/group\/chat\/v1\n/);
});

test('the store keeps a file on disk under its hash and drops it with its message', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-store-'));
  const st = new GroupStore(dir);
  const secret = newGroupSecret(), id = groupIdOf(secret);
  st.put({ id, name: 'Crew', secret: toHex(secret), createdAt: 1, people: { members: [], gone: [] }, readAt: 0 });
  const bytes = randomBytes(1000), h = createHash('sha256').update(bytes).digest('hex');
  assert.ok(st.ensureFilesDir(id));
  const up = '0123456789abcdef', tmp = st.uploadPath(id, up)!;
  await fs.writeFile(tmp, bytes);
  assert.ok(st.finishFile(id, tmp, h));
  assert.ok(st.hasFile(id, h));
  assert.equal(st.filePath(id, '../x'), null);
  const m = { ...base, id: '1'.repeat(16), file: { h, n: 1000, name: 'a.bin', mime: '' } };
  assert.ok(st.add(id, m));
  assert.equal(st.fileOwner(id, h)?.id, m.id);
  assert.ok(st.discard(id, m.id));
  assert.ok(!st.hasFile(id, h), 'the file goes with the message');
  await st.remove(id);
  await fs.rm(dir, { recursive: true, force: true });
});

// ─── Two members ──────────────────────────────────────────────────────────────

interface Peer { node: P2p; dht: Dht; friendKey: string; callKey: string; states: P2pState[]; chat: P2pGroupMessage[]; files: P2pGroupFileEvent[]; now: () => P2pState; gdir: string }
async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const gdir = path.join(dir, `${name}-groups`);
  const gstore = new GroupStore(gdir);
  await gstore.load();
  const p: Peer = { dht, friendKey: toHex(keyPair.publicKey), callKey: toHex(DHT.keyPair(callKeySeed(pem)).publicKey), states: [], chat: [], files: [], gdir, now: () => p.states.at(-1)!, node: null as unknown as P2p };
  p.node = new P2p({
    dht, keyPair, callKeyPair: DHT.keyPair(callKeySeed(pem)), store, name, retryMs: [200, 400], ringMs: 4000, groupGraceMs: 700, groupJoinMs: 8000,
    groupStore: gstore, onState: s => p.states.push(s), onAudio: () => {}, onGroupChat: (_id, m) => p.chat.push(m), onGroupFile: e => p.files.push(e)
  });
  return p;
}
async function until(what: string, cond: () => boolean, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
async function handOver(node: P2p, id: string, name: string, bytes: Uint8Array, text = ''): Promise<boolean> {
  const up = node.beginGroupFile(id, name, bytes.length, 'application/octet-stream');
  assert.ok(up);
  for (let off = 0; off < bytes.length; off += 100_000) assert.ok(await node.groupFilePiece(up, off, bytes.subarray(off, off + 100_000)));
  return node.endGroupFile(up, text);
}

test('a file of any kind goes from one member to another, whole and checked', needDht, async t => {
  setGroupShare(true, true, true);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-'));
  const net = await createTestnet(4);
  const [a, b] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir)];
  for (const p of [a, b]) await p.node.start();
  t.after(async () => { for (const p of [a, b]) await p.node.stop().catch(() => {}); for (const p of [a, b]) await p.dht.destroy().catch(() => {}); await net.destroy(); await fs.rm(dir, { recursive: true, force: true }); });
  await a.node.addFriend(b.friendKey); await b.node.addFriend(a.friendKey);
  await until('friends online', () => a.now().friends.some(f => f.online));
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  await until('Bob has the group', () => b.now().groups.some(g => g.id === id));
  b.node.leaveGroup(); a.node.leaveGroup();
  await until('linked', () => !!a.now().groups[0]?.members.find(m => !m.self)?.online);

  // 700 KB of anything, named with a space, no kind known: more than a few pieces
  const bytes = new Uint8Array(randomBytes(700_000));
  const h = createHash('sha256').update(bytes).digest('hex');
  assert.ok(await handOver(a.node, id, 'my file.bin', bytes, 'here you go'));
  await until('Bob has the message', () => b.chat.some(m => m.file?.h === h));
  const got = b.chat.find(m => m.file?.h === h)!;
  assert.deepEqual({ ...got.file, have: undefined }, { h, n: bytes.length, name: 'my file.bin', mime: 'application/octet-stream', have: undefined });
  assert.equal(got.text, 'here you go');
  assert.equal(got.file?.have, false, 'nothing is fetched until asked');
  assert.equal(b.node.groupFileInfo(id, h), null);

  assert.ok(b.node.getGroupFile(id, h));
  await until('done', () => b.files.some(e => e.h === h && e.state === 'done')).catch(e => { console.log(JSON.stringify(b.files.slice(-5))); throw e; });
  const info = b.node.groupFileInfo(id, h)!;
  assert.equal(info.name, 'my file.bin');
  assert.deepEqual(new Uint8Array(await fs.readFile(info.path)), bytes);
  assert.equal(createHash('sha256').update(await fs.readFile(info.path)).digest('hex'), h);
  // a piece can be read back for saving
  const piece = (await b.node.readGroupFile(id, h, 1000, 500))!;
  assert.deepEqual(piece, bytes.subarray(1000, 1500));
  // the message is shown as here now
  await until('shown as here', () => b.chat.some(m => m.file?.h === h && m.file.have));

  // a second file, not fetched by Bob, may be stopped and tried again without trouble
  const more = new Uint8Array(randomBytes(300_000));
  assert.ok(await handOver(a.node, id, 'more.bin', more));
  const h2 = createHash('sha256').update(more).digest('hex');
  await until('Bob has the second', () => b.chat.some(m => m.file?.h === h2));
  assert.ok(b.node.getGroupFile(id, h2));
  b.node.cancelGroupFile(id, h2);
  assert.ok(b.node.getGroupFile(id, h2));
  await until('second done', () => b.files.some(e => e.h === h2 && e.state === 'done'));
  assert.deepEqual(new Uint8Array(await fs.readFile(b.node.groupFileInfo(id, h2)!.path)), more);

  // a file nobody has fails with a reason instead of waiting forever
  assert.equal(b.node.getGroupFile(id, 'cd'.repeat(32)), false);
  // pieces handed over out of order, or too many, are refused
  const up = a.node.beginGroupFile(id, 'bad.bin', 10, '')!;
  assert.ok(!await a.node.groupFilePiece(up, 5, new Uint8Array(5)));
  assert.ok(!await a.node.groupFilePiece(up, 0, new Uint8Array(11)));
  a.node.abortGroupFile(up);
  assert.equal(await a.node.endGroupFile(up, ''), false);
});

test('a file comes from two members at once, in stretches, and is whole and checked', { ...needDht, timeout: 120000 }, async t => {
  setGroupShare(true, true, true);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf3-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); await fs.rm(dir, { recursive: true, force: true }); });
  for (const [x, y] of [[a, b], [a, c]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  await until('Bob has the group', () => b.now().groups.some(g => g.id === id));
  await until('in the call', () => b.now().group?.state === 'active');
  assert.equal(a.node.inviteSavedGroup(id, { friends: [c.friendKey] }), 1);
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  c.node.acceptGroup();
  await until('Cy has the group', () => c.now().groups.some(g => g.id === id));
  await until('Bob knows Cy', () => !!b.now().groups[0]?.members.some(m => m.key === c.callKey));
  await until('Cy knows Bob', () => !!c.now().groups[0]?.members.some(m => m.key === b.callKey));
  await until('call has three', () => a.now().group?.members.length === 3);
  b.node.leaveGroup(); c.node.leaveGroup(); a.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group && !c.now().group);
  await until('everyone linked', () => !!b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online && !!a.now().groups[0]?.members.filter(m => !m.self).every(m => m.online));

  const bytes = new Uint8Array(randomBytes(24_000_000));
  const h = createHash('sha256').update(bytes).digest('hex');
  assert.ok(await handOver(a.node, id, 'big.bin', bytes));
  await until('Bob has the message', () => b.chat.some(m => m.file?.h === h));
  await until('Cy has the message', () => c.chat.some(m => m.file?.h === h));
  assert.ok(b.node.getGroupFile(id, h));
  await until('Bob done', () => b.files.some(e => e.h === h && e.state === 'done'), 30000).catch(e => { console.log('BOBFILES', JSON.stringify(b.files.filter(x => x.h === h).filter((_, i, l) => i < 3 || i > l.length - 4))); throw e; });

  // Ann and Bob both have it now: Cy gets stretches from both
  const said: string[] = [];
  const info = console.info;
  console.info = (...a: unknown[]) => { said.push(a.join(' ')); };
  try {
    assert.ok(c.node.getGroupFile(id, h));
    await until('Cy done', () => c.files.some(e => e.h === h && e.state === 'done'), 60000);
  } finally { console.info = info; }
  assert.deepEqual(new Uint8Array(await fs.readFile(c.node.groupFileInfo(id, h)!.path)), bytes);
  assert.ok(said.some(x => x.includes('people send at once')), 'more than one member sent: ' + said.join('|'));
});
