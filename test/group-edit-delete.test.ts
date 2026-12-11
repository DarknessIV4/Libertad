// Editing and deleting a message of a saved group. An edit is signed again by its author, replaces the message everywhere, and an older copy that
// comes back through history sharing never replaces it. A delete is signed by the author, removes the message for everybody online at once and for the
// others when histories are compared (while both share), and leaves a deletion tag (not a message, so not counted in the limit) that keeps it from
// coming back. The pure parts first, then three nodes on a local test network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { signBytes, verifyBytes } from '../electron/group-core.ts';
import { GroupStore, setGroupHistory, setGroupShare, groupIdOf, newGroupSecret } from '../electron/group-store.ts';
import { idleDelete } from '../electron/group-hub.ts';
import { msgBytes, delBytes, parseGroupMsg, parseGroupDel, haveSum, sameSum, editsOf, parseHaveMsg, toHex, type GroupMsg } from '../src/core/group-wire.ts';
import type { P2pState, P2pGroupMessage } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

const K = (c: string) => c.repeat(64);
const mid = (n: number) => n.toString(16).padStart(16, '0');
const msg = (n: number, at: number, extra: Partial<GroupMsg> = {}): GroupMsg => ({ id: mid(n), author: K('a'), name: 'A', text: `m${n}`, at, sig: '0'.repeat(128), ...extra });
const GID = 'ab'.repeat(16);

test('an edited message is signed in its own layout, by its author only, exactly as sent', () => {
  const pair = DHT ? DHT.keyPair(new Uint8Array(32).fill(7)) : null;
  if (!pair) return;
  const author = toHex(pair.publicKey);
  const base = { id: mid(1), author, name: 'Ann', at: 1000, text: 'frist' };
  const edited = { ...base, text: 'first', edited: 2000 };
  assert.match(new TextDecoder().decode(msgBytes(GID, base)), /^libertad\/group\/chat\/v1\n/);
  assert.match(new TextDecoder().decode(msgBytes(GID, edited)), /^libertad\/group\/chat\/v3\n/);
  const sig = signBytes(pair.secretKey, msgBytes(GID, edited));
  assert.ok(verifyBytes(author, msgBytes(GID, edited), sig));
  // The text, the time of the edit and the group are all in the signature
  assert.ok(!verifyBytes(author, msgBytes(GID, { ...edited, text: 'other' }), sig));
  assert.ok(!verifyBytes(author, msgBytes(GID, { ...edited, edited: 3000 }), sig));
  assert.ok(!verifyBytes(author, msgBytes('cd'.repeat(16), edited), sig));
  // The old signature does not cover the new text, and the new one does not pass as an unedited message
  const old = signBytes(pair.secretKey, msgBytes(GID, base));
  assert.ok(!verifyBytes(author, msgBytes(GID, edited), old));
  assert.ok(!verifyBytes(author, msgBytes(GID, base), sig));
  // A picture is in the edited layout too
  const img = { h: 'ef'.repeat(32), mime: 'image/png' as const, n: 9 };
  assert.notDeepEqual(msgBytes(GID, { ...edited, img }), msgBytes(GID, { ...edited, img: { ...img, h: '11'.repeat(32) } }));
});

test('parsing: the time of an edit is a real time and not before the message', () => {
  const ok = { id: mid(1), author: K('a'), name: 'A', text: 'hi', at: 1000, edited: 2000, sig: '1'.repeat(128) };
  assert.equal(parseGroupMsg(ok)?.edited, 2000);
  assert.equal(parseGroupMsg({ ...ok, edited: undefined })?.edited, undefined);
  assert.equal(parseGroupMsg({ ...ok, edited: 500 }), null);
  assert.equal(parseGroupMsg({ ...ok, edited: -1 }), null);
  assert.equal(parseGroupMsg({ ...ok, edited: 'soon' }), null);
  // An edited picture message may lose its words; an edited message without a picture may not
  const pic = { ...ok, text: '', img: { h: 'ab'.repeat(32), mime: 'image/png', n: 5 } };
  assert.ok(parseGroupMsg(pic));
  assert.equal(parseGroupMsg({ ...ok, text: '' }), null);
});

test('history sharing knows an edit: the summary differs, and the ids come with the edit times', () => {
  const plain = [msg(1, 10), msg(2, 20)];
  const edited = [msg(1, 10, { edited: 99 }), msg(2, 20)];
  assert.ok(sameSum(haveSum(plain), haveSum([msg(2, 20), msg(1, 10)])));
  assert.ok(!sameSum(haveSum(plain), haveSum(edited)));
  assert.ok(!sameSum(haveSum(edited), haveSum([msg(1, 10, { edited: 100 }), msg(2, 20)])));
  assert.deepEqual(editsOf(edited), { [mid(1)]: 99 });
  const h = parseHaveMsg({ ids: [mid(1), mid(2)], ed: { [mid(1)]: 99, nope: 5, [mid(2)]: -3 } });
  assert.deepEqual(h?.ed, { [mid(1)]: 99 });
  // A frame from a device that does not know edits has none
  assert.equal(parseHaveMsg({ ids: [mid(1)] })?.ed, null);
});

test('the store: a newer edit replaces the message, an older or equal copy changes nothing', () => {
  const st = new GroupStore();
  st.add(GID, msg(1, 100));
  assert.ok(st.edit(GID, msg(1, 100, { text: 'v2', edited: 200 })));
  assert.equal(st.get(GID, mid(1))?.text, 'v2');
  // The original comes back from somebody's history: not taken, not a new message either
  assert.ok(!st.add(GID, msg(1, 100)));
  assert.ok(!st.edit(GID, msg(1, 100)));
  assert.equal(st.get(GID, mid(1))?.text, 'v2');
  // Same time or older edit: nothing. Newer: taken.
  assert.ok(!st.edit(GID, msg(1, 100, { text: 'same', edited: 200 })));
  assert.ok(!st.edit(GID, msg(1, 100, { text: 'older', edited: 150 })));
  assert.ok(st.edit(GID, msg(1, 100, { text: 'v3', edited: 300 })));
  assert.equal(st.get(GID, mid(1))?.text, 'v3');
  assert.equal(st.messages(GID).length, 1);
  // Not somebody else's message, not another time sent, not another picture, not one that is not held
  assert.ok(!st.edit(GID, msg(1, 100, { author: K('b'), edited: 400 })));
  assert.ok(!st.edit(GID, msg(1, 101, { edited: 400 })));
  assert.ok(!st.edit(GID, msg(1, 100, { edited: 400, img: { h: 'ab'.repeat(32), mime: 'image/png', n: 1 } })));
  assert.ok(!st.edit(GID, msg(2, 100, { edited: 400 })));
});

test('a deleted message leaves a tag, not a message: it is not counted in the limit and it does not come back', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'del-'));
  try {
    setGroupHistory(true, 3);
    const st = new GroupStore(dir);
    for (let i = 1; i <= 3; i++) st.add(GID, msg(i, i * 10));
    assert.ok(st.discard(GID, mid(2)));
    // Two messages are kept and the tag is not one of them: a third fits beside them without pushing the oldest out
    assert.deepEqual(st.messages(GID).map(m => m.id), [mid(1), mid(3)]);
    assert.ok(st.add(GID, msg(4, 40)));
    assert.deepEqual(st.messages(GID).map(m => m.id), [mid(1), mid(3), mid(4)]);
    // Others hand it back (history sharing): refused, and not edited back in either
    assert.ok(st.isDead(GID, mid(2)));
    assert.ok(!st.add(GID, msg(2, 20)));
    assert.ok(!st.edit(GID, msg(2, 20, { edited: 99 })));
    assert.equal(st.get(GID, mid(2)), undefined);
    // Nothing to delete twice, or to delete that is not held
    assert.ok(!st.discard(GID, mid(2)));
    assert.ok(!st.discard(GID, mid(9)));
    // The tag is on disk, apart from the messages (the next test loads it again)
    await new Promise(r => setTimeout(r, 600));
    assert.ok((await fs.readdir(dir)).includes(`${GID}.dead.json`));
  } finally { setGroupHistory(true, 500); await fs.rm(dir, { recursive: true, force: true }); }
});

test('deletion tags survive a restart, are not kept while history is off, and go with the group', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'del2-'));
  try {
    const secret = newGroupSecret(), id = groupIdOf(secret);
    const rec = { id, name: 'Crew', secret: toHex(secret), createdAt: 1, people: { members: [], gone: [] }, readAt: 0 };
    const st = new GroupStore(dir);
    st.put(rec);
    st.add(id, msg(1, 10)); st.add(id, msg(2, 20));
    assert.ok(st.discard(id, mid(1)));
    await new Promise(r => setTimeout(r, 600));
    const back = new GroupStore(dir); await back.load();
    assert.ok(back.isDead(id, mid(1)));
    assert.deepEqual(back.messages(id).map(m => m.id), [mid(2)]);
    assert.ok(!back.add(id, msg(1, 10)));
    // History off: nothing of the tags stays on disk; on again: they are written again
    setGroupHistory(false, 500);
    await new Promise(r => setTimeout(r, 300));
    assert.ok(!(await fs.readdir(dir)).includes(`${id}.dead.json`));
    assert.ok(st.isDead(id, mid(1)));
    setGroupHistory(true, 500);
    await new Promise(r => setTimeout(r, 300));
    assert.ok((await fs.readdir(dir)).includes(`${id}.dead.json`));
    // Leaving the group removes the tags with it
    await back.remove(id);
    assert.ok(!(await fs.readdir(dir)).includes(`${id}.dead.json`));
  } finally { setGroupHistory(true, 500); await fs.rm(dir, { recursive: true, force: true }); }
});

test('a deletion is signed by the author, for one message of one group, exactly as sent', () => {
  const pair = DHT ? DHT.keyPair(new Uint8Array(32).fill(9)) : null;
  if (!pair) return;
  const author = toHex(pair.publicKey);
  const d = { id: mid(1), author, at: 5000 };
  const sig = signBytes(pair.secretKey, delBytes(GID, d));
  assert.ok(verifyBytes(author, delBytes(GID, d), sig));
  assert.ok(!verifyBytes(author, delBytes('cd'.repeat(16), d), sig), 'not for another group');
  assert.ok(!verifyBytes(author, delBytes(GID, { ...d, id: mid(2) }), sig), 'not for another message');
  assert.ok(!verifyBytes(author, delBytes(GID, { ...d, at: 6000 }), sig));
  // A message signature is not a deletion signature
  assert.ok(!verifyBytes(author, delBytes(GID, d), signBytes(pair.secretKey, msgBytes(GID, { id: mid(1), author, name: 'A', at: 5000, text: 'x' }))));
  assert.ok(parseGroupDel({ ...d, sig }));
  assert.equal(parseGroupDel({ ...d, sig })?.history, false);
  assert.equal(parseGroupDel({ ...d, sig, h: true })?.history, true);
  assert.equal(parseGroupDel({ ...d, sig: 'zz' }), null);
  assert.equal(parseGroupDel({ ...d, id: 'x', sig }), null);
  assert.equal(parseGroupDel({ ...d, at: 0, sig }), null);
});

test('the store takes a deletion by the author, held or not, and refuses anybody else\'s', () => {
  const st = new GroupStore();
  const sig = 'b'.repeat(128);
  st.add(GID, msg(1, 10, { author: K('a') })); st.add(GID, msg(2, 20, { author: K('a') }));
  // Held: the message goes and the signed tag stays, to be handed on
  assert.ok(st.bury(GID, { id: mid(1), author: K('a'), at: 50, sig }));
  assert.deepEqual(st.messages(GID).map(m => m.id), [mid(2)]);
  assert.deepEqual(st.deletions(GID), [{ id: mid(1), author: K('a'), at: 50, sig }]);
  assert.ok(!st.bury(GID, { id: mid(1), author: K('a'), at: 50, sig }), 'nothing new the second time');
  // Somebody else's deletion of a message that is held does not take it
  assert.ok(!st.bury(GID, { id: mid(2), author: K('b'), at: 60, sig }));
  assert.deepEqual(st.messages(GID).map(m => m.id), [mid(2)]);
  // Not held (the deletion came before the message): the tag keeps it out when it comes, but only for its author
  assert.ok(st.bury(GID, { id: mid(7), author: K('a'), at: 70, sig }));
  assert.ok(!st.add(GID, msg(7, 5, { author: K('a') })));
  assert.ok(st.add(GID, msg(7, 5, { author: K('c') })), 'a tag of another author does not cover it');
  // A deletion without a signature (made offline) is kept here and not handed on, until a signed one comes
  assert.ok(st.discard(GID, mid(2), 80));
  assert.deepEqual(st.deletions(GID).map(d => d.id), [mid(7), mid(1)], 'newest first, and message 2 (unsigned) is not among them');
  assert.ok(st.isDead(GID, mid(2)));
  assert.ok(!st.isDead(GID, mid(9)));
});

test('deleting while offline works on what is on disk, and only for my own messages', () => {
  const st = new GroupStore();
  st.add(GID, msg(1, 10, { author: K('a') })); st.add(GID, msg(2, 20, { author: K('b') }));
  assert.ok(!idleDelete(st, GID, mid(2), K('a')));
  assert.ok(idleDelete(st, GID, mid(1), K('a')));
  assert.deepEqual(st.messages(GID).map(m => m.id), [mid(2)]);
  assert.ok(st.isDead(GID, mid(1)));
});

// ─── Nodes ────────────────────────────────────────────────────────────────────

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

test('edit and delete between members, an edit for one who was away, and a delete that stays deleted', { ...needDht, timeout: 180000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sg-ed-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); await fs.rm(dir, { recursive: true, force: true }); });

  // A group of three (Ann made it; Bob and Cy joined by accepting a call into it)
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

  const find = (p: Peer, text: string) => p.node.savedGroupMessages(id).find(m => m.text === text);

  // Ann writes; everyone has it
  assert.ok(a.node.sendSavedGroup(id, 'meet at 5'));
  await until('all have it', () => [b, c].every(p => !!find(p, 'meet at 5')));
  const original = a.node.savedGroupMessages(id)[0];
  assert.equal(original.edited, undefined);

  // Only the author edits: a member's attempt on somebody else's message is refused
  assert.ok(!b.node.editSavedGroupMessage(id, original.id, 'meet at 9'));
  assert.ok(!b.node.deleteSavedGroupMessage(id, original.id));
  assert.ok(!a.node.editSavedGroupMessage(id, original.id, '   '), 'a message needs words');
  assert.ok(!a.node.editSavedGroupMessage('f'.repeat(32), original.id, 'x'));
  assert.ok(!a.node.editSavedGroupMessage(id, 'nope', 'x'));

  // Cy goes away; Ann edits; Bob, who is there, has the new text at once, marked as edited, and the page was told
  await c.node.stop();
  await until('Bob sees Cy gone', () => b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online === false);
  const before = Date.now();
  assert.ok(a.node.editSavedGroupMessage(id, original.id, 'meet at 6'));
  const mine = a.node.savedGroupMessages(id).find(m => m.id === original.id)!;
  assert.equal(mine.text, 'meet at 6');
  assert.ok(mine.edited && mine.edited >= before && mine.at === original.at);
  await until('Bob has the edit', () => find(b, 'meet at 6')?.id === original.id);
  assert.equal(find(b, 'meet at 6')!.edited, mine.edited);
  assert.equal(find(b, 'meet at 5'), undefined, 'the old text is gone, not a second message');
  assert.equal(b.node.savedGroupMessages(id).length, 1);
  assert.ok(b.chat.some(x => x.m.id === original.id && x.m.text === 'meet at 6' && x.m.edited === mine.edited), 'the page is told');
  assert.equal(a.chat.filter(x => x.m.text === 'meet at 6').length, 1);
  // A second edit wins over the first; the same text again is a success that sends nothing
  assert.ok(a.node.editSavedGroupMessage(id, original.id, 'meet at 6'));
  assert.ok(a.node.editSavedGroupMessage(id, original.id, 'meet at 7'));
  await until('Bob has the second edit', () => find(b, 'meet at 7')?.id === original.id);
  assert.ok(find(b, 'meet at 7')!.edited! > mine.edited!);

  // Cy comes back still holding 'meet at 5'; history sharing brings him the edit, and his old copy does not take the edit back from Ann or Bob
  await c.node.start();
  await until('Cy has the edit', () => find(c, 'meet at 7')?.id === original.id, 40000);
  assert.equal(c.node.savedGroupMessages(id).length, 1);
  assert.equal(find(c, 'meet at 5'), undefined);
  await pause(1500);
  assert.equal(find(a, 'meet at 7')?.id, original.id);
  assert.equal(find(b, 'meet at 7')?.id, original.id);
  assert.equal(a.node.savedGroupMessages(id).length, 1);

  // Bob writes two messages and deletes one: it is gone for everybody who is online, at once, and the page of each is told
  assert.ok(b.node.sendSavedGroup(id, 'keep me'));
  assert.ok(b.node.sendSavedGroup(id, 'delete me'));
  assert.ok(b.node.sendSavedGroup(id, 'delete me later'));
  await until('all have all three', () => [a, c].every(p => !!find(p, 'keep me') && !!find(p, 'delete me') && !!find(p, 'delete me later')));
  const doomed = find(b, 'delete me')!;
  assert.ok(!a.node.deleteSavedGroupMessage(id, doomed.id), 'not Ann\'s to delete');
  assert.ok(b.node.deleteSavedGroupMessage(id, doomed.id));
  assert.equal(find(b, 'delete me'), undefined);
  assert.ok(find(b, 'keep me'));
  assert.ok(!b.node.deleteSavedGroupMessage(id, doomed.id), 'already gone');
  await until('gone for Ann and Cy', () => !find(a, 'delete me') && !find(c, 'delete me'));
  assert.ok(find(a, 'keep me') && find(c, 'keep me') && find(a, 'delete me later'), 'only that one');
  for (const p of [a, b, c]) assert.ok(p.gstore.isDead(id, doomed.id));
  assert.ok([a, c].every(p => p.chat.some(x => x.m.id === doomed.id && x.m.deleted === true)), 'the page is told');

  // Cy goes away; Bob deletes the next one; Cy comes back with Share history OFF: he keeps his copy, because he did not take part
  await c.node.stop();
  await until('Bob sees Cy gone', () => b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online === false);
  const later = find(b, 'delete me later')!;
  assert.ok(b.node.deleteSavedGroupMessage(id, later.id));
  await until('gone for Ann', () => !find(a, 'delete me later'));
  setGroupShare(false, true, true);
  await c.node.start();
  await until('Cy linked again', () => b.now().groups[0]?.members.find(m => m.key === c.callKey)?.online === true, 40000);
  await pause(2500);
  assert.ok(find(c, 'delete me later'), 'Cy does not share history: the deletion does not reach him');
  // Even a signed deletion handed to him as history is refused while he does not share (what he takes is up to him, not to the one who sends)
  const signed = b.gstore.deletions(id).find(d => d.id === later.id)!;
  const hubOfCy = (c.node as unknown as { hub: { live: Map<string, unknown>; onDel(g: unknown, l: unknown, p: Uint8Array): void } }).hub;
  hubOfCy.onDel(hubOfCy.live.get(id), {}, new TextEncoder().encode(JSON.stringify({ ...signed, h: true })));
  assert.ok(find(c, 'delete me later'), 'a deletion as history is not taken while sharing is off');
  assert.ok(!c.gstore.isDead(id, later.id));
  // Share history on again (he, and so Bob and Ann): histories are compared, and the deletion reaches him
  setGroupShare(true, true, true);
  c.node.savedGroupShareChanged(); b.node.savedGroupShareChanged();
  await until('Cy lost it', () => !find(c, 'delete me later'), 40000);
  assert.ok(c.gstore.isDead(id, later.id));
  assert.ok(find(c, 'keep me') && find(c, 'meet at 7'));

  // Control: take another message out of Bob's store without a tag, as if he had never had it; comparing histories brings it back to him, but
  // not the deleted ones, which everybody holds a tag of and nobody sends
  const keepIdx = b.gstore.messages(id).findIndex(m => m.text === 'keep me');
  b.gstore.messages(id).splice(keepIdx, 1);
  assert.equal(find(b, 'keep me'), undefined);
  b.node.savedGroupShareChanged();
  await until('the control message is shared back to Bob', () => !!find(b, 'keep me'), 30000);
  await pause(1500);
  assert.equal(find(b, 'delete me'), undefined, 'the deleted message was not shared back');
  assert.equal(find(b, 'delete me later'), undefined);
  assert.equal(find(b, 'meet at 7')?.id, original.id, 'and the edited one is as edited as it was');
});
