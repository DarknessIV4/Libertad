// Add friend from a member of a group: the request carries only the sender's friend code and a secret; the answerer's friend code is not known to the
// sender until they accept (and then it arrives over the friend network, proved by the secret).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyGroupRequest, applyNonceAnswer, noteSentGroup, sentCallKeys, sentHashes, type Saved } from '../electron/p2p-core.ts';
import { parseFriendReq } from '../src/core/group-wire.ts';

const K = (c: string) => c.repeat(64);
const N = (c: string) => c.repeat(32);
const book = (): Saved => ({ friends: [], requests: [], blocked: [], removed: [], acceptRequests: true, sent: [] });
const A = K('a'), B = K('b'), CALL_A = K('1'), CALL_B = K('2');

test('a request from a member is kept as a request, tied to their call key', () => {
  const d = book();
  assert.equal(applyGroupRequest(d, B, CALL_A, A, 'Ann', N('c')), 'changed');
  assert.deepEqual(d.requests, [{ key: A, name: 'Ann', callKey: CALL_A, nonce: N('c') }]);
  assert.equal(d.friends.length, 0, 'nothing is a friend until it is accepted');
});

test('a second request from the same member replaces the first, it does not pile up', () => {
  const d = book();
  applyGroupRequest(d, B, CALL_A, A, 'Ann', N('c'));
  applyGroupRequest(d, B, CALL_A, A, 'Ann', N('d'));
  assert.equal(d.requests.length, 1);
  assert.equal(d.requests[0].nonce, N('d'));
});

test('requests are refused with requests off, from myself, from a blocked code, and when malformed', () => {
  const off = book(); off.acceptRequests = false;
  assert.equal(applyGroupRequest(off, B, CALL_A, A, 'Ann', N('c')), 'none');
  assert.equal(applyGroupRequest(book(), A, CALL_A, A, 'Ann', N('c')), 'none');
  const blocked = book(); blocked.blocked.push(A);
  assert.equal(applyGroupRequest(blocked, B, CALL_A, A, 'Ann', N('c')), 'none');
  assert.equal(applyGroupRequest(book(), B, 'short', A, 'Ann', N('c')), 'none');
  assert.equal(applyGroupRequest(book(), B, CALL_A, 'nothex', 'Ann', N('c')), 'none');
  assert.equal(applyGroupRequest(book(), B, CALL_A, A, 'Ann', ''), 'none');
});

test('the sender keeps the call key and the secret, and no friend code of the person asked', () => {
  const d = book();
  assert.ok(noteSentGroup(d, CALL_B, N('e')));
  assert.deepEqual(sentCallKeys(d), [CALL_B]);
  assert.deepEqual(sentHashes(d), [], 'not a server request');
  assert.equal(d.friends.length, 0);
  assert.ok(!JSON.stringify(d).includes(B), 'their friend code is nowhere in what was kept');
});

test('their answer over the friend network, with the secret, makes them a friend and only then is their code known', () => {
  const d = book();
  noteSentGroup(d, CALL_B, N('e'));
  // someone who does not know the secret cannot answer for them
  assert.equal(applyNonceAnswer(d, A, B, 'Bob', N('f')), 'none');
  assert.equal(d.friends.length, 0);
  assert.equal(applyNonceAnswer(d, A, B, 'Bob', N('e')), 'friend');
  assert.deepEqual(d.friends.map(f => [f.key, f.status]), [[B, 'friend']]);
  assert.equal(d.sent.length, 0, 'the secret is used up');
});

test('we asked each other at the same time: both become friends, nothing is left to accept', () => {
  const d = book();
  noteSentGroup(d, CALL_A, N('e'));
  assert.equal(applyGroupRequest(d, B, CALL_A, A, 'Ann', N('c')), 'friend');
  assert.deepEqual(d.friends.map(f => f.key), [A]);
  assert.equal(d.requests.length, 0); assert.equal(d.sent.length, 0);
});

test('the frame on the group link', () => {
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  assert.deepEqual(parseFriendReq(enc({ code: A, name: 'Ann\u0000', nonce: N('c') })), { code: A, name: 'Ann', nonce: N('c') });
  assert.equal(parseFriendReq(enc({ code: 'x', nonce: N('c') })), null);
  assert.equal(parseFriendReq(enc({ code: A, nonce: 'x' })), null);
  assert.equal(parseFriendReq(new Uint8Array([1, 2, 3])), null);
});

// ─── Three nodes on a local test network ──────────────────────────────────────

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

interface Peer { node: P2p; dht: Dht; name: string; friendKey: string; callKey: string; states: P2pState[]; now: () => P2pState }
async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const gstore = new GroupStore(path.join(dir, `${name}-groups`));
  await gstore.load();
  const p: Peer = { dht, name, friendKey: toHex(keyPair.publicKey), callKey: toHex(callPair.publicKey), states: [], now: () => p.states.at(-1)!, node: null as unknown as P2p };
  p.node = new P2p({ dht, keyPair, callKeyPair: callPair, store, name, retryMs: [200, 400], ringMs: 4000, groupGraceMs: 700, groupJoinMs: 8000, groupStore: gstore, onState: s => p.states.push(s), onAudio: () => {} });
  return p;
}
async function until(what: string, cond: () => boolean, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

test('Add friend from a group: the request goes over the group link, nothing of the other is learned until they accept', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); });

  // Ann is a friend of Bob and of Cy; Bob and Cy are not friends, but they are in Ann's group together
  for (const [x, y] of [[a, b], [a, c]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  await until('Bob has the group', () => b.now().groups.some(g => g.id === id));
  assert.equal(a.node.inviteSavedGroup(id, { friends: [c.friendKey] }), 1);
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  c.node.acceptGroup();
  await until('Bob knows Cy', () => !!b.now().groups[0]?.members.some(m => m.key === c.callKey));
  await until('Cy knows Bob', () => !!c.now().groups[0]?.members.some(m => m.key === b.callKey));
  a.node.leaveGroup(); b.node.leaveGroup(); c.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group && !c.now().group);
  await until('doors linked', () => !!b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online);

  // Nobody in the group knows another's friend code unless they are friends
  assert.equal(b.now().groups[0].members.find(m => m.key === c.callKey)?.friend, undefined);
  assert.equal(await b.node.requestGroupFriend(id, c.callKey), '');
  // The request reached Cy: it holds Bob's code (offered by Bob) and Bob's call key, and nothing is a friend yet
  await until('Cy has the request', () => c.now().requests.some(r => r.callKey === b.callKey));
  assert.equal(c.now().requests.find(r => r.callKey === b.callKey)!.key, b.friendKey);
  assert.equal(c.now().friends.some(f => f.key === b.friendKey), false);
  // Bob shows it as sent, and nowhere in what his computer holds or tells the page is Cy's friend code
  assert.deepEqual(b.now().sentCallKeys, [c.callKey]);
  assert.equal(b.now().friends.some(f => f.key === c.friendKey), false);
  assert.ok(!JSON.stringify(b.states.at(-1)).includes(c.friendKey), 'the state of the page has no friend code of Cy');
  assert.ok(!JSON.stringify((b.node as any).o.store.data).includes(c.friendKey), 'nor does the saved list');
  // A second one waits for the answer
  assert.match(await b.node.requestGroupFriend(id, c.callKey), /already sent/);

  // Cy accepts: Cy reaches Bob, and Bob learns Cy's code only now, through the answer that carries his secret
  await c.node.acceptRequest(b.friendKey);
  await until('Bob has Cy as a friend', () => b.now().friends.some(f => f.key === c.friendKey && f.status === 'friend'));
  await until('Cy has Bob as a friend', () => c.now().friends.some(f => f.key === b.friendKey && f.status === 'friend'));
  assert.deepEqual(b.now().sentCallKeys, [], 'the request is no longer open');
  await until('they see each other online', () => b.now().friends.find(f => f.key === c.friendKey)?.online === true);
  await until('the group knows Cy as a friend', () => b.now().groups[0].members.find(m => m.key === c.callKey)?.friend === c.friendKey);
  assert.match(await b.node.requestGroupFriend(id, c.callKey), /already your friend/);
});

test('Add friend from a group: someone who is not reachable gets a clear answer and no request is kept', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf2-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); });
  for (const [x, y] of [[a, b], [a, c]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  assert.equal(a.node.inviteSavedGroup(id, { friends: [c.friendKey] }), 1);
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  c.node.acceptGroup();
  await until('Bob knows Cy', () => !!b.now().groups[0]?.members.some(m => m.key === c.callKey));
  a.node.leaveGroup(); b.node.leaveGroup(); c.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group && !c.now().group);

  // Cy goes away; the request cannot be delivered (nobody says it arrived), so nothing is recorded as sent
  await c.node.stop();
  await c.dht.destroy();
  await until('Bob sees Cy gone', () => b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online === false, 60000);
  const said = await b.node.requestGroupFriend(id, c.callKey);
  assert.match(said, /not online/);
  assert.deepEqual(b.now().sentCallKeys, []);
  // A key that is no member of the group is refused, whatever it is
  assert.match(await b.node.requestGroupFriend(id, K('9')), /not online|could not be found/);
  assert.match(await b.node.requestGroupFriend(id, 'nonsense'), /could not be found/);
});
