// Linked devices: the permanent connection between two devices on HyperDHT (local test network), what the page-side sync is made of
// (the setup lines, the text pipe, the rule for which profile picture wins). The network tests are skipped when hyperdht is not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeviceLinks, type DevicesState } from '../electron/devices-core.ts';
import { parseSyncLine, takesRemote, cleanSyncOptions, defaultSyncOptions } from '../src/core/devices-wire.ts';
import { textPipe, type TextChannel } from '../src/core/text-pipe.ts';

let DHT: any = null, createTestnet: any = null;
try {
  DHT = (await import('hyperdht')).default;
  createTestnet = (await import('hyperdht/testnet.js')).default;
} catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

const until = async (what: string, ok: () => boolean, ms = 20000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 25)); }
};
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'libertad-devices-'));

// One device: its own folder, what its page would hear, and a way to read its list
async function device(net: any, dir: string, name: string, platform = 'linux') {
  const states: DevicesState[] = [];
  const lines: { key: string; line: string }[] = [];
  const links = new DeviceLinks({
    file: path.join(dir, 'devices.json'),
    load: async () => DHT,
    dhtOptions: () => ({ bootstrap: net.bootstrap }),
    defaultName: name,
    platform,
    retryMs: [100, 200, 400],
    onState: s => states.push(s),
    onLine: (key, line) => lines.push({ key, line })
  });
  const me = (await links.snapshot()).self!;
  const view = async (key: string) => (await links.snapshot()).devices.find(d => d.key === key);
  return { links, states, lines, me, view, dir };
}

test('a device has a key of its own, kept between runs, in a file only its owner can read', needDht, async () => {
  const dir = await tmp();
  try {
    const net = { bootstrap: [] };
    const a = await device(net, dir, 'Desktop');
    assert.match(a.me.key, /^[0-9a-f]{64}$/);
    assert.equal(a.me.name, 'Desktop');
    const again = await device(net, dir, 'Other name');
    assert.equal(again.me.key, a.me.key, 'same installation, same key');
    assert.equal(again.me.name, 'Desktop', 'the name that was kept');
    const mode = (await fs.stat(path.join(dir, 'devices.json'))).mode & 0o777;
    if (process.platform !== 'win32') assert.equal(mode & 0o077, 0, 'the seed is secret');
    const b = await device(net, await tmp(), 'Phone', 'android');
    assert.notEqual(b.me.key, a.me.key);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('linked devices find each other, see each other online, and pass lines to each other', needDht, async () => {
  const net = await createTestnet(4);
  const dirs = [await tmp(), await tmp()];
  const a = await device(net, dirs[0]!, 'Desktop', 'linux');
  const b = await device(net, dirs[1]!, 'Phone', 'android');
  try {
    // Nothing to reach yet: the network is not joined
    await a.links.start();
    assert.equal((await a.links.snapshot()).running, false);

    await a.links.add({ key: b.me.key, name: b.me.name, platform: 'android' }, 'AA:BB');
    await b.links.add({ key: a.me.key, name: a.me.name, platform: 'linux' }, 'AA:BB');
    await until('a sees b', () => a.states.at(-1)?.devices.find(d => d.key === b.me.key)?.online === true);
    await until('b sees a', () => b.states.at(-1)?.devices.find(d => d.key === a.me.key)?.online === true);

    const seen = (await a.view(b.me.key))!;
    assert.equal(seen.name, 'Phone');
    assert.equal(seen.platform, 'android');
    assert.equal(seen.fingerprint, 'AA:BB');
    assert.ok(seen.pairedAt > 0 && Date.now() - seen.pairedAt < 60_000, 'when it was linked');

    assert.equal(a.links.send(b.me.key, JSON.stringify({ sync: 'offer', id: '1', sdp: 'x' })), true);
    await until('b hears a', () => b.lines.length === 1);
    assert.equal(b.lines[0]!.key, a.me.key);
    assert.deepEqual(JSON.parse(b.lines[0]!.line), { sync: 'offer', id: '1', sdp: 'x' });
    assert.equal(b.links.send(a.me.key, JSON.stringify({ sync: 'answer', id: '1', sdp: 'y' })), true);
    await until('a hears b', () => a.lines.length === 1);
    assert.equal(a.lines[0]!.key, b.me.key);

    // A rename reaches the other device
    await b.links.rename('My phone');
    await until('a sees the new name', () => a.states.at(-1)?.devices.find(d => d.key === b.me.key)?.name === 'My phone');
  } finally {
    await Promise.all([a.links.stop(), b.links.stop()]);
    await net.destroy();
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  }
});

test('a device that is not linked is not let in', needDht, async () => {
  const net = await createTestnet(4);
  const dirs = [await tmp(), await tmp(), await tmp()];
  const a = await device(net, dirs[0]!, 'Desktop');
  const b = await device(net, dirs[1]!, 'Phone', 'android');
  const stranger = await device(net, dirs[2]!, 'Stranger');
  try {
    await a.links.add({ key: b.me.key, name: 'Phone', platform: 'android' }, 'AA');
    await b.links.add({ key: a.me.key, name: 'Desktop', platform: 'linux' }, 'AA');
    // The stranger knows a's key (it is in no secret place) but a does not know the stranger's: it can not connect, so it can not send a line
    await stranger.links.add({ key: a.me.key, name: 'Desktop', platform: 'linux' }, 'AA');
    await until('a and b are connected', () => a.states.at(-1)?.devices.find(d => d.key === b.me.key)?.online === true);
    await new Promise(r => setTimeout(r, 2500));
    assert.equal((await stranger.view(a.me.key))?.online, false);
    assert.equal(stranger.links.send(a.me.key, '{"sync":"offer","id":"x","sdp":"y"}'), false);
    assert.equal(a.lines.length, 0, 'nothing from the stranger reached the page');
    assert.equal((await a.links.snapshot()).devices.length, 1);
  } finally {
    await Promise.all([a.links.stop(), b.links.stop(), stranger.links.stop()]);
    await net.destroy();
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  }
});

test('a device that was away is reached again, and the link survives a restart of the app', needDht, async () => {
  const net = await createTestnet(4);
  const dirs = [await tmp(), await tmp()];
  const a = await device(net, dirs[0]!, 'Desktop');
  let b = await device(net, dirs[1]!, 'Phone', 'android');
  try {
    await a.links.add({ key: b.me.key, name: 'Phone', platform: 'android' }, 'AA');
    await b.links.add({ key: a.me.key, name: 'Desktop', platform: 'linux' }, 'AA');
    await until('connected', () => a.states.at(-1)?.devices.find(d => d.key === b.me.key)?.online === true);

    // The phone's app closes
    await b.links.stop();
    await until('a sees it go', () => a.states.at(-1)?.devices.find(d => d.key === b.me.key)?.online === false, 30000);
    assert.ok((await a.view(b.me.key))!.lastSeen! > 0, 'when it was last seen');

    // The app opens again: a new object over the same folder, which starts by itself because a device is linked
    b = await device(net, dirs[1]!, 'ignored', 'android');
    assert.equal(b.me.key, (await b.links.snapshot()).self!.key);
    assert.equal((await b.links.snapshot()).devices.length, 1, 'the link was kept');
    await b.links.start();
    await until('connected again', () => a.states.at(-1)?.devices.find(d => d.key === b.me.key)?.online === true, 40000);
    await until('b sees a again', () => b.states.at(-1)?.devices.find(d => d.key === a.me.key)?.online === true);
  } finally {
    await Promise.all([a.links.stop(), b.links.stop()]);
    await net.destroy();
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  }
});

test('unlinking tells the other device, which forgets this one too', needDht, async () => {
  const net = await createTestnet(4);
  const dirs = [await tmp(), await tmp()];
  const a = await device(net, dirs[0]!, 'Desktop');
  const b = await device(net, dirs[1]!, 'Phone', 'android');
  try {
    await a.links.add({ key: b.me.key, name: 'Phone', platform: 'android' }, 'AA');
    await b.links.add({ key: a.me.key, name: 'Desktop', platform: 'linux' }, 'AA');
    await until('connected', () => a.states.at(-1)?.devices.find(d => d.key === b.me.key)?.online === true);
    await a.links.remove(b.me.key);
    assert.equal((await a.links.snapshot()).devices.length, 0);
    await until('b forgot a', () => b.states.at(-1)?.devices.length === 0);
    assert.equal((await b.links.snapshot()).running, false, 'with nobody left to reach, the network is left');
    // And it stays forgotten after a restart
    const again = await device(net, dirs[1]!, 'x', 'android');
    assert.equal((await again.links.snapshot()).devices.length, 0);
  } finally {
    await Promise.all([a.links.stop(), b.links.stop()]);
    await net.destroy();
    for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  }
});

test('linking is checked: no key, the own key, and too many devices', needDht, async () => {
  const dir = await tmp();
  try {
    const a = await device({ bootstrap: [] }, dir, 'Desktop');
    await assert.rejects(a.links.add({ name: 'x' }, 'AA'), /device key/);
    await assert.rejects(a.links.add({ key: 'zz', name: 'x' }, 'AA'), /device key/);
    await assert.rejects(a.links.add({ key: a.me.key, name: 'me' }, 'AA'), /this device/);
    for (let i = 0; i < 16; i++) await a.links.add({ key: i.toString(16).padStart(64, 'a'), name: `d${i}`, platform: 'linux' }, 'AA').catch(() => {});
    await a.links.stop();
    await assert.rejects(a.links.add({ key: 'b'.repeat(64), name: 'one too many' }, 'AA'), /At most 16/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ─── What the pages do ────────────────────────────────────────────────────────

test('setup lines are read strictly', () => {
  assert.deepEqual(parseSyncLine('{"sync":"offer","id":"ab12","sdp":"v=0"}'), { sync: 'offer', id: 'ab12', sdp: 'v=0' });
  assert.deepEqual(parseSyncLine('{"sync":"busy","id":"ab12"}'), { sync: 'busy', id: 'ab12' });
  assert.deepEqual(parseSyncLine('{"sync":"no","id":"ab12","why":"nope"}'), { sync: 'no', id: 'ab12', why: 'nope' });
  assert.equal(parseSyncLine('not json'), null);
  assert.equal(parseSyncLine('{"sync":"offer","id":"ab12"}'), null, 'an offer needs its description');
  assert.equal(parseSyncLine('{"sync":"offer","sdp":"x"}'), null, 'and an id');
  assert.equal(parseSyncLine('{"sync":"other","id":"1"}'), null);
  assert.equal(parseSyncLine(`{"sync":"offer","id":"1","sdp":"${'x'.repeat(50_000)}"}`), null, 'a description that large is not one');
});

test('the newer profile picture or card wins; what neither ever changed is only filled in', () => {
  // The other device changed it later: taken
  assert.equal(takesRemote(200, 100, true, false), true);
  // Here it was changed later: kept
  assert.equal(takesRemote(100, 200, true, false), false);
  // Both never changed (time 0): only an empty slot is filled
  assert.equal(takesRemote(0, 0, false, false), true);
  assert.equal(takesRemote(0, 0, true, false), false);
  // The same time and the same picture: nothing to do
  assert.equal(takesRemote(500, 500, true, false), false);
  // A removal is taken when it is later, and never fills an empty slot of the same age
  assert.equal(takesRemote(300, 200, true, true), true);
  assert.equal(takesRemote(200, 200, false, true), false);
  assert.equal(takesRemote(100, 200, true, true), false, 'a removal older than a change here does not undo it');
});

// A data channel that is only what the text pipe uses
function fakeChannel() {
  const closers: (() => void)[] = [];
  const dc: TextChannel & { send(data: unknown): void; close(): void } = {
    onmessage: null,
    addEventListener: (_t, fn) => { closers.push(fn); },
    send(data) { dc.onmessage?.({ data }); },
    close() { for (const c of closers) c(); }
  };
  return dc;
}
const header = (n: number) => JSON.stringify({ size: n });

test('the text pipe puts several texts together, also when they arrive before they are asked for', async () => {
  const dc = fakeChannel();
  const pipe = textPipe(dc);
  const one = new TextEncoder().encode('hello'), two = new TextEncoder().encode('{"ok":true}');
  // Both arrive (the second in two pieces) before anybody asks
  dc.send(header(one.length)); dc.send(one.buffer.slice(0));
  dc.send(header(two.length)); dc.send(two.slice(0, 4).buffer); dc.send(two.slice(4).buffer);
  assert.equal(await pipe.next(1000), 'hello');
  assert.equal(await pipe.next(1000), '{"ok":true}');
  // One that is asked for first
  const waiting = pipe.next(1000);
  const three = new TextEncoder().encode('later');
  dc.send(header(three.length)); dc.send(three.buffer.slice(0));
  assert.equal(await waiting, 'later');
});

test('the text pipe reports progress, and an empty text', async () => {
  const dc = fakeChannel();
  const pipe = textPipe(dc);
  const got: number[] = [];
  const waiting = pipe.next(1000, (g, s) => got.push(g, s));
  const text = new TextEncoder().encode('abcdef');
  dc.send(header(6)); dc.send(text.slice(0, 2).buffer); dc.send(text.slice(2).buffer);
  assert.equal(await waiting, 'abcdef');
  assert.deepEqual(got, [0, 6, 2, 6, 6, 6]);
  dc.send(header(0));
  assert.equal(await pipe.next(1000), '');
});

test('the text pipe fails when the channel closes, goes quiet, or sends nonsense', async () => {
  let dc = fakeChannel();
  let pipe = textPipe(dc);
  const closed = pipe.next(5000);
  dc.close();
  await assert.rejects(closed, /connection was lost/);
  // A text that arrived before the close is still delivered
  dc = fakeChannel(); pipe = textPipe(dc);
  const t = new TextEncoder().encode('kept');
  dc.send(header(4)); dc.send(t.buffer.slice(0)); dc.close();
  assert.equal(await pipe.next(1000), 'kept');
  await assert.rejects(pipe.next(1000), /connection was lost/);

  dc = fakeChannel(); pipe = textPipe(dc);
  await assert.rejects(pipe.next(50), /Nothing arrived/);

  dc = fakeChannel(); pipe = textPipe(dc);
  const bad = pipe.next(1000);
  dc.send(new Uint8Array(4).buffer);   // bytes before any size
  await assert.rejects(bad, /not right/);

  dc = fakeChannel(); pipe = textPipe(dc);
  const big = pipe.next(1000);
  dc.send(header(10)); dc.send(new Uint8Array(11).buffer);   // more than it said
  await assert.rejects(big, /not right/);
});

test('sync options are all on until changed, and are read strictly', () => {
  assert.deepEqual(defaultSyncOptions(), { enabled: true, profile: true, friends: true, friendCards: true, addons: true, servers: true });
  assert.deepEqual(cleanSyncOptions(null), defaultSyncOptions());
  assert.deepEqual(cleanSyncOptions({ profile: false }), { enabled: true, profile: false, friends: true, friendCards: true, addons: true, servers: true });
  assert.deepEqual(cleanSyncOptions({ profile: 'no', friends: 0 }), defaultSyncOptions(), 'only true and false count');
  // Friends' pictures and cards need the friends
  assert.equal(cleanSyncOptions({ friends: false, friendCards: true }).friendCards, false);
});
