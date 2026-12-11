import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMobileP2p, type DhtModule } from '../nodejs/src/p2p.ts';
import { AndroidIdentityStore } from '../nodejs/src/identities.ts';
import { createAndroidApi, type Bridge } from '../../src/lib/native-android.ts';
import { CH, type CallMsg, type CastMsg } from '../shared/protocol.ts';
import type { P2pState } from '../../src/core/p2p-wire.ts';

// Group calls on the phone: three phones' backends on a local HyperDHT test network (no internet), each driven through the real
// page-side code (src/lib/native-android.ts), with the channel between them replaced by a function call. The logic is the desktop's
// (electron/group-core.ts); this checks that it is wired through the phone's channel and that a phone can be admin and member.
// Skipped when hyperdht is not installed.
//
//   node --test mobile/test/group.test.ts

let DHT: DhtModule | null = null;
let createTestnet: ((n: number) => Promise<{ bootstrap: unknown; destroy(): Promise<void> }>) | null = null;
try {
  DHT = (await import('hyperdht')).default;
  createTestnet = (await import('hyperdht/testnet.js')).default;
} catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

const dirs: string[] = [];
after(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });

async function until(what: string, cond: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

interface Phone { batches: number[]; casts: number[]; api: ReturnType<typeof createAndroidApi>['p2p']; states: P2pState[]; latest: () => P2pState; key: string; stop: () => Promise<void> }

async function phone(name: string, bootstrap: unknown): Promise<Phone> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `libertad-group-${name}-`));
  dirs.push(dir);
  const store = new AndroidIdentityStore(dir);
  await store.create(name, '');
  const handlers = new Map<string, ((...args: any[]) => void)[]>();
  const mp = createMobileP2p({
    dataDir: () => dir,
    identities: async () => store,
    emit: e => {
      if (e.name === 'groupAudio') p.batches.push((e.args[0] as unknown[]).length);
      for (const fn of handlers.get(CH.p2p) ?? []) setImmediate(() => fn(e));
    },
    loadDht: async () => DHT!,
    dhtOptions: () => ({ bootstrap }),
    retryMs: [200, 400],
    ringMs: 20000,
    groupGraceMs: 700,
    groupJoinMs: 8000
  });
  const bridge: Bridge = {
    on: async (event, fn) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    send: async (event, ...args) => {
      if (event === CH.hello) { for (const fn of handlers.get(CH.ready) ?? []) setImmediate(() => fn(args[0])); return; }
      if (event === CH.call) {
        const msg = args[0] as CallMsg;
        const fn = (mp.calls as Record<string, (...a: any[]) => unknown>)[msg.method];
        Promise.resolve().then(() => fn(...msg.args)).then(
          value => { for (const h of handlers.get(CH.reply) ?? []) setImmediate(() => h({ id: msg.id, ok: true, value: value ?? null })); },
          err => { for (const h of handlers.get(CH.reply) ?? []) setImmediate(() => h({ id: msg.id, ok: false, error: (err as Error).message })); }
        );
        return;
      }
      if (event === CH.cast) {
        const msg = args[0] as CastMsg;
        if (msg.method === 'p2pGroupAudio') p.casts.push((msg.args[0] as unknown[]).length);
        (mp.casts as Record<string, (...a: any[]) => void>)[msg.method]?.(...msg.args);
      }
    }
  };
  const { p2p: api } = createAndroidApi(async () => bridge, { service: null });
  const p: Phone = { batches: [], casts: [], api, states: [], latest: () => p.states.at(-1)!, key: '', stop: () => mp.shutdown() };
  api.onState(s => p.states.push(s));
  p.key = (await api.state()).self!.key;
  return p;
}

test('a group call is started, joined, changed and ended through the phone backends', { ...needDht, timeout: 120000 }, async () => {
  const net = await createTestnet!(4);
  const ann = await phone('Ann', net.bootstrap);
  const bob = await phone('Bob', net.bootstrap);
  const cy = await phone('Cy', net.bootstrap);
  try {
    for (const p of [ann, bob, cy]) await p.api.start();
    for (const p of [bob, cy]) { await ann.api.addFriend(p.key, ''); await p.api.addFriend(ann.key, ''); }
    await until('Ann is online with both', () => ann.latest().friends.length === 2 && ann.latest().friends.every(f => f.online) && bob.latest().friends[0]?.online && cy.latest().friends[0]?.online);

    // Nobody to invite, or not a friend: no call
    assert.equal(await ann.api.groupStart([], 'x'), false);
    assert.equal(await ann.api.groupStart(['ab'.repeat(32)], 'x'), false);

    assert.equal(await ann.api.groupStart([bob.key, cy.key], 'Phones'), true);
    await until('both ring', () => bob.latest().group?.state === 'ringing' && cy.latest().group?.state === 'ringing');
    assert.equal(bob.latest().group!.inviter, ann.key);
    assert.equal(bob.latest().group!.name, 'Phones');
    // One call at a time: a phone that rings for a group call can not start one-to-one
    assert.equal(await bob.api.call(ann.key), false);

    assert.equal(await bob.api.groupAccept(), true);
    assert.equal(await cy.api.groupAccept(), true);
    await until('all three are active with the same roster', () => [ann, bob, cy].every(p => p.latest().group?.state === 'active' && p.latest().group!.keyed && p.latest().group!.members.length === 3) && new Set([ann, bob, cy].map(p => p.latest().group!.v)).size === 1);
    assert.deepEqual(ann.latest().group!.members.map(m => m.name).sort(), ['Ann', 'Bob', 'Cy']);

    // Mute crosses the channel as a cast
    bob.api.setMute(true, false);
    await until('Cy sees Bob muted', () => cy.latest().group!.members.find(m => m.name === 'Bob')!.muted);

    // A member leaves; the admin removes another; the admin ends the rest
    await bob.api.groupLeave();
    await until('Bob is out and the others know', () => bob.latest().group === null && bob.latest().groupEnd?.reason === 'left' && ann.latest().group!.members.length === 2 && cy.latest().group!.members.length === 2);
    const cyId = ann.latest().group!.members.find(m => m.name === 'Cy')!.id;
    assert.equal(await cy.api.groupKick(cyId), false, 'a member can not remove anyone');
    assert.equal(await ann.api.groupKick(cyId), true);
    await until('Cy is removed', () => cy.latest().group === null && cy.latest().groupEnd?.reason === 'kicked');
    assert.equal(await ann.api.groupInvite([cy.key]), 1);
    await until('Cy rings again', () => cy.latest().group?.state === 'ringing');
    assert.equal(await cy.api.groupDecline(), undefined);
    await until('Cy declined', () => ann.latest().group!.invites.some(i => i.key === cy.key && i.state === 'declined'));
    assert.equal(await ann.api.groupEnd(), true);
    await until('the call is over for Ann', () => ann.latest().group === null && ann.latest().groupEnd?.reason === 'ended');
  } finally {
    for (const p of [ann, bob, cy]) await p.stop();
    await net.destroy();
  }
});


test('group call audio crosses the phone channel in batches, in both directions', { ...needDht, timeout: 120000 }, async () => {
  const net = await createTestnet!(4);
  const ann = await phone('Ann', net.bootstrap);
  const bob = await phone('Bob', net.bootstrap);
  const cy = await phone('Cy', net.bootstrap);
  try {
    for (const p of [ann, bob, cy]) await p.api.start();
    for (const p of [bob, cy]) { await ann.api.addFriend(p.key, ''); await p.api.addFriend(ann.key, ''); }
    await until('online', () => ann.latest().friends.length === 2 && ann.latest().friends.every(f => f.online) && bob.latest().friends[0]?.online && cy.latest().friends[0]?.online);
    assert.equal(await ann.api.groupStart([bob.key, cy.key], 'Phones'), true);
    await until('both ring', () => bob.latest().group?.state === 'ringing' && cy.latest().group?.state === 'ringing');
    await bob.api.groupAccept(); await cy.api.groupAccept();
    await until('active', () => [ann, bob, cy].every(p => p.latest().group?.state === 'active' && p.latest().group!.keyed && p.latest().group!.members.length === 3));
    const bobId = ann.latest().group!.members.find(m => m.name === 'Bob')!.id;

    const heard = { ann: [] as { id: number; frame: number; last: boolean; opus: number[] }[], cy: [] as { id: number; frame: number; last: boolean; opus: number[] }[] };
    ann.api.onGroupAudio((id, frame, last, opus) => heard.ann.push({ id, frame, last, opus: [...opus] }));
    cy.api.onGroupAudio((id, frame, last, opus) => heard.cy.push({ id, frame, last, opus: [...opus] }));

    // Bob's page hands over 100 packets in 1 s (10 ms frames, the engine's smallest setting: two to a 20 ms tick)
    const N = 100;
    for (let i = 0; i < N; i++) {
      bob.api.groupAudio(i, i === N - 1, -12, new Uint8Array([i, 1, 2, 3]));
      await new Promise(r => setTimeout(r, 10));
    }
    await until('both heard all of them', () => heard.ann.length === N && heard.cy.length === N);
    for (const list of [heard.ann, heard.cy]) {
      assert.ok(list.every(h => h.id === bobId));
      assert.deepEqual(list.map(h => h.opus[0]), Array.from({ length: N }, (_, i) => i), 'in order and whole');
      assert.equal(list[N - 1].last, true);
      assert.equal(list.filter(h => h.last).length, 1);
    }
    // The packets crossed in fewer messages each way: the page's side by the tick, the backend's side by the tick
    assert.equal(bob.casts.reduce((a, b) => a + b, 0), N);
    assert.ok(bob.casts.length < N * 0.8, `page to backend: ${bob.casts.length} messages for ${N} packets`);
    assert.equal(ann.batches.reduce((a, b) => a + b, 0), N);
    assert.ok(ann.batches.length < N * 0.8, `backend to page: ${ann.batches.length} messages for ${N} packets`);

    // The admin phone speaks too, and the members hear id 0
    const bobHeard: number[] = [];
    bob.api.onGroupAudio(id => bobHeard.push(id));
    for (let i = 0; i < 5; i++) { ann.api.groupAudio(1000 + i * 2, false, -8, new Uint8Array([9, i])); await new Promise(r => setTimeout(r, 20)); }
    await until('Bob and Cy hear the admin', () => bobHeard.filter(id => id === 0).length === 5 && heard.cy.filter(h => h.id === 0).length === 5);
  } finally {
    for (const p of [ann, bob, cy]) await p.stop();
    await net.destroy();
  }
});

test('Add friend from a group works through the phone channel: the request, the open state, and the answer', { ...needDht, timeout: 120000 }, async () => {
  const net = await createTestnet!(4);
  const ann = await phone('Ann', net.bootstrap);
  const bob = await phone('Bob', net.bootstrap);
  const cy = await phone('Cy', net.bootstrap);
  try {
    for (const p of [ann, bob, cy]) await p.api.start();
    // Ann is a friend of both; Bob and Cy are only in her group together
    for (const p of [bob, cy]) { await ann.api.addFriend(p.key, ''); await p.api.addFriend(ann.key, ''); }
    await until('online', () => ann.latest().friends.length === 2 && ann.latest().friends.every(f => f.online) && bob.latest().friends[0]?.online && cy.latest().friends[0]?.online);

    const id = await ann.api.sgCreate('Crew', [bob.key]);
    assert.ok(id);
    await until('Bob rung', () => bob.latest().group?.state === 'ringing');
    await bob.api.groupAccept();
    assert.equal(await ann.api.sgInvite(id, { friends: [cy.key] }), 1);
    await until('Cy rung', () => cy.latest().group?.state === 'ringing');
    await cy.api.groupAccept();
    await until('Bob knows Cy', () => (bob.latest().groups[0]?.members.length ?? 0) === 3);
    await ann.api.groupLeave(); await bob.api.groupLeave(); await cy.api.groupLeave();
    await until('call over', () => !ann.latest().group && !bob.latest().group && !cy.latest().group);

    // Bob's view of Cy: a member who is not a friend (no friend code), known by the call key only
    const cyMember = () => bob.latest().groups[0].members.find(m => !m.self && m.friend !== ann.key && m.friend === undefined)!;
    await until('Bob has Cy as a member who is online', () => !!cyMember()?.online);
    const cyCall = cyMember().key;
    assert.deepEqual(bob.latest().sentCallKeys, []);

    // Unknown people and a group that is not there get a sentence, not an error
    assert.match(await bob.api.sgFriendRequest(id, 'nonsense'), /could not be found/);

    assert.equal(await bob.api.sgFriendRequest(id, cyCall), '');
    await until('Cy has the request', () => cy.latest().requests.some(r => r.key === bob.key));
    assert.deepEqual(bob.latest().sentCallKeys, [cyCall]);
    assert.ok(!JSON.stringify(bob.latest()).includes(cy.key), "Cy's friend code is nowhere in Bob's state");
    assert.match(await bob.api.sgFriendRequest(id, cyCall), /already sent/);

    await cy.api.acceptRequest(bob.key);
    await until('both are friends', () => bob.latest().friends.some(f => f.key === cy.key && f.status === 'friend') && cy.latest().friends.some(f => f.key === bob.key && f.status === 'friend'));
    assert.deepEqual(bob.latest().sentCallKeys, []);
    await until('the group knows Cy as a friend', () => bob.latest().groups[0].members.find(m => m.key === cyCall)?.friend === cy.key);
    assert.match(await bob.api.sgFriendRequest(id, cyCall), /already your friend/);
  } finally {
    for (const p of [ann, bob, cy]) await p.stop();
    await net.destroy();
  }
});

test('Add friend from a group: a phone that is not online yet says so, and the open requests are in its idle state', { ...needDht, timeout: 60000 }, async () => {
  const net = await createTestnet!(4);
  const ann = await phone('Ann', net.bootstrap);
  try {
    assert.match(await ann.api.sgFriendRequest('0'.repeat(32), 'ab'.repeat(32)), /offline/i);
    assert.deepEqual((await ann.api.state()).sentCallKeys, []);
  } finally {
    await ann.stop();
    await net.destroy();
  }
});

test('Roles go through the phone channel: the owner makes a role, and a call for a person who is not there gets a sentence', { ...needDht, timeout: 60000 }, async () => {
  const net = await createTestnet!(4);
  const ann = await phone('Ann', net.bootstrap);
  try {
    // Offline: a sentence, not an error
    assert.match(await ann.api.sgRoles('0'.repeat(32), { t: 'owner' }), /offline/i);
    assert.match(await ann.api.sgMod('0'.repeat(32), 'ab'.repeat(32), 'mute'), /offline/i);
    await ann.api.start();
    const id = await ann.api.sgCreate('Crew', []);
    assert.ok(id);
    await until('Ann is the owner', () => ann.latest().groups[0]?.roles?.me.owner === true);
    assert.equal(await ann.api.sgRoles(id, { t: 'role', name: 'Mod', color: '#00ff00', perms: ['kick', 'muteDeafen'] }), '');
    await until('the role is in the state', () => ann.latest().groups[0].roles!.roles.some(r => r.name === 'Mod'));
    assert.match(await ann.api.sgMod(id, 'ab'.repeat(32), 'mute'), /could not be found|not online|not allowed/);
  } finally {
    await ann.stop();
    await net.destroy();
  }
});
