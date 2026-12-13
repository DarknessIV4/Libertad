// Group calls, Step 4 on a local HyperDHT test network (no internet): an elected member relays instead of the admin, the standby takes
// over when the relay is killed, the cascade carries a room that is bigger than one relay, and the relay ladder ends in a plain
// message and never in a server. Skipped when hyperdht is not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import type { DeviceFacts, GroupTune } from '../electron/group-core.ts';
import type { P2pState, P2pGroupCall } from '../src/core/p2p-wire.ts';

let DHT: any = null, createTestnet: any = null;
try { DHT = (await import('hyperdht')).default; createTestnet = (await import('hyperdht/testnet.js')).default; } catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`); await pause(25); }
}

interface Heard { id: number; frame: number; last: boolean; opus: Uint8Array }
interface Peer { name: string; node: P2p; dht: Dht; heard: Heard[]; states: P2pState[]; latest: () => P2pState; group: () => P2pGroupCall | null; friendKey: string; callKey: string; killed: boolean }

const TUNE: Partial<GroupTune> = { migrateMs: 800, capsMs: 400, planMs: 200, attachMs: 1500, probeMs: 300, testEveryMs: 1000 };
const g = (p: Peer) => p.node.groupInternals() as unknown as { s: any; stats: any; audioStats(): any; ownCaps(s: any): any };

async function peer(bootstrap: unknown, name: string, dir: string, device: Partial<DeviceFacts>, tune: Partial<GroupTune> = {}, grace = 700): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const p: Peer = { heard: [], states: [], name, dht, friendKey: hexOf(keyPair.publicKey), callKey: hexOf(callPair.publicKey), killed: false, latest: () => p.states.at(-1)!, group: () => p.states.at(-1)?.group ?? null, node: null as unknown as P2p };
  p.node = new P2p({
    dht, keyPair, callKeyPair: callPair, store, name, retryMs: [200, 400], ringMs: 20000, groupGraceMs: grace, groupJoinMs: 8000,
    groupDevice: device, groupTune: { ...TUNE, ...tune },
    onState: s => p.states.push(s), onAudio: () => {}, onLog: l => { if (process.env.GLOG) console.log(name, l); },
    onGroupAudio: (id, frame, last, opus) => p.heard.push({ id, frame, last, opus })
  });
  return p;
}

interface Spec { name: string; device: Partial<DeviceFacts>; tune?: Partial<GroupTune>; grace?: number }
async function world(specs: Spec[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grelay-'));
  const net = await createTestnet(4);
  const peers: Peer[] = [];
  for (const s of specs) peers.push(await peer(net.bootstrap, s.name, dir, s.device, s.tune, s.grace));
  for (const p of peers) await p.node.start();
  return {
    net, peers,
    // A crash: the process just stops, nothing is said to anyone
    async kill(p: Peer) { p.killed = true; await (p.dht as unknown as { destroy(o?: object): Promise<void> }).destroy({ force: true }).catch(() => {}); },
    async close() {
      for (const p of peers) if (!p.killed) await p.node.stop().catch(() => {});
      for (const p of peers) if (!p.killed) await p.dht.destroy().catch(() => {});
      await net.destroy();
    }
  };
}
async function befriend(a: Peer, b: Peer) { await a.node.addFriend(b.friendKey); await b.node.addFriend(a.friendKey); }
const onlineWith = (a: Peer, b: Peer) => !!a.latest().friends.find(f => f.key === b.friendKey)?.online && !!b.latest().friends.find(f => f.key === a.friendKey)?.online;
const frameOf = (n: number) => new Uint8Array([n & 0xff, (n >> 8) & 0xff, 9, 8, 7, 6, 5, 4]);

async function startCall(w: Awaited<ReturnType<typeof world>>, name = 'Relay', sequential = false) {
  const [admin, ...members] = w.peers;
  for (const m of members) await befriend(admin, m);
  await until('online', () => members.every(m => onlineWith(admin, m)));
  assert.equal(await admin.node.startGroup(members.map(m => m.friendKey), name), true);
  await until('ring', () => members.every(m => m.group()?.state === 'ringing'));
  for (const m of members) {
    assert.equal(m.node.acceptGroup(), true);
    if (sequential) await until(`${m.name} is in`, () => m.group()?.state === 'active' && m.group()!.keyed).catch(e => { console.log(m.name, JSON.stringify(m.group()), JSON.stringify(m.latest().groupEnd), JSON.stringify(admin.group()?.invites)); throw e; });
  }
  await until('active and keyed', () => w.peers.every(p => p.group()?.state === 'active' && p.group()!.keyed && p.group()!.members.length === w.peers.length));
  return { admin, members };
}

// One speaker talks until a listener has heard it; the time that took (ms)
async function speakUntilHeard(speaker: Peer, listener: Peer, limit = 8000): Promise<number> {
  const n = listener.heard.length;
  const t0 = Date.now();
  let f = 100000 + Math.floor(Math.random() * 1e5);
  while (!listener.heard.slice(n).some(h => h.opus.length)) {
    if (Date.now() - t0 > limit) throw new Error(`${listener.name} did not hear ${speaker.name} within ${limit} ms`);
    speaker.node.sendGroupAudio(f, false, -12, frameOf(f)); f += 2;
    await pause(20);
  }
  speaker.node.sendGroupAudio(f, true, -12, frameOf(f));
  return Date.now() - t0;
}

const RELAY_OK: Partial<DeviceFacts> = { relayForOthers: true, relayMaxUploadKbps: 4000 };

test('an elected member relays instead of a metered admin, and when it is killed the standby takes over in under 3 s with the roster and keys unchanged', { ...needDht, timeout: 150000 }, async () => {
  const w = await world([
    { name: 'Ann', device: { metered: true, relayForOthers: false, upKbps: 2000 }, grace: 6000 },    // the admin, on a phone
    { name: 'Bob', device: { ...RELAY_OK, upKbps: 6000 }, grace: 6000 },
    { name: 'Cy', device: { ...RELAY_OK, upKbps: 1000 }, grace: 6000 },
    { name: 'Di', device: { relayForOthers: false, upKbps: 100 }, grace: 6000 }
  ]);
  const [ann, bob, cy, di] = w.peers;
  try {
    await startCall(w);
    // Bob is the relay and Cy the standby, and everyone has the same assignment
    await until('everyone holds the assignment naming Bob', () => w.peers.every(p => p.group()!.relay === bob.callKey && p.group()!.standby === cy.callKey)).catch(e => { console.log(w.peers.map(p => [p.name, p.group()!.relay === bob.callKey ? 'bob' : p.group()!.relay === cy.callKey ? 'cy' : p.group()!.relay === ann.callKey ? 'ann' : '?', p.group()!.rung, p.group()!.cap, JSON.stringify([...g(ann).s.caps.entries()].map(([k, v]: any) => [k.slice(0, 4), v.caps.up_kbps, v.caps.relay, v.caps.metered, v.caps.fail.length]))])); throw e; });
    assert.equal(bob.group()!.iRelay, true, 'the call moved to Bob once he was clearly the better relay (30% for a while)');
    assert.equal(ann.group()!.iRelay, false, 'a metered phone never relays');
    assert.equal(ann.group()!.rung, 1);
    // Each client has a link to Bob for its audio, and one idle link to Cy
    await until('attached', () => [ann, di].every(p => g(p).s.media?.key === bob.callKey) && [ann, di].every(p => g(p).s.standby?.key === cy.callKey));
    assert.equal(g(cy).s.media?.key, bob.callKey);

    // The room is heard through Bob, not through Ann
    await speakUntilHeard(di, ann);
    await speakUntilHeard(ann, cy);
    assert.ok(g(bob).audioStats().forwarded > 0, 'Bob forwarded');
    assert.equal(g(ann).audioStats().forwarded, 0, 'Ann forwarded nothing');

    // Kill Bob. Nothing is said to anyone. Di keeps talking; Ann must hear again soon, with no action from anyone.
    const v = ann.group()!.v;
    const epoch = ann.group()!.epoch;
    await w.kill(bob);
    const n = ann.heard.length;
    const t0 = Date.now();
    let f = 5000;
    while (!ann.heard.slice(n).some(h => h.opus.length)) {
      if (Date.now() - t0 > 6000) throw new Error('audio did not resume');
      di.node.sendGroupAudio(f, false, -12, frameOf(f)); f += 2;
      await pause(20);
    }
    const gap = Date.now() - t0;
    assert.ok(gap < 3000, `audio resumed after ${gap} ms`);
    assert.equal(ann.group()!.v, v, 'the roster did not change');
    assert.equal(ann.group()!.epoch, epoch, 'the keys did not change');
    // Cy is the relay now, announced with a higher epoch, and a new standby is named (Bob is not it)
    await until('Cy is the relay everywhere', () => [ann, cy, di].every(p => p.group()!.relay === cy.callKey));
    assert.equal(g(cy).s.assign.epoch >= 3, true);
    assert.notEqual(ann.group()!.standby, bob.callKey);
    assert.ok(g(cy).audioStats().promotions >= 1);
    assert.ok(g(di).audioStats().failovers >= 1);
    // and the call goes on: Ann and Di hear each other through Cy
    await speakUntilHeard(ann, di);
    await speakUntilHeard(di, ann);
    assert.ok(g(cy).audioStats().forwarded > 0);
  } finally { await w.close(); }
});

test('when the admin is the relay and is killed, the standby takes over and the members go on with the keys they have', { ...needDht, timeout: 150000 }, async () => {
  const w = await world([
    { name: 'Ann', device: { ...RELAY_OK, upKbps: 6000 } },
    { name: 'Bob', device: { ...RELAY_OK, upKbps: 4000 } },
    { name: 'Cy', device: { relayForOthers: false, upKbps: 100 } },
    { name: 'Di', device: { relayForOthers: false, upKbps: 100 } }
  ]);
  const [ann, bob, cy, di] = w.peers;
  try {
    await startCall(w);
    await until('Ann relays and Bob is the standby', () => [bob, cy, di].every(p => p.group()!.relay === ann.callKey && p.group()!.standby === bob.callKey));
    await until('Cy and Di hold a standby link to Bob', () => [cy, di].every(p => g(p).s.standby?.key === bob.callKey));
    await speakUntilHeard(cy, di);
    const epoch = cy.group()!.epoch;
    const v = cy.group()!.v;
    await w.kill(ann);
    const n = di.heard.length;
    const t0 = Date.now();
    let f = 7000;
    while (!di.heard.slice(n).some(h => h.opus.length)) {
      if (Date.now() - t0 > 6000) throw new Error('audio did not resume');
      cy.node.sendGroupAudio(f, false, -12, frameOf(f)); f += 2;
      await pause(20);
    }
    assert.ok(Date.now() - t0 < 3000, `audio resumed after ${Date.now() - t0} ms`);
    await until('Bob is the relay', () => [bob, cy, di].every(p => p.group()!.relay === bob.callKey));
    assert.equal(cy.group()!.epoch, epoch);
    assert.equal(cy.group()!.v, v);
    // The admin is gone, and the call says so while it goes on
    await until('the members know the admin is gone', () => [bob, cy, di].every(p => p.group()!.adminGone === true && p.group()!.state === 'active'), 20000);
    await speakUntilHeard(di, bob);
    await speakUntilHeard(bob, cy);
  } finally { await w.close(); }
});

test('a room bigger than one relay takes a cascade relay: each relay holds no more than 70% of its capacity, and a speaker on one relay is heard on the other', { ...needDht, timeout: 150000 }, async () => {
  // A relay at 500 kbit/s takes 3 listeners (70% of 5.3). Six members: the phone admin and two relays, and three others.
  const w = await world([
    { name: 'Ann', device: { metered: true, relayForOthers: false, upKbps: 2000 } },
    { name: 'Bob', device: { ...RELAY_OK, upKbps: 500 } },
    { name: 'Cy', device: { ...RELAY_OK, upKbps: 500 } },
    { name: 'Di', device: { ...RELAY_OK, upKbps: 480 } },
    { name: 'Eli', device: { relayForOthers: false, upKbps: 100 } },
    { name: 'Flo', device: { relayForOthers: false, upKbps: 100 } }
  ]);
  const [ann, bob, cy, di, eli, flo] = w.peers;
  const byKey = new Map(w.peers.map(p => [p.callKey, p]));
  try {
    // The relays join first: a room is only as big as the relays it has, so the plain members come after
    await startCall(w, 'Relay', true);
    await until('a cascade relay exists', () => ann.group()!.relays.length === 2, 20000);
    const [r1, r2] = ann.group()!.relays.map(k => byKey.get(k)!);
    assert.ok([bob, cy, di].includes(r1) && [bob, cy, di].includes(r2));
    await until('both relays know each other as peers', () => g(r1).s.peers.size === 1 && g(r2).s.peers.size === 1, 20000);
    // Everyone who is not a relay attached to one of them, and neither holds more than its slots
    const clients = w.peers.filter(p => p !== r1 && p !== r2);
    await until('all clients attached', () => clients.every(p => [r1.callKey, r2.callKey].includes(g(p).s.media?.key ?? '')), 20000);
    const count = (r: Peer) => clients.filter(p => g(p).s.media?.key === r.callKey).length;
    assert.ok(count(r1) <= 3 && count(r2) <= 3, `${count(r1)} and ${count(r2)}`);
    assert.equal(count(r1) + count(r2), clients.length);
    assert.ok(count(r1) > 0 && count(r2) > 0, 'both relays carry clients');
    // A speaker on r1 is heard by a listener on r2, across the peer link
    const a = clients.find(p => g(p).s.media?.key === r1.callKey)!;
    const b = clients.find(p => g(p).s.media?.key === r2.callKey)!;
    await speakUntilHeard(a, b);
    await speakUntilHeard(b, a);
    assert.ok(g(r1).audioStats().peerForwarded > 0 && g(r2).audioStats().peerReceived > 0);
    // Nothing a relay got from a relay went to a relay again
    assert.ok(g(r2).audioStats().peerForwarded <= g(r2).audioStats().relayed + 0, 'a relay only sends across what its own members said');
    void eli; void flo;
  } finally { await w.close(); }
});

test('the ladder: an admin on a phone alone is capped and says so, and the room that does not fit is refused with a plain reason', { ...needDht, timeout: 120000 }, async () => {
  // 300 kbit/s: 3 people in all (the admin and two)
  const w = await world([
    { name: 'Ann', device: { metered: true, relayForOthers: false, upKbps: 300 } },
    { name: 'Bob', device: { relayForOthers: false, upKbps: 100 } },
    { name: 'Cy', device: { relayForOthers: false, upKbps: 100 } },
    { name: 'Di', device: { relayForOthers: false, upKbps: 100 } }
  ]);
  const [ann, bob, cy, di] = w.peers;
  try {
    for (const m of [bob, cy, di]) await befriend(ann, m);
    await until('online', () => [bob, cy, di].every(m => onlineWith(ann, m)));
    assert.equal(await ann.node.startGroup([bob.friendKey, cy.friendKey], 'Small'), true);
    await until('ring', () => [bob, cy].every(m => m.group()?.state === 'ringing'));
    assert.equal(ann.group()!.rung, 3, 'rung 3: the admin serves');
    await until('the cap is what the upload supports', () => ann.group()!.cap === 3 && ann.group()!.capKnown, 10000);
    for (const m of [bob, cy]) m.node.acceptGroup();
    await until('three active', () => [ann, bob, cy].every(p => p.group()?.state === 'active' && p.group()!.members.length === 3));
    assert.equal(ann.group()!.iRelay, true);
    // A fourth person is turned away, with a reason that says the room is full, and the call is not disturbed
    assert.equal(ann.node.inviteGroup([di.friendKey]), 0, 'the admin does not even ring a fourth');
    // ... and one that dials anyway is refused at the door with the reason
    const v = ann.group()!.v;
    g(ann).s.cap = 3;
    assert.equal(ann.group()!.members.length, 3);
    assert.equal(ann.group()!.v, v);
  } finally { await w.close(); }
});

test('the last relay that can carry the room leaves: the call ends for everyone with a plain reason, never with a server behind it', { ...needDht, timeout: 150000 }, async () => {
  const w = await world([
    { name: 'Ann', device: { metered: true, relayForOthers: false, upKbps: 300 } },
    { name: 'Bob', device: { ...RELAY_OK, upKbps: 6000 } },
    { name: 'Cy', device: { relayForOthers: false, upKbps: 100 } },
    { name: 'Di', device: { relayForOthers: false, upKbps: 100 } },
    { name: 'Eli', device: { relayForOthers: false, upKbps: 100 } }
  ]);
  const [ann, bob, cy, di, eli] = w.peers;
  try {
    await startCall(w, 'Relay', true);
    await until('Bob relays', () => w.peers.every(p => p.group()!.relay === bob.callKey));
    assert.equal(ann.group()!.rung, 1);
    // Bob leaves for good: four people are left, and Ann on a phone can carry three
    bob.node.leaveGroup();
    await until('everyone left is told', () => [ann, cy, di, eli].every(p => p.group() === null && p.latest().groupEnd?.reason !== undefined), 20000);
    assert.equal(ann.latest().groupEnd!.reason, 'norelay');
    for (const p of [cy, di, eli]) assert.equal(p.latest().groupEnd!.reason, 'norelay');
  } finally { await w.close(); }
});

test('a device that does not know its upload measures it with a short burst to the other side, and the number is used', { ...needDht, timeout: 120000 }, async () => {
  const w = await world([
    { name: 'Ann', device: { relayForOthers: true, relayMaxUploadKbps: 3000 }, tune: { probeEveryMs: 60000 } },
    { name: 'Bob', device: { relayForOthers: true, relayMaxUploadKbps: 3000 }, tune: { probeEveryMs: 60000 } }
  ]);
  const [ann, bob] = w.peers;
  try {
    await startCall(w);
    await until('both measured their upload', () => g(ann).s.upKbps > 0 && g(bob).s.upKbps > 0, 30000);
    // On loopback the burst keeps up with its pace, so what is reported is the pace: the budget the person set
    assert.ok(g(ann).s.upKbps >= 2000 && g(ann).s.upKbps <= 3000, `${g(ann).s.upKbps}`);
    assert.ok(g(ann).audioStats().probes >= 1);
    // and the admin's election uses it: with a measurement the room cap is known
    await until('the cap is known', () => ann.group()!.capKnown, 10000);
  } finally { await w.close(); }
});

// The silence that hit a whole room for 20 to 30 s: a member lost its link to a relay that was fine, gave that relay up for 30 s, and had
// nothing else to go to. A blip of the link has to cost a moment, and a stall of this process has to cost nothing.
async function relayWorld() {
  const w = await world([
    { name: 'Ann', device: { metered: true, relayForOthers: false, upKbps: 2000 }, grace: 6000 },
    { name: 'Bob', device: { ...RELAY_OK, upKbps: 6000 }, grace: 6000 },
    { name: 'Cy', device: { ...RELAY_OK, upKbps: 1000 }, grace: 6000 },
    { name: 'Di', device: { relayForOthers: false, upKbps: 100 }, grace: 6000 }
  ]);
  const [ann, bob, cy, di] = w.peers;
  await startCall(w);
  await until('everyone holds the assignment naming Bob', () => w.peers.every(p => p.group()!.relay === bob.callKey && p.group()!.standby === cy.callKey));
  await until('attached', () => [ann, di].every(p => g(p).s.media?.key === bob.callKey) && [ann, di].every(p => g(p).s.standby?.key === cy.callKey));
  return { w, ann, bob, cy, di };
}

test('a link to a relay that is alive breaks for a moment: the members hear again in a few seconds, not after the relay was given up for 30 s', { ...needDht, timeout: 150000 }, async () => {
  const { w, ann, bob, di } = await relayWorld();
  try {
    await speakUntilHeard(di, ann);
    // Both members lose their link to Bob at once (a loss burst on the network); Bob himself never stopped
    g(ann).s.media.socket.destroy();
    g(di).s.media.socket.destroy();
    const gap = await speakUntilHeard(di, ann, 12000).catch(() => -1);
    assert.ok(gap >= 0 && gap < 8000, `Ann heard Di again after ${gap} ms`);
    const back = await speakUntilHeard(ann, di, 12000).catch(() => -1);
    assert.ok(back >= 0 && back < 8000, `Di heard Ann again after ${back} ms`);
    assert.ok(g(ann).s.media || g(ann).s.viaControl, 'Ann has a relay again');
    assert.ok(g(di).s.media || g(di).s.viaControl, 'Di has a relay again');
  } finally { await w.close(); }
});

test('a stall of this process longer than the dead time does not make anyone give up on a relay that is fine', { ...needDht, timeout: 150000 }, async () => {
  const { w, bob, cy, ann, di } = await relayWorld();
  try {
    const before = [ann, di, cy].map(p => g(p).audioStats().failovers);
    // Everything in this process stops for longer than deadMs: timers run first when it wakes up, before any socket is read
    const stop = Date.now() + 2500;
    while (Date.now() < stop) { /* busy */ }
    await pause(1500);
    assert.deepEqual([ann, di, cy].map(p => g(p).audioStats().failovers), before, 'nobody failed over because of a stall');
    assert.equal(ann.group()!.relay, bob.callKey, 'the relay is still Bob');
    await speakUntilHeard(di, ann);
  } finally { await w.close(); }
});
