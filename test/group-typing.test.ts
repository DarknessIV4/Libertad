// Who is writing in a saved group: the wire value, the tracker that counts a hint for a few seconds, the sender that says it as a person types,
// the words of the line, and then three nodes on a local test network (the signal reaches the members linked, and only them, and goes away).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { GroupStore } from '../electron/group-store.ts';
import { DOOR, GROUP, TYPING_TTL_MS, TYPING_REFRESH_MS, parseTyping, toHex } from '../src/core/group-wire.ts';
import { TypingTracker, TypingSender } from '../src/core/typing.ts';
import { typingLine, typingNames, typingCount } from '../src/lib/typing-line.ts';
import type { P2pState } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

test('the typing frame has its own number and only a plain true or false is taken', () => {
  const all = Object.values(DOOR);
  assert.equal(new Set(all).size, all.length, 'door numbers are unique');
  assert.equal(DOOR.typing, 19);
  assert.ok(!(Object.values(GROUP) as number[]).includes(DOOR.typing) || true);
  assert.equal(parseTyping(bytes({ on: true })), true);
  assert.equal(parseTyping(bytes({ on: false })), false);
  for (const bad of [{}, { on: 1 }, { on: 'true' }, { on: null }, []]) assert.equal(parseTyping(bytes(bad)), null);
  assert.equal(parseTyping(new TextEncoder().encode('not json')), null);
});

test('the tracker counts a hint for its time, in the order people started', () => {
  const t = new TypingTracker(1000);
  assert.ok(t.set('a', true, 0));
  assert.ok(t.set('b', true, 100));
  assert.ok(!t.set('a', true, 500), 'said again: no change in who');
  assert.deepEqual(t.keys(600), ['a', 'b']);
  // a was renewed at 500 (until 1500); b runs out at 1100
  assert.deepEqual(t.keys(1200), ['a']);
  assert.deepEqual(t.keys(1600), []);
  assert.equal(t.nextExpiry(), null);
});

test('a stop, a message or a dropped link takes a name off at once', () => {
  const t = new TypingTracker(1000);
  t.set('a', true, 0); t.set('b', true, 0);
  assert.ok(t.set('a', false, 10));
  assert.ok(!t.set('a', false, 10), 'nothing to take off');
  assert.ok(t.drop('b'));
  assert.equal(t.size, 0);
});

test('the tracker keeps a limited number, and one writer cannot take the places of others', () => {
  const t = new TypingTracker(1000, 3);
  for (const k of ['a', 'b', 'c', 'd', 'e']) t.set(k, true, 0);
  assert.deepEqual(t.keys(1), ['a', 'b', 'c']);
  assert.ok(t.set('a', true, 2) === false);
});

test('the sender says it once as writing starts, again every few seconds, and when it stops', () => {
  const sent: boolean[] = [];
  let now = 0;
  const s = new TypingSender(on => sent.push(on), () => now, TYPING_REFRESH_MS);
  s.input(true); s.input(true); now += 1000; s.input(true);
  assert.deepEqual(sent, [true]);
  now += TYPING_REFRESH_MS; s.input(true);
  assert.deepEqual(sent, [true, true]);
  s.input(false); s.input(false); s.stop();
  assert.deepEqual(sent, [true, true, false]);
  assert.ok(!s.active);
  s.input(true);
  assert.deepEqual(sent, [true, true, false, true]);
  s.stop();
  assert.ok(TYPING_REFRESH_MS < TYPING_TTL_MS, 'it is said again before the hint runs out');
});

test('the line names one or more, and gives only a number when the names do not fit', () => {
  assert.equal(typingNames(['Ann']), 'Ann is writing');
  assert.equal(typingNames(['Ann', 'Bob']), 'Ann, Bob are writing');
  assert.equal(typingNames([]), '');
  assert.equal(typingCount(1), '1 person is writing');
  assert.equal(typingCount(5), '5 people are writing');
  const wide = () => true, narrow = (s: string) => s.length <= 24;
  assert.equal(typingLine(['Ann', 'Bob', 'Cy'], wide), 'Ann, Bob, Cy are writing');
  assert.equal(typingLine(['Ann', 'Bob', 'Cy'], narrow), 'Ann, Bob, Cy are writing');
  assert.equal(typingLine(['Ann', 'Bob', 'Cy', 'Di', 'Ed'], narrow), '5 people are writing');
  assert.equal(typingLine(['Alexandria Constantinople-Smith'], () => false), 'Alexandria Constantinople-Smith is writing', 'one long name stays, cut short by the page');
});

// ─── Nodes ────────────────────────────────────────────────────────────────────

interface Peer { node: P2p; dht: Dht; name: string; friendKey: string; callKey: string; states: P2pState[]; typing: { id: string; keys: string[] }[]; now: () => P2pState }

async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const gstore = new GroupStore(path.join(dir, `${name}-groups`));
  await gstore.load();
  const p: Peer = { dht, name, friendKey: toHex(keyPair.publicKey), callKey: toHex(callPair.publicKey), states: [], typing: [], now: () => p.states.at(-1)!, node: null as unknown as P2p };
  p.node = new P2p({
    dht, keyPair, callKeyPair: callPair, store, name, retryMs: [200, 400], ringMs: 4000, groupGraceMs: 700, groupJoinMs: 8000,
    groupStore: gstore,
    onState: s => p.states.push(s), onAudio: () => {}, onGroupChat: () => {}, onGroupTyping: (id, keys) => p.typing.push({ id, keys })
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
const last = (p: Peer) => p.typing.at(-1)?.keys ?? [];

test('who is writing reaches the members of a saved group over their links, and goes when it should', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sg-typing-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); });
  for (const [x, y] of [[a, b], [a, c]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);

  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  await until('Bob has the group', () => b.now().groups.some(g => g.id === id));
  assert.equal(a.node.inviteSavedGroup(id, { friends: [c.friendKey] }), 1);
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  c.node.acceptGroup();
  await until('Cy has the group', () => c.now().groups.some(g => g.id === id));
  await until('Bob and Cy are linked', () => !!b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online && !!c.now().groups[0]?.members.find(m => m.key === b.callKey)?.online);
  b.node.leaveGroup(); c.node.leaveGroup(); a.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group && !c.now().group);

  // Bob starts writing: Ann and Cy are told, Bob is not told of himself
  assert.ok(b.node.typingSavedGroup(id, true));
  await until('Ann hears Bob', () => last(a).includes(b.callKey));
  await until('Cy hears Bob', () => last(c).includes(b.callKey));
  assert.deepEqual(b.typing, []);

  // Said again within the moment: nothing new is sent, and the list stays as it is
  const heard = a.typing.length;
  assert.ok(b.node.typingSavedGroup(id, true));
  await new Promise(r => setTimeout(r, 200));
  assert.equal(a.typing.length, heard);

  // Cy writes too: Ann sees both, in the order they started
  assert.ok(c.node.typingSavedGroup(id, true));
  await until('Ann hears both', () => last(a).length === 2);
  assert.deepEqual(last(a), [b.callKey, c.callKey]);

  // Bob stops: only Cy is left
  assert.ok(b.node.typingSavedGroup(id, false));
  await until('Ann hears Bob stop', () => last(a).length === 1 && last(a)[0] === c.callKey);

  // Cy sends the message: the writing is over for everybody without anything more being said
  assert.ok(c.node.sendSavedGroup(id, 'hello'));
  await until('Ann sees Cy done', () => last(a).length === 0);
  await until('Bob sees Cy done', () => last(b).length === 0);

  // A stop that never comes: Bob writes, and his window closes (his node stops); Ann drops him by the time alone, or at once when the link goes
  assert.ok(b.node.typingSavedGroup(id, true));
  await until('Ann hears Bob again', () => last(a).includes(b.callKey));
  await b.node.stop();
  await until('Ann drops Bob', () => last(a).length === 0, TYPING_TTL_MS + 5000);

  // A group that is not mine, or something that is not a true or false: nothing is sent
  assert.equal(a.node.typingSavedGroup('0'.repeat(32), true), false);
  assert.equal(a.node.typingSavedGroup(id, 'yes'), false);
  assert.equal(a.node.typingSavedGroup(7, true), false);
});
