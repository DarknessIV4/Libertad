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

test('roles: the owner gives a member the power to moderate, and the rules hold on every computer', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gr-'));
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
  await until('everyone knows everyone', () => [a, b, c].every(p => p.now().groups[0]?.members.length === 3));
  a.node.leaveGroup(); b.node.leaveGroup(); c.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group && !c.now().group);
  await until('doors linked', () => [a, b, c].every(p => p.now().groups[0].members.filter(m => !m.self).every(m => m.online)));

  // The one who made the group is its owner, everywhere, and everyone starts with no powers
  await until('the owner is known', () => [b, c].every(p => p.now().groups[0].roles?.owner === a.callKey));
  assert.equal(a.now().groups[0].roles!.me.owner, true);
  assert.deepEqual(b.now().groups[0].roles!.me.perms, []);

  // A member with no role can change nothing
  assert.match(await b.node.groupRoles(id, { t: 'role', name: 'Boss', perms: ['ban'] }), /not allowed/);
  assert.match(await b.node.groupRoles(id, { t: 'kick', member: c.callKey }), /not allowed/);
  assert.match(await b.node.groupMod(id, c.callKey, 'mute'), /not allowed/);
  assert.match(await a.node.groupRoles(id, { t: 'owner' }), /owner already/);

  // The owner makes a role and gives it to Bob
  assert.equal(await a.node.groupRoles(id, { t: 'role', name: 'Mod', color: '#ff0000', perms: ['muteDeafen', 'kick', 'invite'] }), '');
  const roleId = a.now().groups[0].roles!.roles.find(r => r.name === 'Mod')!.id;
  assert.equal(await a.node.groupRoles(id, { t: 'assign', member: b.callKey, roles: [roleId] }), '');
  await until('Bob has the role', () => b.now().groups[0].roles?.me.perms.includes('kick') === true);
  await until('Cy sees it too', () => c.now().groups[0].roles?.assign[b.callKey]?.[0] === roleId);
  assert.deepEqual(b.now().groups[0].roles!.me.perms.sort(), ['invite', 'kick', 'muteDeafen']);

  // What Bob's role does not cover is still refused, and so is anyone above him
  assert.match(await b.node.groupRoles(id, { t: 'ban', member: c.callKey }), /not allowed/);
  assert.match(await b.node.groupRoles(id, { t: 'role', name: 'Boss', perms: [] }), /not allowed/);
  assert.match(await b.node.groupMod(id, a.callKey, 'mute'), /not allowed/);
  assert.match(await c.node.groupMod(id, b.callKey, 'mute'), /not allowed/);

  // In a call, Bob mutes Cy for everyone, and Cy can not undo it
  // The last call is still closing for a moment
  let started = false;
  await until('a call starts', () => { void a.node.callSavedGroup(id, true).then(ok => { started ||= ok; }); return started; });
  await until('both ring', () => b.now().group?.state === 'ringing' && c.now().group?.state === 'ringing');
  b.node.acceptGroup(); c.node.acceptGroup();
  await until('all three are in', () => [a, b, c].every(p => p.now().group?.state === 'active' && p.now().group!.members.length === 3));
  assert.equal(await b.node.groupMod(id, c.callKey, 'mute'), '');
  await until('Cy is muted by force', () => c.now().group?.forced?.muted === true);
  c.node.setMute(false, false);
  await until('the others see Cy muted', () => a.now().group!.members.find(m => m.key === c.callKey)?.muted === true);
  assert.equal(c.now().group!.forced?.muted, true);
  assert.equal(await b.node.groupMod(id, c.callKey, 'unmute'), '');
  await until('the force is lifted', () => !c.now().group?.forced);
  c.node.setMute(false, false);
  await until('Cy speaks again', () => a.now().group!.members.find(m => m.key === c.callKey)?.muted === false);

  // Bob takes Cy out of the call
  assert.equal(await b.node.groupMod(id, c.callKey, 'kickCall'), '');
  await until('Cy is out of the call', () => !c.now().group && c.now().groupEnd?.reason === 'kicked');
  assert.ok(c.now().groups.some(g => g.id === id), 'still in the group');
  a.node.leaveGroup(); b.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group);

  // The owner bans Cy: Cy's copy of the group goes, and nobody else lists them
  assert.equal(await a.node.groupRoles(id, { t: 'ban', member: c.callKey }), '');
  await until('Cy is out of the group', () => !c.now().groups.some(g => g.id === id), 30000);
  await until('Bob no longer lists Cy', () => !b.now().groups[0].members.some(m => m.key === c.callKey));
  assert.deepEqual(b.now().groups[0].roles!.banned.map(x => x.key), [c.callKey]);
  // Bob, with no ban power, can not take the ban back; the owner can
  assert.match(await b.node.groupRoles(id, { t: 'unban', member: c.callKey }), /not allowed/);
  assert.equal(await a.node.groupRoles(id, { t: 'unban', member: c.callKey }), '');
  await until('the ban is gone for Bob', () => b.now().groups[0].roles!.banned.length === 0);
});

// What a modified app can do: sign anything, date it as it likes, and put it on the link. Honest computers check it all themselves.
function inject(from: Peer, to: Peer, id: string, entries: RoleEntry[]): void {
  const link = (from.node as any).hub.live.get(id).links.get(to.callKey);
  const body = new TextEncoder().encode(JSON.stringify({ entries }));
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, 1 + body.length);
  out[4] = DOOR.roles;
  out.set(body, 5);
  link.socket.write(out);
}

test('roles: a member who modifies their app can not make themselves owner or give themselves a role', needDht, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gr-'));
  const net = await createTestnet(4);
  const [a, b, c] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir), await peer(net.bootstrap, 'Cy', dir)];
  for (const p of [a, b, c]) await p.node.start();
  t.after(async () => { for (const p of [a, b, c]) await p.node.stop().catch(() => {}); for (const p of [a, b, c]) await p.dht.destroy().catch(() => {}); await net.destroy(); });
  for (const [x, y] of [[a, b], [a, c]]) { await x.node.addFriend(y.friendKey); await y.node.addFriend(x.friendKey); }
  await until('friends online', () => a.now().friends.filter(f => f.online).length === 2);
  const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
  await until('Bob rung', () => b.now().group?.state === 'ringing');
  b.node.acceptGroup();
  a.node.inviteSavedGroup(id, { friends: [c.friendKey] });
  await until('Cy rung', () => c.now().group?.state === 'ringing');
  c.node.acceptGroup();
  await until('everyone knows everyone', () => [a, b, c].every(p => p.now().groups[0]?.members.length === 3));
  a.node.leaveGroup(); b.node.leaveGroup(); c.node.leaveGroup();
  await until('call over', () => !a.now().group && !b.now().group && !c.now().group);
  await until('doors linked', () => [a, b, c].every(p => p.now().groups[0].members.filter(m => !m.self).every(m => m.online)));
  await until('the owner is known to all', () => [b, c].every(p => p.now().groups[0].roles?.owner === a.callKey));

  // Ann makes a role and gives it to Bob
  assert.equal(await a.node.groupRoles(id, { t: 'role', name: 'Mod', perms: ['kick', 'muteDeafen', 'editRoles'] }), '');
  const modId = a.now().groups[0].roles!.roles.find(r => r.name === 'Mod')!.id;
  assert.equal(await a.node.groupRoles(id, { t: 'assign', member: b.callKey, roles: [modId] }), '');
  await until('Bob is a Mod', () => b.now().groups[0].roles?.me.perms.includes('kick') === true);

  // Cy, modified, signs entries of every kind and sends them to both: a claim to be the owner dated before the group existed, giving
  // themselves the role, a role of their own with every power, a power for everyone, a ban of Bob and of Ann's role
  const at = () => Date.now();
  const mk = (body: RoleBody, when = at()) => signEntry(id, body, c.callKey, when, c.sign);
  const forged = [
    mk({ k: 'owner' }, 1),
    mk({ k: 'assign', who: c.callKey, roles: [modId] }),
    mk({ k: 'role', role: 'deadbeef', name: 'God', color: '#ff0000', perms: ['invite', 'muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles'], pos: 0 }),
    mk({ k: 'role', role: 'everyone', name: '', color: '#99aab5', perms: ['ban', 'editRoles'], pos: 1e9 }),
    mk({ k: 'ban', who: b.callKey, name: 'Bob' }),
    mk({ k: 'delRole', role: modId })
  ];
  for (const to of [a, b]) inject(c, to, id, forged);
  // A frame sent after the others has been read: when it is handled, the others have been
  const marker = await a.node.groupRoles(id, { t: 'role', name: 'Marker', perms: [] });
  assert.equal(marker, '');
  await until('the marker reached Bob', () => b.now().groups[0].roles!.roles.some(r => r.name === 'Marker'));
  await new Promise(r => setTimeout(r, 800));
  for (const p of [a, b, c]) {
    const r = p.now().groups[0].roles!;
    assert.equal(r.owner, a.callKey, `${p.name}: still the same owner`);
    assert.equal(r.roles.some(x => x.name === 'God'), false, `${p.name}: no role of Cy's`);
    assert.deepEqual(r.assign[c.callKey] ?? [], [], `${p.name}: Cy has no role`);
    assert.deepEqual(r.banned, [], `${p.name}: nobody banned`);
    assert.equal(r.roles.some(x => x.id === modId), true, `${p.name}: Mod still there`);
    assert.deepEqual(r.roles.find(x => x.id === 'everyone')!.perms, [], `${p.name}: everyone still has nothing`);
  }
  assert.deepEqual(c.now().groups[0].roles!.me.perms, []);
  assert.match(await c.node.groupRoles(id, { t: 'assign', member: c.callKey, roles: [modId] }), /not allowed/);
  assert.match(await c.node.groupMod(id, b.callKey, 'mute'), /not allowed/);

  // Bob is demoted, and then signs a kick dated from long before: nobody takes it
  assert.equal(await a.node.groupRoles(id, { t: 'assign', member: b.callKey, roles: [] }), '');
  await until('Bob is no Mod', () => b.now().groups[0].roles?.me.perms.length === 0 && c.now().groups[0].roles?.assign[b.callKey] === undefined);
  const old = signEntry(id, { k: 'kick', who: c.callKey }, b.callKey, Date.now() - 3600_000, b.sign);
  for (const to of [a, c]) inject(b, to, id, [old]);
  const marker2 = await a.node.groupRoles(id, { t: 'role', name: 'Marker2', perms: [] });
  assert.equal(marker2, '');
  await until('the marker reached Cy', () => c.now().groups[0].roles!.roles.some(r => r.name === 'Marker2'));
  await new Promise(r => setTimeout(r, 800));
  assert.ok(c.now().groups.some(g => g.id === id), 'Cy was not kicked');
  assert.ok(a.now().groups[0].members.some(m => m.key === c.callKey), 'Ann still lists Cy');
});
