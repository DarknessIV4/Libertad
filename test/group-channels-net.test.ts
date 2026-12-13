// Roles in a group, on three nodes of a local test network: the owner makes a role and gives it to a member, who may then do what it allows
// (mute a person in the call, take them out of it) and nothing else; the owner bans, and the banned person is out. Skipped without hyperdht.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { GroupStore } from '../electron/group-store.ts';
import { toHex, DOOR } from '../src/core/group-wire.ts';
import { signBytes } from '../electron/group-core.ts';
import { signEntry, type RoleBody, type RoleEntry } from '../src/core/group-roles.ts';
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

test('channels: the right to add them is a role power, and chat and voice channels keep to themselves', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gch-'));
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

  // Only the owner may add a channel at first; Bob is told why not
  assert.match(await b.node.groupRoles(id, { t: 'channel', name: 'Nope', kind: 'text' }), /not allowed to create channels/);
  assert.equal(await a.node.groupRoles(id, { t: 'channel', name: 'Games', kind: 'text' }), '');
  await until('Bob sees the chat channel', () => b.now().groups[0].roles?.channels.some(c => c.name === 'Games' && c.kind === 'text') === true);
  const games = a.now().groups[0].roles!.channels[0].id;

  // A role with "createChannels" lets Bob add a voice channel
  assert.equal(await a.node.groupRoles(id, { t: 'role', name: 'Builder', color: '#00ff00', perms: ['createChannels'] }), '');
  const roleId = a.now().groups[0].roles!.roles.find(r => r.name === 'Builder')!.id;
  assert.equal(await a.node.groupRoles(id, { t: 'assign', member: b.callKey, roles: [roleId] }), '');
  await until('Bob may create channels', () => b.now().groups[0].roles?.me.perms.includes('createChannels') === true);
  assert.equal(await b.node.groupRoles(id, { t: 'channel', name: 'Music', kind: 'voice' }), '');
  await until('Ann sees the voice channel', () => a.now().groups[0].roles?.channels.some(c => c.name === 'Music' && c.kind === 'voice') === true);
  const music = a.now().groups[0].roles!.channels.find(c => c.name === 'Music')!.id;

  // A message goes to the chat channel the sender is in; the group's own Chat keeps the others
  assert.equal(a.node.useGroupChannel(id, 'text', games), true);
  assert.equal(a.node.sendSavedGroup(id, 'in games'), true);
  assert.equal(a.node.useGroupChannel(id, 'text', ''), true);
  assert.equal(a.node.sendSavedGroup(id, 'in chat'), true);
  await until('Bob has both', () => b.node.savedGroupMessages(id).length === 2);
  const got = b.node.savedGroupMessages(id);
  assert.equal(got.find(m => m.text === 'in games')?.ch, games);
  assert.equal(got.find(m => m.text === 'in chat')?.ch, undefined);
  // A voice channel is not a chat channel: it is not taken as one
  assert.equal(a.node.useGroupChannel(id, 'text', music), true);
  assert.equal(a.node.sendSavedGroup(id, 'not in music'), true);
  await until('Bob has the third', () => b.node.savedGroupMessages(id).some(m => m.text === 'not in music'));
  assert.equal(b.node.savedGroupMessages(id).find(m => m.text === 'not in music')?.ch, undefined);

  // A call in the voice channel is shown as that channel's, and joining it lands in that channel
  assert.equal(a.node.useGroupChannel(id, 'voice', music), true);
  let started = false;
  await until('a call starts in Music', () => { void a.node.callSavedGroup(id, false).then(ok => { started ||= ok; }); return started; });
  await until('Bob sees the call in Music', () => b.now().groups[0].calls?.some(c => c.ch === music) === true);
  assert.equal(a.now().group?.channel, music);
  assert.equal(b.now().groups[0].calls!.some(c => !c.ch), false);
  assert.equal(b.node.useGroupChannel(id, 'voice', music), true);
  assert.equal(b.node.joinSavedGroup(id), true);
  await until('Bob is in it', () => b.now().group?.state === 'active' && b.now().group?.channel === music);

  // Rename and delete are a power of their own
  assert.match(await b.node.groupRoles(id, { t: 'renameChannel', id: games, name: 'Arcade' }), /not allowed to rename or delete/);
  assert.equal(await a.node.groupRoles(id, { t: 'renameChannel', id: games, name: 'Arcade' }), '');
  await until('Bob sees the new name', () => b.now().groups[0].roles?.channels.some(c => c.id === games && c.name === 'Arcade') === true);
  assert.match(await a.node.groupRoles(id, { t: 'renameChannel', id: 'deadbeef', name: 'x' }), /gone/);

  // Deleting a channel takes what was written in it from every computer, and what comes later from anyone is not taken
  a.node.leaveGroup(); b.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group);
  assert.equal(await a.node.groupRoles(id, { t: 'delChannel', id: games }), '');
  await until('Bob has no Arcade', () => b.now().groups[0].roles?.channels.every(c => c.id !== games) === true);
  await until('its messages are gone', () => [a, b].every(p => p.node.savedGroupMessages(id).every(m => m.ch !== games)));
  assert.equal(a.node.savedGroupMessages(id).some(m => m.text === 'in chat'), true);

  // A chat channel made for a voice channel hangs under it; one for each voice channel
  assert.equal(await a.node.groupRoles(id, { t: 'channel', name: 'Talk', kind: 'text', parent: music }), '');
  await until('Bob sees Talk under Music', () => b.now().groups[0].roles?.channels.some(c => c.name === 'Talk' && c.parent === music) === true);
  assert.match(await a.node.groupRoles(id, { t: 'channel', name: 'Talk 2', kind: 'text', parent: music }), /has its chat already/);
  assert.match(await a.node.groupRoles(id, { t: 'channel', name: 'Nope', kind: 'voice', parent: music }), /Only a chat channel/);
  const talk = a.now().groups[0].roles!.channels.find(c => c.name === 'Talk')!.id;
  // Writing there is writing in that chat
  assert.equal(a.node.useGroupChannel(id, 'text', talk), true);
  assert.equal(a.node.sendSavedGroup(id, 'in talk'), true);
  await until('Bob has it in Talk', () => b.node.savedGroupMessages(id).find(m => m.text === 'in talk')?.ch === talk);

  // Rearranging is part of "edit channels": Bob may not, Ann may, and everyone sees the new order
  assert.equal(await a.node.groupRoles(id, { t: 'channel', name: 'Zed', kind: 'voice' }), '');
  await until('Bob sees Zed', () => b.now().groups[0].roles?.channels.some(c => c.name === 'Zed') === true);
  const zed = a.now().groups[0].roles!.channels.find(c => c.name === 'Zed')!.id;
  assert.match(await b.node.groupRoles(id, { t: 'orderChannels', ids: [zed, music, talk] }), /not allowed to rearrange/);
  assert.equal(await a.node.groupRoles(id, { t: 'orderChannels', ids: [zed, music, talk] }), '');
  await until('Bob sees the order', () => b.now().groups[0].roles?.channels.map(c => c.name).join() === 'Zed,Music,Talk');

  // A late joiner is told the latest: the channels as they are now, not as they were made
  const c = await peer(net.bootstrap, 'Cy', dir);
  await c.node.start();
  t.after(async () => { await c.node.stop().catch(() => {}); await c.dht.destroy().catch(() => {}); });
  await a.node.addFriend(c.friendKey); await c.node.addFriend(a.friendKey);
  await until('Cy is a friend', () => a.now().friends.filter(f => f.online).length === 2);
  let again = false;
  await until('a call starts again', () => { void a.node.callSavedGroup(id, false).then(ok => { again ||= ok; }); return again; });
  assert.equal(a.node.inviteSavedGroup(id, { friends: [c.friendKey] }), 1);
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  c.node.acceptGroup();
  await until('Cy has the latest channels', () => c.now().groups[0]?.roles?.channels.map(x => x.name).join() === 'Zed,Music,Talk');
});
