// Saved groups: the pure parts (people merge, signed messages, door keys), then three nodes on a local test network:
// a group made with a friend who accepts it, a member who is not my friend called in by another, a call started by any member,
// late joining, and the group's messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { signBytes, verifyBytes } from '../electron/group-core.ts';
import { GroupStore, setGroupHistory, flushGroupStores, doorKeyPair, doorProof, groupIdOf, newGroupSecret } from '../electron/group-store.ts';
import { mergePeople, msgBytes, parseGroupMsg, parseCallState, parseGrant, toHex } from '../src/core/group-wire.ts';
import type { P2pState, P2pGroupMessage } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

const K = (c: string) => c.repeat(64);

test('mergePeople: newest sighting wins, a later sighting beats a goodbye, an older one does not', () => {
  const a = { members: [{ key: K('a'), name: 'A', at: 10 }, { key: K('b'), name: 'B', at: 10 }], gone: [] };
  const b = { members: [{ key: K('c'), name: 'C', at: 5 }], gone: [{ key: K('b'), at: 20 }] };
  const m = mergePeople(a, b);
  assert.deepEqual(m.members.map(x => x.key).sort(), [K('a'), K('c')]);
  assert.equal(m.gone.length, 1);
  const back = mergePeople(m, { members: [{ key: K('b'), name: 'B', at: 30 }], gone: [] });
  assert.ok(back.members.some(x => x.key === K('b')));
  assert.equal(back.gone.length, 0);
  assert.deepEqual(mergePeople(a, b), mergePeople(b, a));
});

test('group ids, doors and proofs come from the secret and nothing else', () => {
  const s = newGroupSecret();
  assert.equal(groupIdOf(s).length, 32);
  assert.deepEqual(doorKeyPair(s, K('a')).publicKey, doorKeyPair(s, K('a')).publicKey);
  assert.notDeepEqual(doorKeyPair(s, K('a')).publicKey, doorKeyPair(s, K('b')).publicKey);
  assert.notDeepEqual(doorKeyPair(s, K('a')).publicKey, doorKeyPair(newGroupSecret(), K('a')).publicKey);
  const id = groupIdOf(s);
  assert.notEqual(doorProof(s, id, K('a'), K('b')), doorProof(s, id, K('c'), K('b')));
  assert.notEqual(doorProof(s, id, K('a'), K('b')), doorProof(newGroupSecret(), id, K('a'), K('b')));
});

test('a door key pair is the Ed25519 key pair of its seed, the same as HyperDHT makes', needDht, () => {
  const secret = newGroupSecret();
  for (const k of [K('a'), K('b'), K('7')]) {
    const door = doorKeyPair(secret, k);
    const ref = DHT.keyPair(door.secretKey.subarray(0, 32));
    assert.deepEqual(Buffer.from(door.publicKey), Buffer.from(ref.publicKey));
    assert.deepEqual(Buffer.from(door.secretKey), Buffer.from(ref.secretKey));
  }
});

test('a message is accepted only exactly as signed', () => {
  const pair = DHT ? DHT.keyPair(new Uint8Array(32).fill(5)) : null;
  if (!pair) return;
  const base = { id: '0123456789abcdef', author: toHex(pair.publicKey), name: 'Ann', at: Date.now(), text: 'hello' };
  const gid = groupIdOf(newGroupSecret());
  const sig = signBytes(pair.secretKey, msgBytes(gid, base));
  assert.ok(verifyBytes(base.author, msgBytes(gid, base), sig));
  assert.ok(!verifyBytes(base.author, msgBytes(gid, { ...base, text: 'hullo' }), sig));
  assert.ok(!verifyBytes(base.author, msgBytes(groupIdOf(newGroupSecret()), base), sig));
  assert.ok(parseGroupMsg({ ...base, sig }));
  assert.equal(parseGroupMsg({ ...base, text: ' padded ', sig }), null);
  assert.equal(parseCallState(new TextEncoder().encode('{"callId":"x"}')), null);
  assert.equal(parseGrant(new TextEncoder().encode('{}')), null);
});

test('the store keeps messages in order, once, and forgets a group wholly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sg-store-'));
  const st = new GroupStore(dir);
  const s = newGroupSecret(), id = groupIdOf(s);
  st.put({ id, name: 'Crew', secret: toHex(s), createdAt: 1, people: { members: [], gone: [] }, readAt: 0 });
  const m = (n: number) => ({ id: n.toString(16).padStart(16, '0'), author: K('a'), name: 'A', at: n, text: 't', sig: 's'.repeat(128).replace(/s/g, 'a') });
  assert.ok(st.add(id, m(2)) && st.add(id, m(1)) && !st.add(id, m(2)));
  assert.deepEqual(st.messages(id).map(x => x.at), [1, 2]);
  await st.remove(id);
  assert.equal(st.groups.size, 0);
  assert.equal(st.messages(id).length, 0);
});

// ─── Nodes ────────────────────────────────────────────────────────────────────

interface Peer { node: P2p; dht: Dht; name: string; friendKey: string; callKey: string; states: P2pState[]; chat: { id: string; m: P2pGroupMessage }[]; now: () => P2pState }

async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const gstore = new GroupStore(path.join(dir, `${name}-groups`));
  await gstore.load();
  const p: Peer = { dht, name, friendKey: toHex(keyPair.publicKey), callKey: toHex(callPair.publicKey), states: [], chat: [], now: () => p.states.at(-1)!, node: null as unknown as P2p };
  p.node = new P2p({
    dht, keyPair, callKeyPair: callPair, store, name, retryMs: [200, 400], ringMs: 4000, groupGraceMs: 700, groupJoinMs: 8000,
    groupStore: gstore,
    onState: s => p.states.push(s), onAudio: () => {}, onGroupChat: (id, m) => p.chat.push({ id, m })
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

test('saved groups end to end', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sg-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); });

  // Ann is a friend of Bob and of Cy; Bob and Cy are not friends
  for (const [x, y] of [[a, b], [a, c]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);

  // Ann makes a group and calls Bob into it: Bob has it only once he accepts
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(b.now().groups.length, 0);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  assert.equal(b.now().groups.length, 0, 'not saved before accepting');
  assert.ok(b.node.acceptGroup());
  await until('Bob has the group', () => b.now().groups.some(g => g.id === id && g.name === 'Crew'));
  await until('in the call', () => b.now().group?.state === 'active');

  // Ann calls Cy (not Bob's friend) in; Cy gets the group by accepting, and Bob and Cy come to know each other through it
  assert.equal(a.node.inviteSavedGroup(id, { friends: [c.friendKey] }), 1);
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  assert.ok(c.node.acceptGroup());
  await until('Cy has the group', () => c.now().groups.some(g => g.id === id));
  await until('Bob knows Cy', () => !!b.now().groups[0]?.members.some(m => m.key === c.callKey));
  await until('Cy knows Bob', () => !!c.now().groups[0]?.members.some(m => m.key === b.callKey));
  await until('call has three', () => a.now().group?.members.length === 3);

  // Everyone leaves; the group stays
  b.node.leaveGroup(); c.node.leaveGroup(); a.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group && !c.now().group);
  assert.equal(c.now().groups.length, 1);

  // Bob starts a call in the group; Cy, who is not his friend, is rung through the group's door
  await until('doors linked', () => !!b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online);
  assert.ok(await b.node.callSavedGroup(id));
  await until('Cy rung by a non-friend', () => c.now().group?.state === 'ringing' && c.now().group?.groupId === id);
  assert.ok(c.node.acceptGroup());
  await until('Cy in', () => c.now().group?.state === 'active');

  // Ann was rung too and let it go; she joins late all the same
  await until('Ann rung', () => a.now().group?.state === 'ringing');
  a.node.declineGroup();
  await until('Ann free', () => !a.now().group);
  await until('Ann sees the call', () => !!a.now().groups[0]?.call);
  assert.ok(a.node.joinSavedGroup(id));
  await until('Ann in', () => a.now().group?.state === 'active' && a.now().group?.members.length === 3);

  // Messages reach everyone, signed, once
  assert.ok(c.node.sendSavedGroup(id, 'hi crew'));
  await until('everyone has it', () => [a, b].every(p => p.chat.some(x => x.m.text === 'hi crew')));
  assert.equal(a.chat.filter(x => x.m.text === 'hi crew').length, 1);
  assert.equal(a.node.savedGroupMessages(id).length, 1);
  assert.equal(a.now().groups[0].unread, 1);
  a.node.readSavedGroup(id);
  await until('read', () => a.now().groups[0].unread === 0);

  // The host (Bob, who started the call) leaves: the same call is passed on, not ended or started again
  await until('keys', () => [a, b, c].every(p => p.now().group?.keyed));
  const oldCall = a.now().group!.callId;
  b.node.leaveGroup();
  await until('Bob out', () => !b.now().group);
  await until('call goes on without Bob', () => [a, c].every(p => p.now().group?.state === 'active' && p.now().group?.callId === oldCall && p.now().group?.members.length === 2), 30000);
  assert.equal(a.now().group!.callId, c.now().group!.callId);

  // Bob, who left, joins the same call late through the group: the group points him at the new host
  await until('Bob sees the call', () => b.now().groups[0]?.call?.callId === oldCall && b.now().groups[0].call!.admin === a.now().group!.admin);
  if (b.now().group?.state === 'ringing') b.node.declineGroup();
  await until('Bob free', () => !b.now().group);
  assert.ok(b.node.joinSavedGroup(id));
  await until('Bob back in the same call', () => [a, b, c].every(p => p.now().group?.state === 'active' && p.now().group?.callId === oldCall && p.now().group?.members.length === 3), 30000);

  // Leaving a group removes it here and the others forget the person
  a.node.leaveGroup(); b.node.leaveGroup(); c.node.leaveGroup();
  await a.node.forgetSavedGroup(id);
  assert.equal(a.now().groups.length, 0);
  await until('Bob forgets Ann', () => !b.now().groups[0]?.members.some(m => m.key === a.callKey));
});

test('the admin of a call leaves: the same call goes on under another member, who can bring more people in', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sg-handoff-'));
  const net = await createTestnet(4);
  const [a, b, c, d] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir), await peer(net.bootstrap, 'Di', dir)];
  for (const p of [a, b, c, d]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c, d]) await p.node.stop().catch(() => {}); for (const p of [a, b, c, d]) await p.dht.destroy().catch(() => {}); await net.destroy(); });
  for (const [x, y] of [[a, b], [a, c], [b, d], [c, d]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2 && b.now().friends.filter(f => f.online).length === 2);

  // An ordinary call between friends, not a saved group's
  assert.ok(await a.node.startGroup([b.friendKey, c.friendKey], 'Plain'));
  await until('rung', () => b.now().group?.state === 'ringing' && c.now().group?.state === 'ringing');
  b.node.acceptGroup(); c.node.acceptGroup();
  await until('three in', () => [a, b, c].every(p => p.now().group?.state === 'active' && p.now().group?.members.length === 3));
  await until('keys', () => [a, b, c].every(p => p.now().group?.keyed));
  const callId = a.now().group!.callId;

  // Ann leaves: the call is not over, and one of the others is its admin
  a.node.leaveGroup();
  await until('Ann out', () => !a.now().group);
  const dump = () => [b, c].map(p => { const g = p.now().group; return g && { n: p.name, st: g.state, role: g.role, admin: g.admin === b.callKey ? 'B' : g.admin === a.callKey ? 'A' : g.admin, m: g.members.length, gone: g.adminGone }; });
  await until('handed over ' + 'X', () => [b, c].every(p => p.now().group?.state === 'active' && p.now().group?.members.length === 2 && [b.callKey, c.callKey].includes(p.now().group!.admin)), 30000).catch(e => { console.log('DUMP', JSON.stringify(dump())); throw e; });
  assert.equal(b.now().group!.callId, callId);
  assert.equal(c.now().group!.callId, callId);
  assert.equal(b.now().group!.admin, c.now().group!.admin);
  const [boss, other] = b.now().group!.role === 'admin' ? [b, c] : [c, b];
  assert.equal(other.now().group!.role, 'member');
  assert.equal(boss.now().group!.admin, boss.callKey);
  assert.notEqual(b.now().group!.me, c.now().group!.me);

  // The new admin brings a friend of its own in
  assert.equal(boss.node.inviteGroup([d.friendKey]), 1);
  await until('Di rung', () => d.now().group?.state === 'ringing');
  d.node.acceptGroup();
  await until('Di in', () => [b, c, d].every(p => p.now().group?.state === 'active' && p.now().group?.members.length === 3), 30000);

  // And now the new admin leaves too: it passes on again
  await until('keys again', () => [b, c, d].every(p => p.now().group?.keyed));
  boss.node.leaveGroup();
  const rest = [other, d];
  await until('second handover', () => rest.every(p => p.now().group?.state === 'active' && p.now().group?.members.length === 2 && p.now().group?.callId === callId), 30000);
  assert.equal(rest[0].now().group!.admin, rest[1].now().group!.admin);
});

test('message history: the limit trims, 0 is no limit, off keeps nothing on disk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hist-'));
  const st = new GroupStore(dir);
  const id = 'a'.repeat(32);
  const put = (n: number) => { for (let i = 0; i < n; i++) st.add(id, { id: `m${i}`.padStart(8, '0'), author: 'k', text: 't', at: i + 1, sig: 's' } as never); };
  try {
    setGroupHistory(true, 5); put(12);
    assert.equal(st.messages(id).length, 5);
    setGroupHistory(true, 0); put(0);
    for (let i = 12; i < 30; i++) st.add(id, { id: `m${i}`.padStart(8, '0'), author: 'k', text: 't', at: i + 1, sig: 's' } as never);
    assert.equal(st.messages(id).length, 23);
    setGroupHistory(true, 10);
    assert.equal(st.messages(id).length, 10);
    await new Promise(r => setTimeout(r, 600));
    assert.ok((await fs.readdir(dir)).includes(`${id}.json`));
    setGroupHistory(false, 10);
    await new Promise(r => setTimeout(r, 600));
    assert.ok(!(await fs.readdir(dir)).includes(`${id}.json`));
    assert.equal(st.messages(id).length, 10);
  } finally { setGroupHistory(true, 500); await fs.rm(dir, { recursive: true, force: true }); }
});

test('a group is on disk the moment it is made, and a messages write waiting is flushed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'now-'));
  try {
    const st = new GroupStore(dir); await st.load();
    const secret = newGroupSecret(), id = groupIdOf(secret);
    st.put({ id, name: 'Now', secret: toHex(secret), createdAt: Date.now(), people: { members: [], gone: [] }, readAt: 0 });
    st.add(id, { id: 'a'.repeat(16), author: 'b'.repeat(64), name: 'Ann', text: 'hi', at: 5, sig: 'c'.repeat(128) });
    const again = new GroupStore(dir); await again.load();
    assert.equal(again.groups.size, 1);
    flushGroupStores();
    const third = new GroupStore(dir); await third.load();
    assert.equal(third.messages(id).length, 1);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
