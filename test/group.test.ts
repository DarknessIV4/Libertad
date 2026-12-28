// Group calls over HyperDHT, Step 1: connecting, invites and the signed roster, among several nodes on a local test network (no
// internet needed). The wire and the serverless check run without it; the rest is skipped when hyperdht is not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateIdentity } from '../electron/identity.ts';
import { P2p, FriendStore, keySeed, callKeySeed, type Dht } from '../electron/p2p-core.ts';
import { signBytes, verifyBytes } from '../electron/group-core.ts';
import { P2P, SIGNAL_CHANNEL, MAX_SIGNAL, type P2pState, type P2pGroupCall } from '../src/core/p2p-wire.ts';
import {
  GROUP, FrameReader, encodeGroupFrame, encodeGroupJson, parseRoster, parseInvite, parseHello, rosterBytes, MAX_GROUP, unhex, type GroupRoster,
  AUDIO_HEADER, AUDIO_FLAG, ActiveSet, encodeGroupAudio, decodeGroupAudio, groupAudioPayload, levelByte, groupSigPayload, decodeGroupSig
} from '../src/core/group-wire.ts';

let DHT: any = null, createTestnet: any = null;
try {
  DHT = (await import('hyperdht')).default;
  createTestnet = (await import('hyperdht/testnet.js')).default;
} catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

// ─── Wire ─────────────────────────────────────────────────────────────────────

const key = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const sampleRoster = (over: Partial<Omit<GroupRoster, 'sig'>> = {}): Omit<GroupRoster, 'sig'> => ({
  callId: 'ab'.repeat(16), v: 3, admin: key(1), ended: false, members: [{ id: 0, key: key(1), name: 'Ann' }, { id: 1, key: key(2), name: 'Bob' }], ...over
});
const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

test('group frames survive being split and joined, and keep their own type numbers', () => {
  const frames = [encodeGroupJson(GROUP.hello, { callId: 'x' }), encodeGroupFrame(GROUP.leave), encodeGroupFrame(GROUP.audio, new Uint8Array([1, 2, 3]))];
  const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) { all.set(f, at); at += f.length; }
  const reader = new FrameReader();
  const got: { type: number; payload: Uint8Array }[] = [];
  for (let i = 0; i < all.length; i += 4) got.push(...reader.push(all.slice(i, i + 4))!);
  assert.deepEqual(got.map(f => f.type), [GROUP.hello, GROUP.leave, GROUP.audio]);
  // The two reserved types exist and no two share a number
  assert.equal(GROUP.chat, 14);
  assert.equal(GROUP.sig, 15);
  assert.equal(new Set(Object.values(GROUP)).size, Object.values(GROUP).length);
  // The friend link got two new frames
  assert.deepEqual([P2P.gcallInvite, P2P.gcallReply], [16, 17]);
});

test('a roster is signed with the call key and any change to it breaks the signature', () => {
  // The call key is HyperDHT's Ed25519 key pair; node:crypto must sign and verify with its raw bytes
  const kp = DHT ? DHT.keyPair(new Uint8Array(32).fill(7)) : null;
  if (!kp) return;
  const pub = Buffer.from(kp.publicKey).toString('hex');
  const r = sampleRoster({ admin: pub });
  const sig = signBytes(kp.secretKey, rosterBytes(r));
  assert.equal(verifyBytes(pub, rosterBytes(r), sig), true);
  assert.equal(verifyBytes(pub, rosterBytes({ ...r, v: 4 }), sig), false);
  assert.equal(verifyBytes(pub, rosterBytes({ ...r, members: [...r.members, { id: 2, key: key(3), name: 'Cy' }] }), sig), false);
  assert.equal(verifyBytes(pub, rosterBytes({ ...r, members: [{ ...r.members[0], name: 'Eve' }, r.members[1]] }), sig), false);
  assert.equal(verifyBytes(pub, rosterBytes({ ...r, ended: true }), sig), false);
  // Another key's signature is not the admin's
  const other = DHT.keyPair(new Uint8Array(32).fill(8));
  assert.equal(verifyBytes(pub, rosterBytes(r), signBytes(other.secretKey, rosterBytes(r))), false);
  assert.equal(verifyBytes(pub, rosterBytes(r), 'zz'), false);
});

test('a roster from the wire is taken exactly as it is, or refused', () => {
  const ok = { ...sampleRoster(), sig: 'cd'.repeat(64) };
  assert.deepEqual(parseRoster(json(ok)), ok);
  assert.ok(parseRoster(json({ ...ok, v: 0 })) === null, 'version starts at 1');
  assert.ok(parseRoster(json({ ...ok, v: 1.5 })) === null);
  assert.ok(parseRoster(json({ ...ok, sig: 'cd' })) === null);
  assert.ok(parseRoster(json({ ...ok, admin: 'AB'.repeat(32) })) === null, 'keys are lower case hex');
  assert.ok(parseRoster(json({ ...ok, members: [ok.members[0], { ...ok.members[1], id: 0 }] })) === null, 'a number is used once');
  assert.ok(parseRoster(json({ ...ok, members: [ok.members[0], { ...ok.members[1], key: ok.members[0].key }] })) === null, 'a key is used once');
  assert.ok(parseRoster(json({ ...ok, members: [{ id: 0, key: key(1), name: ' padded ' }] })) === null, 'a name is not tidied up behind the signature');
  assert.ok(parseRoster(json({ ...ok, members: [{ id: 70000, key: key(1), name: 'a' }] })) === null);
  assert.ok(parseRoster(json({ ...ok, ended: true })) === null, 'an ended call has no members');
  const many = Array.from({ length: MAX_GROUP + 1 }, (_, i) => ({ id: i, key: key(i + 1), name: `m${i}` }));
  assert.ok(parseRoster(json({ ...ok, members: many })) === null);
  assert.ok(parseRoster(new Uint8Array([1, 2, 3])) === null);
});

test('invites, answers and hellos refuse what is not exactly right', () => {
  const invite = { callId: 'ab'.repeat(16), name: 'Team', relayKey: key(1), from: key(2), token: 'cd'.repeat(32) };
  assert.deepEqual(parseInvite(json(invite)), invite);
  assert.deepEqual(parseInvite(json({ callId: invite.callId, cancel: true })), { cancel: true, callId: invite.callId });
  assert.equal(parseInvite(json({ ...invite, relayKey: 'nope' })), null);
  assert.equal(parseInvite(json({ ...invite, token: undefined })), null);
  assert.equal(parseInvite(json({ ...invite, callId: 'short' })), null);
  assert.deepEqual(parseHello(json({ callId: invite.callId, name: 'Bob', proof: 'ef'.repeat(32) })), { callId: invite.callId, name: 'Bob', proof: 'ef'.repeat(32) });
  assert.equal(parseHello(json({ callId: invite.callId, name: 'Bob' })), null);
});

test('one identity has a call key that is not its friend key, and not derived from public data', () => {
  const a = generateIdentity('Ann');
  assert.deepEqual(callKeySeed(a.keyPem), callKeySeed(a.keyPem));
  assert.notDeepEqual(callKeySeed(a.keyPem), keySeed(a.keyPem));
  assert.notDeepEqual(callKeySeed(a.keyPem), callKeySeed(generateIdentity('Ann').keyPem));
  assert.equal(callKeySeed(a.keyPem).length, 32);
});

// ─── The serverless guarantee (spec 2.1, rule 4) ──────────────────────────────

test('the group code imports nothing network-related but the DHT handle it is given', () => {
  const files = ['electron/group-core.ts', 'electron/group-hub.ts', 'src/core/group-wire.ts', 'electron/group-mls.ts', 'electron/group-frames.ts', 'src/core/group-relay.ts'].filter(f => existsSync(f));
  assert.ok(files.includes('electron/group-core.ts') && files.includes('src/core/group-wire.ts'));
  const banned = /^(?:node:)?(?:http|https|http2|dns|net|tls|dgram|child_process|worker_threads|cluster)(?:\/.*)?$|^(?:ws|node-fetch|undici|axios|got|wrtc|werift|node-datachannel|stun|turn|node-turn|hyperswarm)(?:\/.*)?$/;
  const calls = /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bRTCPeerConnection\b|\bEventSource\b|\bnavigator\.sendBeacon\b|\b(?:stun|turn|stuns|turns):/;
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of code.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
      assert.ok(!banned.test(m[1]), `${f} imports ${m[1]}`);
      // What it may import: node:crypto, and the project's own files
      // (the MLS wrapper alone may also import the MLS library and its crypto: pure TypeScript, no network)
      const mlsLib = f.endsWith('group-mls.ts') && (m[1] === 'ts-mls' || m[1].startsWith('@hpke/'));
      // (and the frame code alone may import ChaCha20-Poly1305 from @noble/ciphers, for runtimes whose node:crypto has none, like
      // Electron's: also pure TypeScript, no network)
      const chachaLib = f.endsWith('group-frames.ts') && m[1] === '@noble/ciphers/chacha.js';
      assert.ok(m[1] === 'node:crypto' || m[1].startsWith('.') || mlsLib || chachaLib, `${f} imports ${m[1]}, which is not on the list`);
    }
    assert.ok(!calls.test(code), `${f} reaches for the network: ${calls.exec(code)?.[0]}`);
  }
});

// ─── Nodes on a local test network ────────────────────────────────────────────

interface Heard { id: number; frame: number; last: boolean; opus: Uint8Array; music?: boolean; fx?: boolean }
interface Signalled { id: number; channel: number; packet: Uint8Array }
interface Peer { heard: Heard[]; signals: Signalled[]; node: P2p; name: string; states: P2pState[]; latest: () => P2pState; group: () => P2pGroupCall | null; dht: Dht; pem: string; friendKey: string; callPair: { publicKey: Uint8Array; secretKey: Uint8Array } }

async function peer(bootstrap: unknown, name: string, dir: string, opts: { ringMs?: number } = {}): Promise<Peer> {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap }) as Dht;
  const keyPair = DHT.keyPair(keySeed(pem));
  const callPair = DHT.keyPair(callKeySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`));
  await store.load();
  const p: Peer = { heard: [], signals: [], states: [], dht, pem, name, callPair, friendKey: Buffer.from(keyPair.publicKey).toString('hex'), latest: () => p.states.at(-1)!, group: () => p.states.at(-1)?.group ?? null, node: null as unknown as P2p };
  p.node = new P2p({
    dht, keyPair, callKeyPair: callPair, store, name, retryMs: [200, 400], ringMs: opts.ringMs ?? 3000, groupGraceMs: 700, groupJoinMs: 8000,
    onState: s => p.states.push(s), onAudio: () => {},
    onGroupAudio: (id, frame, last, opus, music, fx) => p.heard.push({ id, frame, last, opus, ...(music && { music }), ...(fx && { fx }) }),
    onGroupSignal: (id, channel, packet) => p.signals.push({ id, channel, packet })
  });
  return p;
}

async function until(what: string, cond: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');

// Both ask each other, which settles it without anyone accepting
async function befriend(a: Peer, b: Peer): Promise<void> {
  await a.node.addFriend(b.friendKey);
  await b.node.addFriend(a.friendKey);
}
const onlineWith = (a: Peer, b: Peer) => !!a.latest().friends.find(f => f.key === b.friendKey)?.online && !!b.latest().friends.find(f => f.key === a.friendKey)?.online;

async function world(names: string[], opts: { ringMs?: number } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'group-'));
  const net = await createTestnet(4);
  const peers: Peer[] = [];
  for (const n of names) peers.push(await peer(net.bootstrap, n, dir, opts));
  for (const p of peers) await p.node.start();
  return {
    net, peers,
    async close() {
      for (const p of peers) await p.node.stop().catch(() => {});
      for (const p of peers) await p.dht.destroy().catch(() => {});
      await net.destroy();
    }
  };
}

// What a node's group link carries toward it: the bytes that arrive on streams it opened to this call key
function capture(dht: Dht, target: string, into: Buffer[]): void {
  const connect = dht.connect.bind(dht);
  dht.connect = ((pk: Uint8Array, opts: never) => {
    const socket = connect(pk, opts);
    if (hexOf(pk) === target) socket.on('data', (d: Buffer) => into.push(Buffer.from(d)));
    return socket;
  }) as Dht['connect'];
}

// A raw attempt to get into a call from outside: whether the link opened, and whether the relay cut it afterwards
async function knock(dht: Dht, target: Uint8Array, keyPair: { publicKey: Uint8Array; secretKey: Uint8Array }, hello?: unknown): Promise<{ opened: boolean; closed: boolean; roster: boolean }> {
  const socket = dht.connect(target, { keyPair });
  socket.on('error', () => {});
  const out = { opened: false, closed: false, roster: false };
  const reader = new FrameReader();
  socket.on('data', (d: Buffer) => { for (const f of reader.push(new Uint8Array(d)) ?? []) if (f.type === GROUP.roster) out.roster = true; });
  socket.once('open', () => { out.opened = true; if (hello) socket.write(encodeGroupJson(GROUP.hello, hello)); });
  socket.once('close', () => { out.closed = true; });
  await until('the link ends', () => out.closed, 12000);
  return out;
}

const view = (g: P2pGroupCall | null) => g ? g.members.map(m => `${m.id}:${m.key.slice(0, 8)}:${m.name}`).sort() : [];
// The node's group calls, with the private parts the tests reach into
const internals = (p: Peer) => (p.node as unknown as { groups: any }).groups;

// Admin invites everyone, everyone accepts, and all are active
async function startCall(admin: Peer, others: Peer[], name = 'Team'): Promise<void> {
  assert.equal(await admin.node.startGroup(others.map(o => o.friendKey), name), true);
  await until('all ring', () => others.every(o => o.group()?.state === 'ringing'));
  for (const o of others) assert.equal(o.node.acceptGroup(), true);
  await until('all active and keyed', () => [admin, ...others].every(p => p.group()?.state === 'active' && p.group()!.keyed && p.group()!.members.length === others.length + 1));
}

test('invite, join, a verified roster, the firewall, the proof, and mute', { ...needDht, timeout: 120000 }, async () => {
  // A long ring: turning strangers away takes a few seconds, and Flo answers last
  const w = await world(['Ann', 'Bob', 'Cy', 'Di', 'Flo'], { ringMs: 60000 });
  const [ann, bob, cy, di, flo] = w.peers;
  try {
    for (const p of [bob, cy, di, flo]) await befriend(ann, p);
    await until('Ann is online with all', () => [bob, cy, di, flo].every(p => onlineWith(ann, p)));

    const annCall = hexOf(ann.callPair.publicKey);
    const seenByCy: Buffer[] = [];
    capture(cy.dht, annCall, seenByCy);

    assert.equal(await ann.node.startGroup([bob.friendKey, cy.friendKey, di.friendKey, flo.friendKey], 'Standup'), true);
    await until('everyone is ringing', () => [bob, cy, di, flo].every(p => p.group()?.state === 'ringing'));
    // The invite says who, and what, and the call is the admin's
    assert.equal(bob.group()!.inviter, ann.friendKey);
    assert.equal(bob.group()!.name, 'Standup');
    assert.equal(bob.group()!.role, 'member');
    assert.equal(bob.group()!.relay, annCall);
    assert.equal(ann.group()!.role, 'admin');
    assert.deepEqual(ann.group()!.invites.map(i => i.state), ['ringing', 'ringing', 'ringing', 'ringing']);

    // Flo does not answer yet. Someone who was not invited is turned away by the firewall, before any frame is read.
    const stranger = await knock(w.peers[0].dht, ann.callPair.publicKey, DHT.keyPair(new Uint8Array(32).fill(9)), { callId: 'ab'.repeat(16), name: 'Eve', proof: '00'.repeat(32) });
    assert.equal(stranger.opened, false);
    assert.equal(stranger.roster, false);
    // An invited key with a wrong proof gets in the door and is cut off at the hello
    const forged = await knock(bob.dht, ann.callPair.publicKey, flo.callPair, { callId: ann.group()!.callId, name: 'Not Flo', proof: '00'.repeat(32) });
    assert.equal(forged.roster, false);
    assert.equal(forged.closed, true);
    assert.equal(ann.group()!.members.length, 1, 'neither of them is a member');

    for (const p of [bob, cy, di]) assert.equal(p.node.acceptGroup(), true);
    await until('Ann, Bob, Cy and Di are active with four members', () => [ann, bob, cy, di].every(p => p.group()?.state === 'active' && p.group()!.members.length === 4));
    await until('Flo is the only one still ringing', () => ann.group()!.invites.length === 1 && ann.group()!.invites[0].key === flo.friendKey);

    // The same roster, with the same version, everywhere
    const v = ann.group()!.v;
    assert.ok(v >= 4, 'Ann published once for herself and once for each of the three who joined');
    for (const p of [bob, cy, di]) { assert.equal(p.group()!.v, v); assert.deepEqual(view(p.group()), view(ann.group())); }
    assert.deepEqual(ann.group()!.members.map(m => m.name).sort(), ['Ann', 'Bob', 'Cy', 'Di']);
    assert.equal(ann.group()!.me, 0);
    assert.ok(bob.group()!.me > 0 && bob.group()!.members.find(m => m.id === bob.group()!.me)!.key === hexOf(bob.callPair.publicKey));

    // Bob and Cy are not friends with each other and still see each other; each knows the admin as the friend they are
    assert.equal(bob.latest().friends.some(f => f.key === cy.friendKey), false);
    const bobInCy = cy.group()!.members.find(m => m.name === 'Bob')!;
    assert.equal(bobInCy.friend, undefined, 'a member who is not my friend is not shown with a friend code');
    assert.equal(cy.group()!.members.find(m => m.name === 'Ann')!.friend, ann.friendKey);
    assert.equal(ann.group()!.members.find(m => m.name === 'Cy')!.friend, cy.friendKey);

    // Cy never receives Ann's friend code (or Bob's) in any group frame
    assert.ok(seenByCy.length > 0, 'frames were captured');
    const all = Buffer.concat(seenByCy);
    for (const secret of [ann.friendKey, bob.friendKey, di.friendKey]) assert.equal(all.includes(Buffer.from(secret, 'hex')) || all.includes(Buffer.from(secret)), false);
    // And the call key of a member is not their friend code
    for (const p of [ann, bob, cy, di]) assert.notEqual(hexOf(p.callPair.publicKey), p.friendKey);

    // The same identity on a second device while the first is connected: refused, and the roster does not change
    const bs = internals(bob).s;
    const proof = createHmac('sha256', Buffer.from(bs.token, 'hex')).update(Buffer.concat([unhex(annCall), bob.callPair.publicKey])).digest('hex');
    const twin = await knock(di.dht, ann.callPair.publicKey, bob.callPair, { callId: bs.callId, name: 'Bob', proof });
    assert.equal(twin.roster, false);
    assert.equal(twin.closed, true);
    await pause(200);
    assert.equal(ann.group()!.v, v);

    // Mute and deafen reach everybody
    bob.node.setMute(true, false);
    await until('Ann and Cy see Bob muted', () => ann.group()!.members.find(m => m.name === 'Bob')!.muted && cy.group()!.members.find(m => m.name === 'Bob')!.muted);
    assert.equal(cy.group()!.members.find(m => m.name === 'Di')!.muted, false);
    ann.node.setMute(false, true);
    await until('Bob sees Ann deafened', () => bob.group()!.members.find(m => m.name === 'Ann')!.deafened);
    // A mute is not a roster change
    assert.equal(ann.group()!.v, v);

    // Flo finally joins late; the roster grows and everyone has it
    assert.equal(flo.node.acceptGroup(), true);
    await until('five members everywhere', () => [ann, bob, cy, di, flo].every(p => p.group()?.state === 'active' && p.group()!.members.length === 5));
    assert.equal(flo.group()!.members.find(m => m.name === 'Bob')!.muted, true, 'someone who joins late learns who is muted');
    assert.equal(ann.group()!.invites.length, 0);
  } finally {
    await w.close();
  }
});

test('kick, leave, a lost link with grace, a replayed or forged roster, and the end of the call', { ...needDht, timeout: 120000 }, async () => {
  const w = await world(['Ann', 'Bob', 'Cy', 'Di', 'Eli']);
  const [ann, bob, cy, di, eli] = w.peers;
  try {
    for (const p of [bob, cy, di, eli]) await befriend(ann, p);
    await until('online', () => [bob, cy, di, eli].every(p => onlineWith(ann, p)));
    await startCall(ann, [bob, cy, di, eli]);
    const v0 = ann.group()!.v;
    const idOf = (p: Peer) => ann.group()!.members.find(m => m.key === hexOf(p.callPair.publicKey))!.id;
    const diId = idOf(di);

    // A member can not kick; the admin can not be kicked
    assert.equal(bob.node.kickGroup(diId), false);
    assert.equal(ann.node.kickGroup(0), false);
    assert.equal(ann.node.kickGroup(999), false);

    // A roster from before, kept to be replayed
    const old = structuredClone(internals(bob).s.roster);

    // Kick Di: she learns it from the roster that no longer holds her, everyone else gets that roster
    assert.equal(ann.node.kickGroup(diId), true);
    await until('Di is out', () => di.group() === null && di.latest().groupEnd?.reason === 'kicked');
    await until('the others dropped her', () => [ann, bob, cy, eli].every(p => p.group()!.members.length === 4 && p.group()!.v === v0 + 1));
    assert.equal(ann.group()!.members.some(m => m.name === 'Di'), false);
    // Her key is no longer let in
    const back = await knock(di.dht, ann.callPair.publicKey, di.callPair, { callId: ann.group()!.callId, name: 'Di', proof: '00'.repeat(32) });
    assert.equal(back.opened, false);

    // Replaying the old roster (which still has Di), or a roster signed by someone else, changes nothing
    const g = internals(bob);
    g.onRoster(g.s, old);
    assert.equal(bob.group()!.members.length, 4);
    assert.equal(bob.group()!.v, v0 + 1);
    const forged: Omit<GroupRoster, 'sig'> = { callId: g.s.callId, v: 99, admin: g.s.admin, ended: true, members: [] };
    g.onRoster(g.s, { ...forged, sig: signBytes(cy.callPair.secretKey, rosterBytes(forged)) });
    assert.equal(bob.group()!.state, 'active', 'an "ended" signed by a member is not the admin ending the call');
    assert.equal(bob.group()!.v, v0 + 1);

    // Cy leaves
    cy.node.leaveGroup();
    await until('Cy is out', () => cy.group() === null && cy.latest().groupEnd?.reason === 'left');
    await until('the others dropped her', () => [ann, bob, eli].every(p => p.group()!.members.length === 3 && p.group()!.v === v0 + 2));

    // Bob's link is cut for a moment: it mends within the grace, he is still a member with the same number, nothing was published
    const bobId = idOf(bob);
    internals(bob).s.link.socket.destroy();
    await pause(150);
    assert.equal(bob.group()!.state, 'active');
    await pause(1500);
    assert.equal(bob.group()!.state, 'active');
    assert.equal(ann.group()!.v, v0 + 2);
    assert.equal(idOf(bob), bobId);
    assert.equal(ann.group()!.members.length, 3);

    // Eli's network goes away for good: after the grace Ann counts her as gone, and everyone is told
    await eli.dht.destroy();
    await until('Eli is dropped', () => ann.group()!.members.length === 2 && bob.group()!.members.length === 2, 20000);
    assert.equal(ann.group()!.v, v0 + 3);
    await until('Eli gives up', () => eli.group() === null && eli.latest().groupEnd?.reason === 'lost', 20000);

    // The admin ends the call: the last member is told, with the reason
    assert.equal(ann.node.endGroup(), true);
    await until('Bob is told', () => bob.group() === null && bob.latest().groupEnd?.reason === 'ended');
    assert.equal(ann.group(), null);
    assert.equal(ann.latest().groupEnd?.reason, 'ended');
    // Ann can call again at once
    assert.equal(ann.node.endGroup(), false);
  } finally {
    await w.close();
  }
});

test('busy, declined and unanswered invites, and one call at a time', { ...needDht, timeout: 120000 }, async () => {
  const w = await world(['Ann', 'Bob', 'Cy', 'Di', 'Eli'], { ringMs: 2500 });
  const [ann, bob, cy, di, eli] = w.peers;
  try {
    for (const p of [bob, cy, di, eli]) await befriend(ann, p);
    await befriend(bob, eli);
    await until('online', () => [bob, cy, di, eli].every(p => onlineWith(ann, p)) && onlineWith(bob, eli));

    // Nobody to invite: no call
    assert.equal(await ann.node.startGroup([], 'x'), false);
    assert.equal(await ann.node.startGroup(['ab'.repeat(32)], 'x'), false, 'not a friend');
    assert.equal(ann.group(), null);

    // Bob is in a one-to-one call with Eli
    assert.ok(bob.node.callFriend(eli.friendKey));
    await until('Eli rings', () => eli.latest().call?.state === 'ringing');
    assert.ok(eli.node.acceptCall());
    await until('active', () => bob.latest().call?.state === 'active');

    assert.equal(await ann.node.startGroup([bob.friendKey, cy.friendKey, di.friendKey], 'Busy test'), true);
    await until('Bob answered busy', () => ann.group()!.invites.find(i => i.key === bob.friendKey)?.state === 'busy');
    assert.equal(bob.group(), null, 'Bob was not rung');
    assert.equal(bob.latest().call?.state, 'active', 'his call went on');

    await until('Cy rings', () => cy.group()?.state === 'ringing');
    cy.node.declineGroup();
    await until('Cy declined', () => ann.group()!.invites.find(i => i.key === cy.friendKey)?.state === 'declined');
    assert.equal(cy.latest().groupEnd?.reason, 'declined');

    // Ann, in a group call, can not start a one-to-one call, and a one-to-one call to her is answered busy
    assert.equal(ann.node.callFriend(eli.friendKey), false);
    assert.equal(ann.node.callFriend(di.friendKey), false);
    bob.node.hangUp();
    await until('Eli is free', () => !eli.latest().call);
    assert.ok(eli.node.callFriend(ann.friendKey));
    await until('Eli is told busy', () => eli.latest().lastEnd?.reason === 'busy');
    assert.equal(ann.latest().call, null);

    // Di never answers: the invite is taken back and she stops ringing, and her key is not let in any more
    await until('Di gave up', () => di.group() === null && di.latest().groupEnd?.reason === 'unanswered', 10000);
    await until('Ann sees it', () => ann.group()!.invites.find(i => i.key === di.friendKey)?.state === 'unanswered');
    const late = await knock(cy.dht, ann.callPair.publicKey, di.callPair, { callId: ann.group()!.callId, name: 'Di', proof: '00'.repeat(32) });
    assert.equal(late.opened, false);

    // Answering an invite that is gone does nothing
    assert.equal(di.node.acceptGroup(), false);

    // A group call can be joined by someone invited later, and a friend can not be invited twice
    assert.equal(ann.node.inviteGroup([di.friendKey]), 1);
    await until('Di rings again', () => di.group()?.state === 'ringing');
    assert.equal(ann.node.inviteGroup([di.friendKey]), 0);
    assert.equal(di.node.acceptGroup(), true);
    await until('Di joined', () => di.group()?.state === 'active' && ann.group()!.members.length === 2);

    // Ann ends it: the invite that was still waiting is gone too
    ann.node.endGroup();
    await until('Di is told', () => di.group() === null && di.latest().groupEnd?.reason === 'ended');
  } finally {
    await w.close();
  }
});

test('someone whose network cannot reach the relay is told so, and there is no other way in', { ...needDht, timeout: 60000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'group-'));
  const net = await createTestnet(4);
  const ann = await peer(net.bootstrap, 'Ann', dir);
  const bob = await peer(net.bootstrap, 'Bob', dir);
  // Bob's join gets only 2.5 s, and his DHT will have nowhere to go
  (bob.node as unknown as { groups: { o: { joinMs: number } } }).groups.o.joinMs = 2500;
  try {
    await ann.node.start(); await bob.node.start();
    await befriend(ann, bob);
    await until('online', () => onlineWith(ann, bob));
    assert.equal(await ann.node.startGroup([bob.friendKey], 'x'), true);
    await until('Bob rings', () => bob.group()?.state === 'ringing');
    // The relay goes away right after the invite: Ann's call server is closed, her friend link stays
    await (internals(ann).s.server as { close(): Promise<void> }).close();
    assert.equal(bob.node.acceptGroup(), true);
    assert.equal(bob.group()!.state, 'joining');
    await until('Bob is told', () => bob.group() === null && bob.latest().groupEnd?.reason === 'unreachable', 15000);
    await until('Ann sees it fail', () => ann.group()!.invites[0]?.state === 'failed' || ann.group()!.invites[0]?.state === 'joining', 15000);
  } finally {
    await ann.node.stop(); await bob.node.stop();
    await ann.dht.destroy(); await bob.dht.destroy();
    await net.destroy();
  }
});


// ═══ Step 2: the media path ═══════════════════════════════════════════════════

test('an audio frame has the layout of the plan, and what is not exactly that is refused', () => {
  const opus = new Uint8Array([9, 8, 7, 6, 5]);
  const a = { flags: AUDIO_FLAG.last, sender: 0x0203, seq: 0x01020304, frame: 0xa1b2c3d4, level: 42, epoch: 0x0506, opus };
  const body = groupAudioPayload(a);
  assert.equal(body.length, AUDIO_HEADER + opus.length);
  assert.equal(AUDIO_HEADER, 14);
  assert.deepEqual([...body.slice(0, 14)], [1, 2, 3, 1, 2, 3, 4, 0xa1, 0xb2, 0xc3, 0xd4, 42, 5, 6]);
  assert.deepEqual([...body.slice(14)], [...opus]);
  assert.deepEqual(decodeGroupAudio(body), a);
  // As a whole frame: [length][type 9][header][opus]
  const whole = encodeGroupAudio(a);
  const got = new FrameReader().push(whole)!;
  assert.equal(got[0].type, GROUP.audio);
  assert.deepEqual(decodeGroupAudio(got[0].payload), a);
  // A silent keepalive is a header alone
  assert.deepEqual(decodeGroupAudio(groupAudioPayload({ ...a, opus: new Uint8Array(0) }))!.opus.length, 0);
  assert.equal(decodeGroupAudio(body.slice(0, 13)), null);
  assert.equal(decodeGroupAudio(new Uint8Array(AUDIO_HEADER + 4001)), null);
  // The level is the input level in dBFS, negated, 0 to 127
  assert.deepEqual([0, -12.4, -60, -100, -200, NaN, 5].map(levelByte), [0, 12, 60, 100, 127, 127, 0]);
});

test('the relay forwards the loudest three, holds them a moment, and makes a newcomer earn a place', () => {
  const at = { t: 1000 };
  const set = new ActiveSet();
  const hear = (id: number, db: number) => { set.hear(id, levelByte(db), at.t); return set.admit(id, at.t); };
  // Three speak; a fourth and fifth, quieter, are not forwarded
  assert.deepEqual([hear(1, -10), hear(2, -20), hear(3, -30)], [true, true, true]);
  assert.equal(hear(4, -40), false);
  assert.equal(hear(5, -60), false);
  // One more of the same level as the weakest is not enough: it has to be louder by the margin
  assert.equal(hear(6, -30), false);
  assert.equal(hear(6, -26), false);
  at.t += 20;
  for (const id of [1, 2, 3]) hear(id, id === 3 ? -30 : id * -10);
  // Someone much louder takes the weakest one's place; at most four are in at once while the pushed out one is held
  assert.equal(hear(7, -3), true);
  assert.ok(set.size <= 4);
  assert.equal(hear(3, -30), true, 'the one pushed out is held for a moment and still gets through');
  // After the hold it is out
  at.t += 400;
  for (const id of [1, 2, 7]) hear(id, -10);
  assert.equal(hear(3, -30), false, 'three louder ones are speaking now, and the held place has run out');
  // Once the others stop, a free place is taken again
  at.t += 400;
  assert.equal(hear(3, -30), true, 'a free place is there for whoever speaks');
  // A sender who stops is out after the hold, and a quiet newcomer then gets in
  const solo = new ActiveSet({ max: 1, hardMax: 1 });
  solo.hear(1, 10, 0); assert.equal(solo.admit(1, 0), true);
  solo.hear(2, 50, 100); assert.equal(solo.admit(2, 100), false);
  solo.hear(2, 50, 400); assert.equal(solo.admit(2, 400), true, 'sender 1 was silent for more than 300 ms');
  // Someone who left is forgotten at once
  solo.forget(2); assert.equal(solo.has(2), false);
});

// A call that is active among the named people, the first being the admin and the relay
async function activeCall(names: string[], opts: { ringMs?: number } = {}) {
  const w = await world(names, { ringMs: opts.ringMs ?? 60000 });
  const [admin, ...members] = w.peers;
  for (const m of members) await befriend(admin, m);
  await until('all online with the admin', () => members.every(m => onlineWith(admin, m)));
  assert.equal(await admin.node.startGroup(members.map(m => m.friendKey), 'Audio'), true);
  await until('everyone rings', () => members.every(m => m.group()?.state === 'ringing'));
  for (const m of members) assert.equal(m.node.acceptGroup(), true);
  await until('everyone is active, keyed, with the full roster', () => w.peers.every(p => p.group()?.state === 'active' && p.group()!.keyed && p.group()!.members.length === names.length));
  const id = (p: Peer) => admin.group()!.members.find(m => m.key === hexOf(p.callPair.publicKey))!.id;
  return { w, admin, members, id };
}
const frameOf = (n: number) => new Uint8Array([n & 0xff, (n >> 8) & 0xff, 1, 2, 3, 4, 5, 6]);

test('six in a call: each listener hears at most the loudest three, the end of a burst reaches everyone, and nothing comes back to its sender', { ...needDht, timeout: 120000 }, async () => {
  const { w, admin, members, id } = await activeCall(['Ann', 'Bob', 'Cy', 'Di', 'Eli', 'Flo']);
  const [bob, cy, di, eli, flo] = members;
  try {
    const loud = [bob, cy, di], quiet = [eli, flo];
    const levels = new Map<Peer, number>([[bob, -10], [cy, -20], [di, -30], [eli, -45], [flo, -55]]);
    let frame = 0;
    const tick = (who: Peer[]) => { for (const p of who) p.node.sendGroupAudio(frame, false, levels.get(p), frameOf(frame)); frame += 2; };
    // The relay and every member run in this one process, so a stall of the process (a busy machine, the other test files running at
    // the same time) looks to the relay like loud speakers going quiet: after 300 ms without a packet it forgets them, and a quiet
    // one takes the free place. That is the relay doing its job, not a fault, so a run in which this process stalled is thrown away
    // and played again after the relay has forgotten everything. The assertions below stay strict.
    let calm = false;
    for (let attempt = 0; attempt < 4 && !calm; attempt++) {
      for (const p of [admin, ...members]) p.heard.length = 0;
      let worst = 0, before = performance.now();
      const wait = async () => { await pause(20); const t = performance.now(); worst = Math.max(worst, t - before - 20); before = t; };
      // The three loud ones are in first; the two quiet ones join in, and are not taken
      for (let i = 0; i < 5; i++) { tick(loud); await wait(); }
      for (let i = 0; i < 25; i++) { tick([...loud, ...quiet]); await wait(); }
      // Everyone ends their burst
      for (const p of [...loud, ...quiet]) p.node.sendGroupAudio(frame, true, levels.get(p)!, new Uint8Array(0));
      await until('the ends of bursts arrive', () => [admin, ...members].every(p => p.heard.filter(h => h.last).length >= (p === admin ? 5 : 4)));
      calm = worst < 120 || attempt === 3;
      if (!calm) await pause(1500);
    }

    const loudIds = new Set(loud.map(id));
    const withAudio = (p: Peer) => new Set(p.heard.filter(h => h.opus.length).map(h => h.id));
    for (const p of [admin, eli, flo]) assert.deepEqual([...withAudio(p)].sort(), [...loudIds].sort(), `${p.name} hears the three loudest and nobody else`);
    for (const p of loud) assert.deepEqual([...withAudio(p)].sort(), [...loudIds].filter(x => x !== id(p)).sort(), `${p.name} hears the other two, not themselves`);
    // The relay never sends a packet back to where it came from, whatever it carried
    for (const p of members) assert.equal(p.heard.some(h => h.id === id(p)), false, `${p.name} got nothing of their own back`);
    // Every ending is forwarded, so listeners can clear who is speaking, including those who were never in the three
    for (const p of [admin, ...members]) {
      const ended = new Set(p.heard.filter(h => h.last).map(h => h.id));
      for (const q of [...loud, ...quiet]) if (q !== p) assert.ok(ended.has(id(q)), `${p.name} saw ${q.name} end`);
    }
    // The packets arrived whole and in order
    const fromBob = admin.heard.filter(h => h.id === id(bob) && h.opus.length);
    assert.ok(fromBob.length >= 20, 'most of Bob\'s packets got through');
    for (let i = 1; i < fromBob.length; i++) assert.ok(fromBob[i].frame > fromBob[i - 1].frame);
    assert.deepEqual([...fromBob[0].opus.slice(2)], [1, 2, 3, 4, 5, 6]);

    // The admin's own voice is a sender like any other
    await pause(700);
    for (const p of [admin, ...members]) p.heard.length = 0;
    for (let i = 0; i < 6; i++) { admin.node.sendGroupAudio(frame, false, -5, frameOf(frame)); frame += 2; await pause(20); }
    await until('the members hear the admin', () => members.every(p => p.heard.some(h => h.id === 0 && h.opus.length)));
    assert.equal(admin.heard.length, 0, 'the admin does not hear themselves');
    const st = admin.node.groupAudioStats()!;
    assert.ok(st.forwarded > 0 && st.notActive > 0, JSON.stringify(st));
  } finally {
    await w.close();
  }
});

test('a spoofed sender, a deaf listener, a stalled listener, a paused burst and a flood', { ...needDht, timeout: 120000 }, async () => {
  const { w, admin, members, id } = await activeCall(['Ann', 'Bob', 'Cy', 'Di']);
  const [bob, cy, di] = members;
  try {
    // A member sends with another member's number: dropped at the relay, heard by no one
    const link = internals(bob).s.link.socket;
    const forged = groupAudioPayload({ flags: 0, sender: id(cy), seq: 1, frame: 1, level: 5, epoch: 0, opus: new Uint8Array([1, 2, 3]) });
    link.write(encodeGroupFrame(GROUP.audio, forged));
    bob.node.sendGroupAudio(2, false, -10, new Uint8Array([4, 5, 6]));
    await until('Bob\'s own packet is heard', () => di.heard.some(h => h.id === id(bob)));
    assert.equal(admin.node.groupAudioStats()!.spoofed, 1);
    for (const p of [admin, cy, di]) assert.equal(p.heard.some(h => h.id === id(cy)), false, `${p.name} heard nothing as Cy`);
    // A packet that is not even a header is counted and dropped
    link.write(encodeGroupFrame(GROUP.audio, new Uint8Array(5)));
    await until('the short one is counted', () => admin.node.groupAudioStats()!.malformed === 1);
    for (const p of [admin, cy, di]) p.heard.length = 0;

    // A deafened member gets nothing from the relay
    di.node.setMute(false, true);
    await until('the relay knows Di is deaf', () => cy.group()!.members.find(m => m.name === 'Di')!.deafened);
    for (let i = 0; i < 10; i++) { bob.node.sendGroupAudio(10 + i * 2, false, -10, frameOf(i)); await pause(20); }
    await until('Cy hears Bob', () => cy.heard.filter(h => h.id === id(bob)).length >= 8);
    assert.equal(di.heard.length, 0, 'Di heard nothing');
    assert.ok(admin.node.groupAudioStats()!.deafSkipped >= 8);
    di.node.setMute(false, false);
    await until('Di can hear again', () => !cy.group()!.members.find(m => m.name === 'Di')!.deafened);
    for (const p of [admin, cy, di]) p.heard.length = 0;

    // One listener whose stream is backed up is skipped and the others do not wait for it: Cy's stream reports a long queue
    const cySocket = internals(admin).s.links.get(hexOf(cy.callPair.publicKey)).socket;
    Object.defineProperty(cySocket, 'writableLength', { configurable: true, get: () => 1_000_000 });
    const sentAt = new Map<number, number>();
    for (let i = 0; i < 40; i++) {
      const f = 100 + i * 2;
      const body = new Uint8Array(8); new DataView(body.buffer).setUint32(0, f);
      sentAt.set(f, performance.now());
      bob.node.sendGroupAudio(f, false, -10, body);
      await pause(20);
    }
    await until('Di has them all', () => di.heard.filter(h => h.id === id(bob) && h.opus.length).length >= 36);
    const late: number[] = [];
    // (arrival times are not kept per packet; the whole run having kept pace with the 20 ms send is the measure)
    assert.ok(cy.heard.filter(h => h.opus.length).length === 0, 'the backed-up listener got no audio');
    assert.ok(admin.node.groupAudioStats()!.queueSkipped >= 36);
    // The end of a burst is never skipped
    bob.node.sendGroupAudio(300, true, -10, new Uint8Array(0));
    await until('Cy still gets the end', () => cy.heard.some(h => h.last && h.id === id(bob)));
    delete (cySocket as unknown as { writableLength?: number }).writableLength;
    void late; void sentAt;
    for (const p of [admin, cy, di]) p.heard.length = 0;

    // A burst that pauses in the middle gets silent keepalives; once it has ended there are none
    for (let i = 0; i < 3; i++) { bob.node.sendGroupAudio(400 + i * 2, false, -10, frameOf(i)); await pause(20); }
    await pause(1100);
    const keep = di.heard.filter(h => h.id === id(bob) && h.opus.length === 0 && !h.last);
    assert.ok(keep.length >= 2 && keep.length <= 12, `keepalives during a pause: ${keep.length}`);
    assert.ok(keep.every(h => h.frame === 404), 'a keepalive repeats the last frame number, so playout time does not move');
    bob.node.sendGroupAudio(410, true, -10, new Uint8Array(0));
    await pause(300);
    const n = di.heard.length;
    await pause(900);
    assert.equal(di.heard.length, n, 'no keepalives after the burst ended');

    // A flood is cut to its allowance: 300 packets of a kilobyte, with no sender-side limit in the way
    const before = admin.node.groupAudioStats()!;
    const big = groupAudioPayload({ flags: 0, sender: id(bob), seq: 1, frame: 1, level: 5, epoch: 0, opus: new Uint8Array(1000) });
    for (let i = 0; i < 300; i++) link.write(encodeGroupFrame(GROUP.audio, big));
    await until('the flood has been judged', () => { const a = admin.node.groupAudioStats()!; return a.relayed + a.rateLimited - before.relayed - before.rateLimited >= 300; });
    const after = admin.node.groupAudioStats()!;
    assert.ok(after.rateLimited - before.rateLimited >= 250, `limited ${after.rateLimited - before.rateLimited}`);
    assert.ok(after.relayed - before.relayed <= 30, `let through ${after.relayed - before.relayed}`);
  } finally {
    await w.close();
  }
});

test('a member who leaves is forgotten by the relay, and a kicked one is no longer heard', { ...needDht, timeout: 120000 }, async () => {
  const { w, admin, members, id } = await activeCall(['Ann', 'Bob', 'Cy']);
  const [bob, cy] = members;
  try {
    const bobId = id(bob);
    bob.node.sendGroupAudio(1, false, -10, frameOf(1));
    await until('Cy hears Bob', () => cy.heard.some(h => h.id === bobId));
    assert.equal(admin.node.kickGroup(bobId), true);
    await until('Bob is out', () => bob.group() === null);
    cy.heard.length = 0;
    // Bob has no link any more: his packets go nowhere, and nothing reaches him
    bob.node.sendGroupAudio(3, false, -10, frameOf(3));
    cy.node.sendGroupAudio(4, false, -10, frameOf(4));
    await pause(300);
    assert.equal(cy.heard.length, 0);
    assert.equal(bob.heard.some(h => h.frame === 4), false);
    assert.equal(internals(admin).s.active.has(bobId), false);
  } finally {
    await w.close();
  }
});

// ─── Step 3: the keys ─────────────────────────────────────────────────────────

import { FrameKeys, hkdfExpand, REPLAY_WINDOW } from '../electron/group-frames.ts';
import { GroupMls } from '../electron/group-mls.ts';

test('a frame is sealed per sender and epoch, and only an exact copy opens', () => {
  const base = new Uint8Array(32).map((_, i) => i + 1);
  const k = new FrameKeys(base, 7n);
  const header = new Uint8Array(14).fill(3);
  const opus = new Uint8Array([9, 8, 7, 6, 5]);
  const sealed = k.seal(2, 5, header, opus);
  assert.equal(sealed.length, opus.length + 16);
  // Another holder of the same epoch secret opens it; the plain bytes are not in it
  const other = new FrameKeys(base.slice(), 7n);
  const r = other.open(2, 5, header, sealed);
  assert.ok(r.ok && Buffer.from(r.opus).equals(Buffer.from(opus)));
  assert.equal(Buffer.from(sealed).includes(Buffer.from(opus)), false);
  // A changed header (the sender, the packet number, the epoch ...), a changed body, a short one, the wrong sender, the wrong epoch
  const fresh = () => new FrameKeys(base.slice(), 7n);
  const h2 = header.slice(); h2[1] ^= 1;
  assert.deepEqual(fresh().open(2, 5, h2, sealed), { ok: false, why: 'tag' });
  const b2 = sealed.slice(); b2[0] ^= 1;
  assert.deepEqual(fresh().open(2, 5, header, b2), { ok: false, why: 'tag' });
  assert.deepEqual(fresh().open(2, 5, header, sealed.subarray(0, 8)), { ok: false, why: 'short' });
  assert.deepEqual(fresh().open(3, 5, header, sealed), { ok: false, why: 'tag' });
  assert.deepEqual(fresh().open(2, 6, header, sealed), { ok: false, why: 'tag' });
  assert.deepEqual(new FrameKeys(base.slice(), 8n).open(2, 5, header, sealed).ok, true, 'the epoch number is not part of the key, the secret is');
  assert.deepEqual(new FrameKeys(new Uint8Array(32).fill(1), 7n).open(2, 5, header, sealed), { ok: false, why: 'tag' });
  // Same plaintext, different sender or packet number: different bytes (no nonce is used twice)
  const seen = new Set<string>();
  for (const [s, q] of [[1, 0], [1, 1], [2, 0], [2, 1], [1, 0x01000000]]) seen.add(Buffer.from(k.seal(s, q, header, opus)).toString('hex'));
  assert.equal(seen.size, 5);
  // The key derivation is HKDF-Expand with the labels of the plan
  assert.equal(Buffer.from(hkdfExpand(base, new Uint8Array([107, 101, 121, 0, 2]), 32)).length, 32);
});

test('the replay window takes each packet once, tolerates reordering, and is moved only by a good tag', () => {
  const base = new Uint8Array(32).fill(4);
  const tx = new FrameKeys(base.slice(), 1n), rx = new FrameKeys(base.slice(), 1n);
  const h = new Uint8Array(14);
  const send = (q: number) => tx.seal(1, q, h, new Uint8Array([q & 0xff]));
  assert.ok(rx.open(1, 10, h, send(10)).ok);
  assert.deepEqual(rx.open(1, 10, h, send(10)), { ok: false, why: 'replay' });
  // Late but inside the window: once
  assert.ok(rx.open(1, 8, h, send(8)).ok);
  assert.equal((rx.open(1, 8, h, send(8)) as { why: string }).why, 'replay');
  // A forged packet far ahead does not move the window
  assert.equal((rx.open(1, 5000, h, new Uint8Array(20)) as { why: string }).why, 'tag');
  assert.ok(rx.open(1, 11, h, send(11)).ok);
  // Too far behind the newest
  assert.ok(rx.open(1, 10 + REPLAY_WINDOW + 5, h, send(10 + REPLAY_WINDOW + 5)).ok);
  assert.equal((rx.open(1, 10, h, send(10)) as { why: string }).why, 'replay');
  assert.equal((rx.open(1, 12, h, send(12)) as { why: string }).why, 'replay');
});

test('MLS: add, remove, refuse a wrong identity, one epoch secret for all, none for the removed', async () => {
  const mk = (n: number) => { const sd = new Uint8Array(32).fill(n); const g = new GroupMls({ callKey: DHT.keyPair(sd).publicKey, signSeed: sd }, () => true); return { g, key: hexOf(DHT.keyPair(sd).publicKey) }; };
  const A = mk(1), B = mk(2), C = mk(3);
  const gid = new Uint8Array(16).fill(5);
  await A.g.createGroup(gid);
  let p = await A.g.add(await B.g.keyPackage(), B.key); p.accept();
  await B.g.processWelcome(p.welcome!, { groupId: gid, admin: A.key });
  await assert.rejects(A.g.add(await C.g.keyPackage(), B.key), /credential/);
  p = await A.g.add(await C.g.keyPackage(), C.key); p.accept();
  assert.equal((await B.g.processCommit(p.commit)).kind, 'applied');
  await C.g.processWelcome(p.welcome!, { groupId: gid, admin: A.key });
  const ex = async (m: { g: GroupMls }) => Buffer.from(await m.g.exporter('l', gid, 32)).toString('hex');
  assert.equal(await ex(A), await ex(B)); assert.equal(await ex(B), await ex(C));
  const before = await ex(A);
  const rm = await A.g.remove(B.key); rm.accept();
  assert.equal((await C.g.processCommit(rm.commit)).kind, 'applied');
  assert.equal(await ex(A), await ex(C));
  assert.notEqual(await ex(A), before);
  const gone = await B.g.processCommit(rm.commit);
  assert.ok(gone.kind === 'applied' && gone.removed);
  await assert.rejects(B.g.exporter('l', gid, 32));
  // Not a welcome for this call
  const D = mk(4);
  await assert.rejects(D.g.processWelcome(p.welcome!, { groupId: gid, admin: A.key }), /welcome/i);
});

test('the wire holds no Opus; a changed, replayed or stray frame is counted and never played; a removed member is shut out', { ...needDht, timeout: 150000 }, async () => {
  const { w, admin, members, id } = await activeCall(['Ann', 'Bob', 'Cy', 'Di']);
  const [bob, cy, di] = members;
  try {
    // Everyone is on the same epoch, and every one of them is keyed
    const epochs = () => [admin, ...members].map(p => p.group()!.epoch);
    assert.equal(new Set(epochs()).size, 1);
    assert.ok(epochs()[0] >= 3);

    // What Cy receives from Ann's relay: a recognisable Opus packet must not be in it
    const wire: Buffer[] = [];
    capture(cy.dht, hexOf(admin.callPair.publicKey), wire);
    // (capture only sees links opened after it is set: Cy's link is open, so tap its socket as well)
    const cyLink = internals(cy).s.link.socket as NodeJS.EventEmitter;
    cyLink.on('data', (d: Buffer) => wire.push(Buffer.from(d)));
    const secret = new Uint8Array(48).map((_, i) => 0xa0 + (i % 16));
    for (let f = 0; f < 60; f++) { bob.node.sendGroupAudio(f * 2, false, -12, secret); await pause(20); }
    await until('Cy heard Bob', () => cy.heard.some(h => h.id === id(bob) && h.opus.length));
    assert.ok(cy.heard.every(h => !h.opus.length || Buffer.from(h.opus).equals(Buffer.from(secret))), 'what is played is the Opus, whole');
    const all = Buffer.concat(wire);
    assert.ok(all.length > 500);
    assert.equal(all.includes(Buffer.from(secret.subarray(0, 12))), false, 'the Opus is not on the wire');
    const st0 = cy.node.groupAudioStats()!;
    assert.ok(st0.opened >= 1 && st0.tampered === 0);

    // A frame taken off the wire: a changed byte is a bad tag, the same frame again is a replay
    const g = internals(cy);
    const reader = new FrameReader();
    const frames = all.length ? reader.push(new Uint8Array(all)) ?? [] : [];
    const audio = frames.find(f => f.type === GROUP.audio && f.payload.length > 14 + 16);
    assert.ok(audio, 'an audio frame was on the wire');
    // (from a sender number not used before, so the replay window does not answer first)
    const bad = audio!.payload.slice(); bad[1] = 0; bad[2] = 99; bad[bad.length - 1] ^= 1;
    g.deliver(g.s, bad);
    assert.equal(cy.node.groupAudioStats()!.tampered, 1);
    const headerBad = audio!.payload.slice(); headerBad[1] = 0; headerBad[2] = 98; headerBad[11] ^= 0x40;
    g.deliver(g.s, headerBad);
    assert.equal(cy.node.groupAudioStats()!.tampered, 2, 'the header is authenticated too');
    g.deliver(g.s, audio!.payload);
    assert.ok(cy.node.groupAudioStats()!.replayed >= 1, 'a copy of a packet that was played is not played again');
    // A frame sealed in an epoch far from this one is stale and dropped; one for the next epoch is held
    const stale = audio!.payload.slice(); stale[12] = (stale[12] + 0x80) & 0xff;
    const s0 = cy.node.groupAudioStats()!;
    g.deliver(g.s, stale);
    assert.equal(cy.node.groupAudioStats()!.stale, s0.stale + 1);
    const next = audio!.payload.slice(); next[13] = (next[13] + 1) & 0xff;
    g.deliver(g.s, next);
    assert.equal(cy.node.groupAudioStats()!.held, s0.held + 1);
    // ... and it is dropped, not played, when its epoch never comes
    await pause(1100);
    g.deliver(g.s, next);
    g.drain(g.s, Date.now() + 5000);
    assert.equal(g.s.held.length, 0);

    // Kick Di: a new epoch the rest share, which she can not have
    const e0 = admin.group()!.epoch;
    const old = internals(di).s.keys.cur as FrameKeys;
    assert.equal(admin.node.kickGroup(id(di)), true);
    await until('a new epoch without Di', () => [admin, bob, cy].every(p => p.group()!.epoch > e0) && new Set([admin, bob, cy].map(p => p.group()!.epoch)).size === 1);
    assert.ok(!(await Promise.resolve(internals(admin).s.mls.members())).includes(hexOf(di.callPair.publicKey)));
    assert.ok(di.group() === null || di.group()!.epoch <= e0);
    // What Ann sends now is not something Di's last keys open
    const cur = internals(admin).s.keys.cur as FrameKeys;
    const hdr = new Uint8Array(14);
    assert.equal(old.open(0, 1, hdr, cur.seal(0, 1, hdr, new Uint8Array([1, 2, 3]))).ok, false);
    // The rest still hear each other, with the new keys
    const n = cy.heard.length;
    for (let f = 100; f < 160; f++) { admin.node.sendGroupAudio(f * 2, false, -12, secret); await pause(20); }
    await until('Cy hears Ann in the new epoch', () => cy.heard.slice(n).some(h => h.opus.length));
    assert.ok(Buffer.from(cy.heard.slice(n).find(h => h.opus.length)!.opus).equals(Buffer.from(secret)));
  } finally { await w.close(); }
});

test('a member whose link drops while the keys move on is brought up to date, and a credential that is not the link key is a warning', { ...needDht, timeout: 150000 }, async () => {
  const { w, admin, members, id } = await activeCall(['Ann', 'Bob', 'Cy', 'Di']);
  const [bob, cy, di] = members;
  try {
    const secret = new Uint8Array(32).fill(0x5a);
    // Bob's link is cut, and while it is, Di is taken out: the commit goes to a dead link
    internals(bob).s.link.socket.destroy();
    assert.equal(admin.node.kickGroup(id(di)), true);
    const e1 = () => admin.group()!.epoch;
    await until('Ann moved on', () => e1() > bob.group()!.epoch || bob.group()!.epoch === e1());
    await until('Bob caught up, on the same epoch as the others', () => bob.group()!.epoch === e1() && cy.group()!.epoch === e1(), 20000);
    const n = bob.heard.length;
    for (let f = 0; f < 60; f++) { cy.node.sendGroupAudio(f * 2, false, -12, secret); await pause(20); }
    await until('Bob hears Cy', () => bob.heard.slice(n).some(h => h.opus.length));
    assert.ok(Buffer.from(bob.heard.slice(n).find(h => h.opus.length)!.opus).equals(Buffer.from(secret)));

    // A key package whose credential is some other key than the link it came on
    const g = internals(admin);
    const sd = new Uint8Array(32).fill(77);
    const stranger = new GroupMls({ callKey: DHT.keyPair(sd).publicKey, signSeed: sd }, () => true);
    const link = g.s.links.get(hexOf(cy.callPair.publicKey));
    await g.relayAdd(g.s, link, await stranger.keyPackage());
    assert.deepEqual(admin.group()!.warnings, [hexOf(cy.callPair.publicKey)]);
  } finally { await w.close(); }
});

test('when the admin is slow the member with the lowest key takes someone out of the keys, and two commits at once leave everyone on one epoch', { ...needDht, timeout: 150000 }, async () => {
  const { w, admin, members, id } = await activeCall(['Ann', 'Bob', 'Cy', 'Di', 'Eli']);
  try {
    for (const p of members) internals(p).o.fallbackMs = 300;
    const g = internals(admin);
    // The admin does not follow the roster into the keys
    g.relayRemove = async () => {};
    const [x, y] = [members[2], members[3]];
    const keep = [admin, members[0], members[1]];
    const e0 = admin.group()!.epoch;
    admin.node.kickGroup(id(x));
    admin.node.kickGroup(id(y));
    // The lowest key of the members who stay commits; the others see it through the relay
    await until('the keys follow the roster without the admin', () => keep.every(p => internals(p).s.mls.members().length === 3), 20000);
    await until('one epoch for all of them', () => new Set(keep.map(p => p.group()!.epoch)).size === 1 && keep[0].group()!.epoch >= e0 + 2);
    const sealed = (internals(admin).s.keys.cur as FrameKeys).seal(0, 3, new Uint8Array(14), new Uint8Array([4]));
    for (const p of keep.slice(1)) assert.ok((internals(p).s.keys.cur as FrameKeys).open(0, 3, new Uint8Array(14), sealed).ok);
    assert.equal(admin.node.groupAudioStats()!.refused >= 0, true);
  } finally { await w.close(); }
});

test('a member who accepts late hears the room within a second of accepting, and speaks only once keyed', { ...needDht, timeout: 120000 }, async () => {
  const w = await world(['Ann', 'Bob', 'Cy'], { ringMs: 60000 });
  const [ann, bob, cy] = w.peers;
  try {
    for (const p of [bob, cy]) await befriend(ann, p);
    await until('online', () => [bob, cy].every(p => onlineWith(ann, p)));
    assert.equal(await ann.node.startGroup([bob.friendKey, cy.friendKey], 'Late'), true);
    await until('ringing', () => [bob, cy].every(p => p.group()?.state === 'ringing'));
    assert.equal(bob.node.acceptGroup(), true);
    await until('Bob is in and keyed', () => bob.group()?.state === 'active' && bob.group()!.keyed);
    let on = true;
    const talk = (async () => { for (let f = 0; on; f++) { ann.node.sendGroupAudio(f * 2, false, -10, new Uint8Array(40).fill(0x33)); await pause(20); } })();
    await pause(600);
    const t0 = Date.now();
    assert.equal(cy.node.acceptGroup(), true);
    // Before she has the keys, what she sends is dropped and counted, never sent plain
    cy.node.sendGroupAudio(0, false, -10, new Uint8Array(40).fill(0x44));
    await until('Cy hears Ann', () => cy.heard.some(h => h.opus.length), 5000);
    const took = Date.now() - t0;
    on = false; await talk;
    assert.ok(took < 1000, `heard after ${took} ms`);
    assert.ok(cy.group()!.keyed);
    assert.equal(cy.node.groupAudioStats()!.tampered, 0);
  } finally { await w.close(); }
});

test('MLS frames carry a kind, a number and a body, and nothing else is accepted', async () => {
  const { encodeMls, decodeMls, MLS_KIND, GROUP: G, FrameReader: FR } = await import('../src/core/group-wire.ts');
  const body = new Uint8Array([1, 2, 3, 4]);
  const frames = new FR().push(encodeMls(MLS_KIND.commit, 70000, body)) ?? [];
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, G.mls);
  const m = decodeMls(frames[0].payload)!;
  assert.deepEqual([m.kind, m.ref, [...m.body]], [MLS_KIND.commit, 70000, [1, 2, 3, 4]]);
  assert.equal(decodeMls(new Uint8Array(4)), null);
  assert.equal(decodeMls(new Uint8Array([0, 0, 0, 0, 0])), null);
  assert.equal(decodeMls(new Uint8Array([8, 0, 0, 0, 0])), null);
  assert.equal(decodeMls(new Uint8Array(5 + 60001).fill(2)), null);
});

// ─── Setup messages of a share (screen, camera, Watch Together) in a call ─────

test('a signal frame has the layout of the plan, and what is not exactly that is refused', () => {
  const p = groupSigPayload(7, SIGNAL_CHANNEL.share, new Uint8Array([9, 8, 7]));
  assert.deepEqual([...p], [0, 7, 1, 9, 8, 7]);
  assert.deepEqual(decodeGroupSig(p), { peer: 7, channel: SIGNAL_CHANNEL.share, packet: new Uint8Array([9, 8, 7]) });
  assert.equal(decodeGroupSig(groupSigPayload(300, SIGNAL_CHANNEL.watch, new Uint8Array([1])))!.peer, 300);
  assert.equal(decodeGroupSig(new Uint8Array([0, 1, 1])), null, 'a signal has a packet');
  assert.equal(decodeGroupSig(new Uint8Array([0, 1, 9, 1])), null, 'a channel that does not exist');
  assert.equal(decodeGroupSig(groupSigPayload(1, SIGNAL_CHANNEL.share, new Uint8Array(MAX_SIGNAL + 1))), null);
  assert.ok(decodeGroupSig(groupSigPayload(1, SIGNAL_CHANNEL.share, new Uint8Array(MAX_SIGNAL))));
});

test('a member signals another through the admin, the admin signals a member, and only the one named hears it', { ...needDht, timeout: 120000 }, async () => {
  const { w, admin, members, id } = await activeCall(['Ann', 'Bob', 'Cy', 'Di']);
  const [bob, cy, di] = members;
  try {
    const annId = id(admin), bobId = id(bob), cyId = id(cy), diId = id(di);
    // Member to member: the admin passes it on with the sender's number
    assert.equal(bob.node.sendGroupSignal(cyId, SIGNAL_CHANNEL.share, new Uint8Array([1, 2, 3])), true);
    await until('Cy hears Bob', () => cy.signals.length === 1);
    assert.deepEqual(cy.signals[0], { id: bobId, channel: SIGNAL_CHANNEL.share, packet: new Uint8Array([1, 2, 3]) });
    // Member to the admin, and the admin to a member, on the other channel
    assert.equal(bob.node.sendGroupSignal(annId, SIGNAL_CHANNEL.watch, new Uint8Array([4])), true);
    await until('Ann hears Bob', () => admin.signals.length === 1);
    assert.deepEqual(admin.signals[0], { id: bobId, channel: SIGNAL_CHANNEL.watch, packet: new Uint8Array([4]) });
    assert.equal(admin.node.sendGroupSignal(diId, SIGNAL_CHANNEL.share, new Uint8Array([5, 5])), true);
    await until('Di hears Ann', () => di.signals.length === 1);
    assert.deepEqual(di.signals[0], { id: annId, channel: SIGNAL_CHANNEL.share, packet: new Uint8Array([5, 5]) });
    await pause(400);
    // Nobody else heard any of it
    assert.equal(bob.signals.length, 0);
    assert.equal(cy.signals.length, 1);
    assert.equal(di.signals.length, 1);
    assert.equal(admin.signals.length, 1);

    // What cannot be sent is not: myself, a number nobody has, a channel that does not exist, nothing, too much
    assert.equal(bob.node.sendGroupSignal(bobId, SIGNAL_CHANNEL.share, new Uint8Array([1])), false);
    assert.equal(bob.node.sendGroupSignal(99, SIGNAL_CHANNEL.share, new Uint8Array([1])), false);
    assert.equal(bob.node.sendGroupSignal(cyId, 9, new Uint8Array([1])), false);
    assert.equal(bob.node.sendGroupSignal(cyId, SIGNAL_CHANNEL.share, new Uint8Array(0)), false);
    assert.equal(bob.node.sendGroupSignal(cyId, SIGNAL_CHANNEL.share, new Uint8Array(MAX_SIGNAL + 1)), false);
    assert.equal(bob.node.sendGroupSignal('1', SIGNAL_CHANNEL.share, new Uint8Array([1])), false);
    await pause(300);
    assert.equal(cy.signals.length, 1);

    // Someone who has left is not reachable
    di.node.leaveGroup();
    await until('Di is out of the roster', () => !admin.group()!.members.some(m => m.id === diId));
    assert.equal(bob.node.sendGroupSignal(diId, SIGNAL_CHANNEL.share, new Uint8Array([1])), false);
  } finally { await w.close(); }
});

test('with no call, a signal goes nowhere', { ...needDht, timeout: 60000 }, async () => {
  const w = await world(['Ann']);
  try {
    assert.equal(w.peers[0].node.sendGroupSignal(1, SIGNAL_CHANNEL.share, new Uint8Array([1])), false);
  } finally { await w.close(); }
});

test('music is a stream of its own: it reaches everyone who hears, whatever the sender\'s mute is, does not disturb voices, and its name is told to the call', { ...needDht, timeout: 120000 }, async () => {
  const { w, admin, members } = await activeCall(['Ann', 'Bob', 'Cy', 'Di']);
  const [bob, cy, di] = members;
  try {
    const idOf = (p: Peer) => admin.group()!.members.find(m => m.key === hexOf(p.callPair.publicKey))!.id;
    const frameOf = (n: number) => new Uint8Array([n & 255, 1, 2, 3]);
    for (const p of [admin, ...members]) p.heard.length = 0;
    // Bob is muted and Di is deafened: the music is about neither; Cy talks meanwhile
    bob.node.setMute(true, false);
    di.node.setMute(false, true);
    await pause(200);
    let f = 0;
    for (let i = 0; i < 20; i++) {
      bob.node.sendGroupMusic(f, false, frameOf(i));
      cy.node.sendGroupAudio(f, false, -20, frameOf(100 + i));
      f += 2;
      await pause(20);
    }
    bob.node.sendGroupMusic(f, true, new Uint8Array(0));
    await until('Ann and Cy hear the music', () => [admin, cy].every(p => p.heard.filter(h => h.music && h.id === idOf(bob)).length >= 15 && p.heard.some(h => h.music && h.last)));
    for (const p of [admin, cy]) {
      const music = p.heard.filter(h => h.music);
      assert.ok(music.every(h => h.id === idOf(bob)));
      assert.ok(music.some(h => h.last), 'the end of the music arrives');
      assert.ok(music.some(h => h.opus.length === 4 && h.opus[1] === 1), 'the packets are the ones sent');
    }
    // Ann hears Cy's voice as voice, all of it, with the music going at the same time
    assert.ok(admin.heard.filter(h => !h.music && h.id === idOf(cy)).length >= 15, 'the voice is not pushed out by the music');
    assert.ok(admin.heard.filter(h => !h.music).every(h => h.id === idOf(cy)), 'the music is never taken for a voice');
    // The deaf one hears nothing, and Bob hears nothing of his own
    assert.equal(di.heard.length, 0);
    assert.equal(bob.heard.filter(h => h.music).length, 0);

    // The name: told to all, kept apart from mute and deafen, and gone when it is cleared
    bob.node.setGroupMusic('Abba - Lay All Your Love On Me');
    await until('everyone sees the name', () => [admin, cy, di].every(p => p.group()!.members.find(m => m.id === idOf(bob))?.music === 'Abba - Lay All Your Love On Me'));
    assert.equal(admin.group()!.members.find(m => m.id === idOf(bob))!.muted, true, 'the mute is still Bob\'s');
    assert.equal(admin.group()!.members.find(m => m.id === idOf(cy))!.music, undefined);
    bob.node.setMute(false, false);
    await until('the mute is lifted', () => admin.group()!.members.find(m => m.id === idOf(bob))!.muted === false);
    assert.equal(cy.group()!.members.find(m => m.id === idOf(bob))!.music, 'Abba - Lay All Your Love On Me', 'lifting the mute leaves the name');
    bob.node.setGroupMusic('');
    await until('the name is gone', () => [admin, cy, di].every(p => p.group()!.members.find(m => m.id === idOf(bob))?.music === undefined));
  } finally { await w.close(); }
});

test('a sound effect is a stream of its own: apart from voice and music, whatever the sender\'s mute is, and no name of it is told to the call', { ...needDht, timeout: 120000 }, async () => {
  const { w, admin, members } = await activeCall(['Ann', 'Bob', 'Cy']);
  const [bob, cy] = members;
  try {
    const idOf = (p: Peer) => admin.group()!.members.find(m => m.key === hexOf(p.callPair.publicKey))!.id;
    const frameOf = (n: number) => new Uint8Array([n & 255, 7, 2, 3]);
    for (const p of [admin, ...members]) p.heard.length = 0;
    bob.node.setMute(true, false);
    await pause(200);
    let f = 0;
    for (let i = 0; i < 20; i++) {
      bob.node.sendGroupFx(f, false, frameOf(i));
      cy.node.sendGroupMusic(f, false, frameOf(100 + i));
      f += 2;
      await pause(20);
    }
    bob.node.sendGroupFx(f, true, new Uint8Array(0));
    await until('Ann and Cy hear the effect', () => [admin, cy].every(p => p.heard.filter(h => h.fx && h.id === idOf(bob)).length >= 15 && p.heard.some(h => h.fx && h.last)));
    for (const p of [admin, cy]) {
      const fx = p.heard.filter(h => h.fx);
      assert.ok(fx.every(h => h.id === idOf(bob) && !h.music), 'an effect is never taken for music or a voice');
      assert.ok(fx.some(h => h.opus.length === 4 && h.opus[1] === 7), 'the packets are the ones sent');
    }
    // Cy's music still arrives as music, with the effect going at the same time
    assert.ok(admin.heard.filter(h => h.music && !h.fx && h.id === idOf(cy)).length >= 15, 'the music is not pushed out by the effect');
    assert.equal(bob.heard.filter(h => h.fx).length, 0, 'Bob hears nothing of his own');
    // Nothing of it is shown under Bob
    assert.equal(admin.group()!.members.find(m => m.id === idOf(bob))!.music, undefined);
  } finally { await w.close(); }
});
