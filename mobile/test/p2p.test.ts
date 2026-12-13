import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMobileP2p, type DhtModule } from '../nodejs/src/p2p.ts';
import { AndroidIdentityStore } from '../nodejs/src/identities.ts';
import { execFileSync } from 'node:child_process';
import { build, copyPackages, NODE_LIBRARY } from '../scripts/build-node.mjs';
import { createAndroidApi, createP2pApi, type Bridge } from '../../src/lib/native-android.ts';
import { serviceText, CALL_PREFIX, RING_PREFIX, GROUP_CALL_PREFIX, GROUP_RING_PREFIX, ONLINE_LABEL } from '../../src/lib/android-service.ts';
import { CH, type CallMsg, type CastMsg } from '../shared/protocol.ts';
import { SIGNAL_CHANNEL, type P2pState } from '../../src/core/p2p-wire.ts';

// Friends and calls on the phone: two phones' backends on a local HyperDHT test network (no internet), each driven through the real
// page-side code (src/lib/native-android.ts), with the channel between them replaced by a function call. Skipped when hyperdht is
// not installed.
//
//   node --test mobile/test/p2p.test.ts

// localStorage the way the page has it, kept in memory. "Keep the app online for friends in the background" is off until chosen
// (see backgroundPref in lib/android-service.ts), and these tests are about a phone that chose it.
const prefs = new Map<string, string>([['libertad.android.keepOnline', '1']]);
(globalThis as any).localStorage = {
  getItem: (k: string) => prefs.get(k) ?? null,
  setItem: (k: string, v: string) => { prefs.set(k, v); },
  removeItem: (k: string) => { prefs.delete(k); }
};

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

interface Phone {
  api: ReturnType<typeof createP2pApi>;
  backend: ReturnType<typeof createAndroidApi>['backend'];
  states: P2pState[];
  latest: () => P2pState;
  audio: { key: string; frame: number; last: boolean; opus: number[] }[];
  signals: { key: string; channel: number; packet: number[] }[];
  active: (string | null)[][];
  raw: unknown[];
  stop: () => Promise<void>;
}

// A phone: the backend (mobile/nodejs/src/p2p.ts) with its own identity and data folder, and the page's side of the channel to it
async function phone(name: string, bootstrap: unknown): Promise<Phone> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `libertad-p2p-${name}-`));
  dirs.push(dir);
  const store = new AndroidIdentityStore(dir);
  await store.create(name, '');

  const handlers = new Map<string, ((...args: any[]) => void)[]>();
  const raw: unknown[] = [];
  const mp = createMobileP2p({
    dataDir: () => dir,
    identities: async () => store,
    emit: e => { raw.push(e); for (const fn of handlers.get(CH.p2p) ?? []) setImmediate(() => fn(e)); },
    loadDht: async () => DHT!,
    dhtOptions: () => ({ bootstrap }),
    retryMs: [200, 400],
    ringMs: 3000
  });

  // What nodejs-mobile's channel does: the page's calls and casts reach the backend's handlers, answers and events come back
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
        (mp.casts as Record<string, (...a: any[]) => void>)[msg.method]?.(...msg.args);
      }
    }
  };
  const active: (string | null)[][] = [];
  const { backend, p2p: api } = createAndroidApi(async () => bridge, { service: null });
  // What the foreground service would be told: the labels of what the phone is up to
  const realSetActive = backend.setActive.bind(backend);
  backend.setActive = (id, label) => { active.push([id, label]); realSetActive(id, label); };

  const p: Phone = { api, backend, states: [], latest: () => p.states.at(-1)!, audio: [], signals: [], active, raw, stop: () => mp.shutdown() };
  api.onState(s => p.states.push(s));
  api.onAudio((key, frame, last, opus) => p.audio.push({ key, frame, last, opus: [...opus] }));
  api.onSignal((key, channel, packet) => p.signals.push({ key, channel, packet: [...packet] }));
  return p;
}

test('the notification says what the phone is up to', () => {
  assert.equal(serviceText(['Home']), 'Connected to Home');
  assert.equal(serviceText(['A', 'B']), 'Connected to 2 servers');
  // A group call: the service says so too, and a ringing invitation comes first
  assert.equal(serviceText([GROUP_CALL_PREFIX + 'Team']), 'In the group call Team');
  assert.equal(serviceText([GROUP_CALL_PREFIX + 'Team', 'Home']), 'In the group call Team. Connected to Home');
  assert.equal(serviceText([GROUP_RING_PREFIX + 'Team', GROUP_CALL_PREFIX + 'Other']), 'Invited to the group call Team');
  assert.equal(serviceText([ONLINE_LABEL]), 'Online for friends');
  assert.equal(serviceText([ONLINE_LABEL, `${CALL_PREFIX}Ann`]), 'In a call with Ann');
  assert.equal(serviceText([ONLINE_LABEL, `${RING_PREFIX}Ann`]), 'Ann is calling you');
  assert.equal(serviceText(['Home', `${CALL_PREFIX}Ann`]), 'In a call with Ann. Connected to Home');
});

test('friends, a call, its audio, messages and shared-screen setup go through the phone backends', { ...needDht, timeout: 90000 }, async () => {
  const net = await createTestnet!(4);
  const ann = await phone('Ann', net.bootstrap);
  const bob = await phone('Bob', net.bootstrap);
  try {
    // Who I am, before joining: the friend code comes from the identity
    const annIdle = await ann.api.state();
    const bobIdle = await bob.api.state();
    assert.match(annIdle.self!.key, /^[0-9a-f]{64}$/);
    assert.equal(annIdle.running, false);
    assert.notEqual(annIdle.self!.key, bobIdle.self!.key);

    assert.equal((await ann.api.start()).running, true);
    await bob.api.start();
    // Being online keeps the app running in the background, so a call can arrive
    assert.ok(ann.active.some(([id, label]) => id === 'p2p-online' && label === ONLINE_LABEL));

    // A friend code that is not one is refused with a sentence
    await assert.rejects(ann.api.addFriend('nope', ''), /not a friend code/);

    // Ann asks Bob with his code; Bob accepts
    await ann.api.addFriend(bobIdle.self!.key, 'Bobby');
    await until('Bob sees the request', () => bob.latest().requests.length === 1);
    assert.equal(bob.latest().requests[0].key, annIdle.self!.key);
    await bob.api.acceptRequest(annIdle.self!.key);
    await until('both friends and online', () => ann.latest().friends[0]?.status === 'friend' && ann.latest().friends[0].online && !!bob.latest().friends[0]?.online);
    assert.equal(ann.latest().friends[0].name, 'Bobby');

    // Ann calls Bob: it rings on his phone, and the service says so
    assert.equal(await ann.api.call(bobIdle.self!.key), true);
    await until('Bob is ringing', () => bob.latest().call?.state === 'ringing' && bob.latest().call?.dir === 'in');
    assert.ok(bob.active.some(([id, label]) => id === 'p2p-ring' && typeof label === 'string' && label.startsWith(RING_PREFIX)));
    assert.equal(await bob.api.accept(), true);
    await until('the call is active on both', () => ann.latest().call?.state === 'active' && bob.latest().call?.state === 'active');
    // Both phones keep running for it
    await until('the call keeps the service', () => ann.active.some(([id, label]) => id === 'p2p-call' && label === `${CALL_PREFIX}Bobby`) && bob.active.some(([id, label]) => id === 'p2p-call' && label === `${CALL_PREFIX}Ann`));
    assert.ok(bob.active.some(([id, label]) => id === 'p2p-ring' && label === null), 'the ring is over once it was answered');

    // Audio crosses the bridge as base64 and arrives as the same bytes
    ann.api.sendAudio(10, false, new Uint8Array([9, 8, 7]));
    ann.api.sendAudio(11, true, new Uint8Array(0));
    await until('audio arrives', () => bob.audio.length === 2);
    assert.deepEqual(bob.audio[0], { key: annIdle.self!.key, frame: 10, last: false, opus: [9, 8, 7] });
    assert.equal(bob.audio[1].last, true);

    // The setup messages of screen share, camera and Watch Together
    assert.equal(await ann.api.sendSignal(SIGNAL_CHANNEL.share, new Uint8Array([4])), true);
    assert.equal(await ann.api.sendSignal(SIGNAL_CHANNEL.watch, new Uint8Array([2, 7, 7])), true);
    assert.equal(await ann.api.sendSignal(5, new Uint8Array([1])), false);
    await until('signals arrive', () => bob.signals.length === 2);
    assert.deepEqual(bob.signals.map(s => [s.channel, s.packet]), [[SIGNAL_CHANNEL.share, [4]], [SIGNAL_CHANNEL.watch, [2, 7, 7]]]);

    // Messages of the call, and mute
    assert.equal(await bob.api.sendChat('hello from the phone'), true);
    await until('the message arrives', () => ann.latest().chat.some(m => !m.mine && m.text === 'hello from the phone'));
    bob.api.setMute(true, false);
    await until('mute is shown', () => ann.latest().call?.muted === true);

    // Hanging up ends it on both, and the phones may sleep again (the online label stays while they are online)
    await ann.api.hangUp();
    await until('the call is over', () => !ann.latest().call && !bob.latest().call);
    assert.equal(ann.latest().lastEnd?.reason, 'hangup');
    assert.ok(ann.active.some(([id, label]) => id === 'p2p-call' && label === null));

    // A profile picture bigger than 3 MB reaches the friend whole (pictures wait until the call is over, as on the desktop):
    // it crosses the channel in pieces, in both directions
    const picture = new Uint8Array(4 * 1024 * 1024 + 123).map((_, i) => (i * 31 + 7) & 255);
    await ann.api.setProfile({ text: 'hi', slots: { banner: { kind: 'file', mime: 'image/png', bytes: picture } } });
    let got: Awaited<ReturnType<typeof bob.api.profile>> = null;
    await until('the picture arrived', () => { void bob.api.profile(annIdle.self!.key).then(p => { got = p; }); return got?.slots.banner?.kind === 'file'; }, 30000);
    const banner = got!.slots.banner!;
    assert.ok(banner.kind === 'file' && banner.bytes.length === picture.length && Buffer.compare(Buffer.from(banner.bytes), Buffer.from(picture)) === 0);
    assert.equal(got!.text, 'hi');

    // Going offline: the service has nothing to keep for friends
    await ann.api.stop();
    assert.ok(ann.active.some(([id, label]) => id === 'p2p-online' && label === null));
  } finally {
    await ann.stop();
    await bob.stop();
    await net.destroy();
  }
});

test('several starts at once make one node, and none is torn down under another', needDht, async () => {
  const net = await createTestnet!(3);
  let made = 0, destroyed = 0;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'libertad-p2p-race-'));
  dirs.push(dir);
  const store = new AndroidIdentityStore(dir);
  await store.create('Racer', '');
  const mp = createMobileP2p({
    dataDir: () => dir,
    identities: async () => store,
    emit: () => {},
    // A slow load, as on a phone the first time: every caller is waiting inside ensure() together
    loadDht: async () => { await new Promise(r => setTimeout(r, 150)); return DHT!; },
    dhtOptions: () => ({ bootstrap: net.bootstrap })
  });
  const orig = (DHT as any).prototype.destroy;
  (DHT as any).prototype.destroy = function (...a: unknown[]) { destroyed++; return orig.apply(this, a); };
  const ctor = (DHT as any);
  try {
    // The page asks from the launch code, from a linked device that sent friends and from the background service
    const states = await Promise.all([mp.calls['p2p.start'](), mp.calls['p2p.start'](), mp.calls['p2p.start'](), mp.calls['p2p.state']()]);
    assert.ok(states.every(Boolean));
    assert.equal(destroyed, 0, 'no DHT was destroyed by a second start');
    assert.equal(mp.dhtInfo().running, true);
    // A stop in the middle of starts leaves nothing running
    await Promise.all([mp.calls['p2p.start'](), mp.calls['p2p.stop']()]);
    assert.equal(mp.dhtInfo().running, false);
    void made; void ctor;
  } finally {
    (DHT as any).prototype.destroy = orig;
    await mp.shutdown();
    await net.destroy();
  }
});

test('a friend call that is declined is over for both', { ...needDht, timeout: 90000 }, async () => {
  const net = await createTestnet!(4);
  const ann = await phone('Ann', net.bootstrap);
  const bob = await phone('Bob', net.bootstrap);
  try {
    const a = await ann.api.state(), b = await bob.api.state();
    await ann.api.start(); await bob.api.start();
    await ann.api.addFriend(b.self!.key, 'Bob');
    await until('request', () => bob.latest().requests.length === 1);
    await bob.api.acceptRequest(a.self!.key);
    await until('online', () => !!ann.latest().friends[0]?.online);
    await ann.api.call(b.self!.key);
    await until('ringing', () => bob.latest().call?.state === 'ringing');
    await bob.api.decline();
    await until('over', () => !ann.latest().call && !bob.latest().call);
    assert.equal(ann.latest().lastEnd?.reason, 'declined');
    assert.ok(!ann.active.some(([id, label]) => id === 'p2p-call' && label !== null), 'a declined call never held the service');
  } finally {
    await ann.stop();
    await bob.stop();
    await net.destroy();
  }
});

test('the backend bundle loads hyperdht and its native parts from the folder it ships with', { ...needDht, timeout: 90000 }, async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'libertad-bundle-'));
  dirs.push(out);
  // host: this computer's prebuilds stay, so the bundle can run here; the APK keeps only android-*
  const folder = await build(path.join(out, 'nodejs'), { host: true });
  const handlers = new Map<string, ((...args: any[]) => void)[]>();
  const child = fork(path.join(folder, 'index.js'), [], {
    execPath: process.execPath,
    env: { ...process.env, LIBERTAD_DATA_DIR: path.join(out, 'data') },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  child.on('message', (m: any) => { for (const fn of handlers.get(m.event) ?? []) fn(...m.args); });
  const bridge: Bridge = {
    on: async (event, fn) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    send: async (event, ...args) => { child.send({ event, args }); }
  };
  const { p2p } = createAndroidApi(async () => bridge, { service: null });
  try {
    const s = await p2p.state();
    assert.match(s.self!.key, /^[0-9a-f]{64}$/);
    // Joining needs the native parts: this fails if they were left out of the folder
    const started = await p2p.start();
    assert.equal(started.running, true);
    assert.equal((await p2p.stop()).running, false);
  } finally {
    child.kill();
  }
});

test('the folder for the phone has the Android prebuilds and no other system\'s', needDht, async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'libertad-pkgs-'));
  dirs.push(out);
  const count = await copyPackages(out, ['hyperdht']);
  assert.ok(count > 20, `only ${count} packages were copied`);
  const { readdir } = await import('node:fs/promises');
  for (const pkg of ['sodium-native', 'udx-native']) {
    const kinds = await readdir(path.join(out, 'node_modules', pkg, 'prebuilds'));
    assert.ok(kinds.includes('android-arm64'), `${pkg} has no android-arm64 prebuild`);
    assert.deepEqual(kinds.filter(k => !k.startsWith('android-')), [], `${pkg} still carries other systems`);
  }
});

test('scoped packages (@hyperswarm/secret-stream) are copied too, so hyperdht can load on the phone', needDht, async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'libertad-scoped-'));
  dirs.push(out);
  await copyPackages(out, ['hyperdht']);
  const { stat, readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(path.join(out, 'node_modules', 'hyperdht', 'package.json'), 'utf8'));
  const scoped = Object.keys(manifest.dependencies ?? {}).filter(n => n.startsWith('@'));
  assert.ok(scoped.length > 0, 'hyperdht has no scoped dependency to check');
  for (const name of scoped) await stat(path.join(out, 'node_modules', name, 'package.json'));
});

test('every Android addon is linked to libnode.so, where the phone finds Node\'s API', needDht, async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'libertad-link-'));
  dirs.push(out);
  await copyPackages(out, ['hyperdht']);
  const { readdir } = await import('node:fs/promises');
  for (const pkg of ['sodium-native', 'udx-native']) {
    for (const abi of await readdir(path.join(out, 'node_modules', pkg, 'prebuilds'))) {
      const file = path.join(out, 'node_modules', pkg, 'prebuilds', abi, `${pkg}.node`);
      const needed = execFileSync('patchelf', ['--print-needed', file], { encoding: 'utf8' }).split('\n');
      assert.ok(needed.includes(NODE_LIBRARY), `${pkg} ${abi} does not need ${NODE_LIBRARY}: ${needed.join(', ')}`);
    }
  }
});
