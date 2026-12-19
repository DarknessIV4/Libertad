// Polls between members of a saved group, on a local test network: a poll reaches everybody, a vote reaches everybody, a changed or taken-back vote
// replaces the old one (one vote per member and poll), votes are not messages of the chat (no unread), a poll that has ended takes no more votes, and a
// member who was away gets the poll and the newest votes when histories are compared. The pure parts are in group-polls.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { GroupStore, setGroupShare } from '../electron/group-store.ts';
import { toHex, tallyPoll } from '../src/core/group-wire.ts';
import type { P2pState, P2pGroupMessage } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

interface Peer { node: P2p; dht: Dht; name: string; friendKey: string; callKey: string; states: P2pState[]; chat: { id: string; m: P2pGroupMessage }[]; now: () => P2pState; gstore: GroupStore }

async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const gstore = new GroupStore(path.join(dir, `${name}-groups`));
  await gstore.load();
  const p: Peer = { dht, name, gstore, friendKey: toHex(keyPair.publicKey), callKey: toHex(callPair.publicKey), states: [], chat: [], now: () => p.states.at(-1)!, node: null as unknown as P2p };
  p.node = new P2p({
    dht, keyPair, callKeyPair: callPair, store, name, retryMs: [200, 400], ringMs: 4000, groupGraceMs: 700, groupJoinMs: 8000,
    groupStore: gstore,
    onState: s => p.states.push(s), onAudio: () => {}, onGroupChat: (id, m) => p.chat.push({ id, m })
  });
  return p;
}

async function until(what: string, cond: () => boolean, ms = 25000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

test('a poll and the votes in it go to every member, and a vote can be changed and taken back', { ...needDht, timeout: 180000 }, async t => {
  setGroupShare(true, true, true);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sg-poll-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); await fs.rm(dir, { recursive: true, force: true }); });

  for (const [x, y] of [[a, b], [a, c]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  assert.ok(b.node.acceptGroup());
  await until('Bob has the group', () => b.now().groups.some(g => g.id === id));
  await until('in the call', () => b.now().group?.state === 'active');
  assert.equal(a.node.inviteSavedGroup(id, { friends: [c.friendKey] }), 1);
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  assert.ok(c.node.acceptGroup());
  await until('Cy has the group', () => c.now().groups.some(g => g.id === id));
  await until('all know each other', () => [a, b, c].every(p => p.now().groups[0]?.members.length === 3));
  b.node.leaveGroup(); c.node.leaveGroup(); a.node.leaveGroup();
  await until('call over', () => [a, b, c].every(p => !p.now().group));
  await until('doors linked', () => [a, b, c].every(p => p.now().groups[0]?.members.filter(m => !m.self).every(m => m.online)));

  const polls = (p: Peer) => p.node.savedGroupMessages(id).filter(m => m.poll);
  const votesIn = (p: Peer, pollId: string) => p.node.savedGroupMessages(id).filter(m => m.vote && m.re === pollId);
  const votedBy = (p: Peer, pollId: string, who: Peer) => votesIn(p, pollId).find(m => m.author === who.callKey)?.vote;

  // A poll needs a question and two to twelve different answers; an end time has to be ahead
  assert.ok(!a.node.sendSavedGroupPoll(id, 'Dinner?', ['Only one'], false, false));
  assert.ok(!a.node.sendSavedGroupPoll(id, 'Dinner?', ['Same', 'Same'], false, false));
  assert.ok(!a.node.sendSavedGroupPoll(id, '   ', ['A', 'B'], false, false));
  assert.ok(!a.node.sendSavedGroupPoll(id, 'Dinner?', ['A', 'B'], false, false, Date.now() - 1000));
  assert.ok(!a.node.sendSavedGroupPoll(id, 'Dinner?', ['A', 'B'], false, false, Date.now() + 400 * 86400000));
  assert.ok(!a.node.sendSavedGroupPoll('f'.repeat(32), 'Dinner?', ['A', 'B'], false, false));
  assert.equal(polls(a).length, 0);

  // Ann asks; everybody has the poll as she made it
  assert.ok(a.node.sendSavedGroupPoll(id, 'Dinner?', ['Pizza', 'Sushi', 'Tacos'], false, true));
  await until('all have the poll', () => [b, c].every(p => polls(p).length === 1));
  const poll = polls(a)[0];
  assert.deepEqual(poll.poll, { opts: ['Pizza', 'Sushi', 'Tacos'], multi: false, hide: true });
  assert.equal(poll.text, 'Dinner?');
  assert.deepEqual(polls(b)[0].poll, poll.poll);
  // A poll is not edited
  assert.ok(!a.node.editSavedGroupMessage(id, poll.id, 'Lunch?'));

  // Votes: Bob picks Sushi, Cy Pizza; Ann lists two in a poll of one answer and the first counts
  assert.ok(b.node.voteSavedGroup(id, poll.id, [1]));
  assert.ok(c.node.voteSavedGroup(id, poll.id, [0]));
  assert.ok(a.node.voteSavedGroup(id, poll.id, [2, 1]));
  await until('every vote everywhere', () => [a, b, c].every(p => votesIn(p, poll.id).length === 3));
  for (const p of [a, b, c]) {
    assert.deepEqual(votedBy(p, poll.id, a), [2]);
    assert.deepEqual(votedBy(p, poll.id, b), [1]);
    assert.deepEqual(votedBy(p, poll.id, c), [0]);
    const tally = tallyPoll(poll.poll!, votesIn(p, poll.id));
    assert.deepEqual(tally.counts, [1, 1, 1]);
    assert.equal(tally.total, 3);
  }
  assert.ok(a.chat.some(x => x.m.vote && x.m.author === b.callKey), 'the page is told of a vote');
  // A vote is not a message to read: nothing unread for the author of the poll, and the group's last message time is the poll\'s
  assert.equal(a.now().groups[0].unread, 0);

  // Bob changes his mind: the same vote, edited, in place (still three votes), and it is the new one everywhere
  assert.ok(b.node.voteSavedGroup(id, poll.id, [0]));
  await until('Bob\'s new vote everywhere', () => [a, c].every(p => votedBy(p, poll.id, b)?.join() === '0'));
  for (const p of [a, b, c]) assert.equal(votesIn(p, poll.id).length, 3, 'one vote per member');
  assert.ok(votesIn(a, poll.id).find(m => m.author === b.callKey)!.edited, 'it is an edit of his first vote');
  assert.deepEqual(tallyPoll(poll.poll!, votesIn(a, poll.id)).counts, [2, 0, 1]);
  // The same vote again sends nothing and is a success; a vote for an answer that is not there is a vote for nothing
  assert.ok(b.node.voteSavedGroup(id, poll.id, [0]));
  assert.ok(b.node.voteSavedGroup(id, poll.id, [9, 0, 0]));
  assert.deepEqual(votedBy(b, poll.id, b), [0]);

  // A vote taken back stays as a vote for nothing
  assert.ok(c.node.voteSavedGroup(id, poll.id, []));
  await until('Cy\'s vote taken back everywhere', () => [a, b].every(p => votedBy(p, poll.id, c)?.length === 0));
  assert.deepEqual(tallyPoll(poll.poll!, votesIn(b, poll.id)).counts, [1, 0, 1]);
  assert.equal(tallyPoll(poll.poll!, votesIn(b, poll.id)).total, 2);

  // Nothing to vote on that is not a poll, or not held
  assert.ok(!b.node.voteSavedGroup(id, 'nope', [0]));
  assert.ok(!b.node.voteSavedGroup(id, votesIn(b, poll.id)[0].id, [0]), 'a vote is not a poll');
  assert.ok(!b.node.voteSavedGroup('f'.repeat(32), poll.id, [0]));
  assert.ok(!b.node.voteSavedGroup(id, poll.id, 'sushi'));

  // Cy goes away; Bob votes again; Cy comes back holding Bob\'s old vote: comparing histories brings him the new one
  await c.node.stop();
  await until('Bob sees Cy gone', () => b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online === false);
  assert.ok(b.node.voteSavedGroup(id, poll.id, [2]));
  await until('Ann has it', () => votedBy(a, poll.id, b)?.join() === '2');
  await c.node.start();
  await until('Cy has Bob\'s newest vote', () => votedBy(c, poll.id, b)?.join() === '2', 40000);
  assert.equal(votesIn(c, poll.id).length, 3);
  await pause(1500);
  assert.equal(votedBy(a, poll.id, b)?.join(), '2', 'his old copy did not take it back');

  // A poll of many answers takes them all; a poll that has ended takes no more votes
  assert.ok(a.node.sendSavedGroupPoll(id, 'Toppings?', ['Cheese', 'Ham', 'Olives'], true, false, Date.now() + 3000));
  await until('Bob has the second poll', () => polls(b).length === 2);
  const toppings = polls(b).find(m => m.text === 'Toppings?')!;
  assert.equal(toppings.poll!.end! > Date.now(), true);
  assert.ok(b.node.voteSavedGroup(id, toppings.id, [0, 2]));
  await until('Ann has Bob\'s two answers', () => votedBy(a, toppings.id, b)?.join() === '0,2');
  await pause(3300);
  assert.ok(!b.node.voteSavedGroup(id, toppings.id, [1]), 'the poll has ended');
  assert.ok(!c.node.voteSavedGroup(id, toppings.id, [1]), 'for everybody');
  assert.equal(votedBy(a, toppings.id, c), undefined);
  assert.deepEqual(tallyPoll(toppings.poll!, votesIn(a, toppings.id)).counts, [1, 0, 1]);

  // The author deletes the poll: it is gone from everybody (the votes are not messages of the chat and are no longer shown with anything)
  assert.ok(a.node.deleteSavedGroupMessage(id, poll.id));
  await until('the poll is gone', () => [b, c].every(p => !polls(p).some(m => m.id === poll.id)));
});
