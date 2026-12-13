// The group's own Call and Chat as channels, on two nodes of a local test network: they are renamed, rearranged and removed like the others, what was
// written in a removed Chat goes from every computer, and what is sent or called afterwards lands in the channel that is left. Skipped without hyperdht.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { GroupStore } from '../electron/group-store.ts';
import { toHex } from '../src/core/group-wire.ts';
import { signBytes } from '../electron/group-core.ts';
import { HOME_TEXT, HOME_VOICE } from '../src/core/group-roles.ts';
import type { P2pState } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

interface Peer { sign: (b: Uint8Array) => string; node: P2p; dht: Dht; name: string; friendKey: string; callKey: string; states: P2pState[]; now: () => P2pState }
async function peer(bootstrap: unknown, name: string, dir: string): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const gstore = new GroupStore(path.join(dir, `${name}-groups`));
  await gstore.load();
  const p: Peer = { sign: b => signBytes(callPair.secretKey, b), dht, name, friendKey: toHex(keyPair.publicKey), callKey: toHex(callPair.publicKey), states: [], now: () => p.states.at(-1)!, node: null as unknown as P2p };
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

test('the group\'s own Call and Chat: renamed, rearranged and removed through the group\'s rules, with the messages and calls going to what is left', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghome-'));
  const net = await createTestnet(4);
  const [a, b] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir)];
  for (const p of [a, b]) await p.node.start();
  t.after(async () => { for (const p of [a, b]) await p.node.stop().catch(() => {}); for (const p of [a, b]) await p.dht.destroy().catch(() => {}); await net.destroy(); });

  await a.node.addFriend(b.friendKey); await b.node.addFriend(a.friendKey);
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 1);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  await until('everyone knows everyone', () => [a, b].every(p => p.now().groups[0]?.members.length === 2));
  a.node.leaveGroup(); b.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group);
  await until('doors linked', () => [a, b].every(p => p.now().groups[0].members.filter(m => !m.self).every(m => m.online)));
  await until('the owner is known', () => b.now().groups[0].roles?.owner === a.callKey);

  // They are there from the start, under the names they always had
  assert.deepEqual(a.now().groups[0].roles!.home, { voice: { name: 'Call', gone: false }, text: { name: 'Chat', gone: false } });
  assert.deepEqual(a.now().groups[0].roles!.order, [HOME_VOICE, HOME_TEXT]);

  // The last of a kind can not be removed; renaming is a power of its own
  assert.match(await a.node.groupRoles(id, { t: 'delChannel', id: HOME_TEXT }), /at least one chat channel/);
  assert.match(await a.node.groupRoles(id, { t: 'delChannel', id: HOME_VOICE }), /at least one voice channel/);
  assert.match(await b.node.groupRoles(id, { t: 'renameChannel', id: HOME_TEXT, name: 'Nope' }), /not allowed to rename or delete/);
  assert.equal(await a.node.groupRoles(id, { t: 'renameChannel', id: HOME_TEXT, name: 'General' }), '');
  assert.equal(await a.node.groupRoles(id, { t: 'renameChannel', id: HOME_VOICE, name: 'Lounge' }), '');
  await until('Bob sees the new names', () => b.now().groups[0].roles?.home.text.name === 'General' && b.now().groups[0].roles?.home.voice.name === 'Lounge');

  // A message in the renamed Chat still carries no channel, and a call in the renamed Call none either
  assert.equal(a.node.useGroupChannel(id, 'text', ''), true);
  assert.equal(a.node.sendSavedGroup(id, 'in general'), true);
  await until('Bob has it', () => b.node.savedGroupMessages(id).some(m => m.text === 'in general'));
  assert.equal(b.node.savedGroupMessages(id).find(m => m.text === 'in general')?.ch, undefined);

  // Rearranging: the Chat goes before the Call
  assert.equal(await a.node.groupRoles(id, { t: 'orderChannels', ids: [HOME_TEXT, HOME_VOICE] }), '');
  await until('Bob sees the order', () => b.now().groups[0].roles?.order.join() === [HOME_TEXT, HOME_VOICE].join());

  // With another chat channel there, the group's own Chat can go; what was written in it goes from every computer
  assert.equal(await a.node.groupRoles(id, { t: 'channel', name: 'Games', kind: 'text' }), '');
  await until('Bob sees Games', () => b.now().groups[0].roles?.channels.some(c => c.name === 'Games') === true);
  const games = a.now().groups[0].roles!.channels[0].id;
  assert.equal(await a.node.groupRoles(id, { t: 'delChannel', id: HOME_TEXT }), '');
  await until('Bob has no Chat', () => b.now().groups[0].roles?.home.text.gone === true);
  await until('its messages are gone', () => [a, b].every(p => p.node.savedGroupMessages(id).every(m => m.text !== 'in general')));
  assert.equal(a.now().groups[0].roles!.order.includes(HOME_TEXT), false);
  // It can not be made again, and Games is the last chat now
  assert.match(await a.node.groupRoles(id, { t: 'renameChannel', id: HOME_TEXT, name: 'Back' }), /gone/);
  assert.match(await a.node.groupRoles(id, { t: 'delChannel', id: games }), /at least one chat channel/);

  // What was meant for the group's own Chat lands in the channel that is left
  assert.equal(a.node.useGroupChannel(id, 'text', ''), true);
  assert.equal(a.node.sendSavedGroup(id, 'after'), true);
  await until('Bob has it in Games', () => b.node.savedGroupMessages(id).find(m => m.text === 'after')?.ch === games);

  // The Call: with another voice channel there it can go, and a call asked for in it starts in the channel that is left
  assert.equal(await a.node.groupRoles(id, { t: 'channel', name: 'Music', kind: 'voice' }), '');
  await until('Bob sees Music', () => b.now().groups[0].roles?.channels.some(c => c.name === 'Music') === true);
  const music = a.now().groups[0].roles!.channels.find(c => c.name === 'Music')!.id;
  assert.equal(await a.node.groupRoles(id, { t: 'delChannel', id: HOME_VOICE }), '');
  await until('Bob has no Call', () => b.now().groups[0].roles?.home.voice.gone === true);
  assert.equal(a.node.useGroupChannel(id, 'voice', ''), true);
  let started = false;
  await until('a call starts', () => { void a.node.callSavedGroup(id, false).then(ok => { started ||= ok; }); return started; });
  await until('Bob sees the call in Music', () => b.now().groups[0].calls?.some(c => c.ch === music) === true);
  assert.equal(a.now().group?.channel, music);
});
