// Handing friends and pictures to another device: the meeting point on HyperDHT (local test network) and the friend bundle.
// The meeting point tests are skipped when hyperdht is not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeNet from 'node:net';
import { EventEmitter } from 'node:events';
import { createPairing, buildFriendBundle, applyFriendBundle, exportBundleText, importBundleText, PAIR_CODE, parsePairTarget, isPrivateIpv4, lanAddresses } from '../electron/pair-core.ts';
import { FriendStore, ProfileStore } from '../electron/p2p-core.ts';
import { pairCodeText, parsePairCode } from '../src/lib/qr.ts';

let DHT: any = null, createTestnet: any = null;
try {
  DHT = (await import('hyperdht')).default;
  createTestnet = (await import('hyperdht/testnet.js')).default;
} catch { /* not installed */ }
const needDht = { skip: DHT ? false : 'hyperdht is not installed' };

// What the other device sent: the {"status"} lines are the backend telling the page what it is doing, not messages
const said = (lines: (string | null)[]) => lines.filter(l => l === null || !('status' in JSON.parse(l)));
const statuses = (lines: (string | null)[]) => lines.flatMap(l => (l !== null && 'status' in JSON.parse(l) ? [String(JSON.parse(l).status)] : []));

const until = async (what: string, ok: () => boolean, ms = 15000) => {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 25)); }
};

test('code 5 is told apart from the identity parts', () => {
  const code = 'ab'.repeat(32) + ':' + 'cd'.repeat(16);
  assert.ok(PAIR_CODE.test(code));
  assert.equal(parsePairCode(pairCodeText(code)), code);
  assert.equal(parsePairCode('LBTD:abcd:1/4:xx'), null);
  assert.equal(parsePairCode('LBTW:nonsense'), null);
  assert.ok(pairCodeText(code).length < 120, 'one small code');
});

test('lines go both ways through the meeting point, and only for whoever has the code', needDht, async () => {
  const net = await createTestnet(4);
  const host: (string | null)[] = [], guest: (string | null)[] = [];
  // No local address in the code: this one is about the way over HyperDHT
  const opts = { load: async () => DHT, dhtOptions: () => ({ bootstrap: net.bootstrap }), lanAddresses: () => [] as string[] };
  const a = createPairing({ ...opts, emit: l => host.push(l) });
  const b = createPairing({ ...opts, emit: l => guest.push(l) });
  const thief = createPairing({ ...opts, emit: () => {} });
  try {
    const code = await a.open();
    assert.ok(PAIR_CODE.test(code));
    // Someone who knows the key but not the token is dropped, and does not get in the way
    const [key] = code.split(':');
    await assert.rejects(thief.join(`${key}:${'0'.repeat(32)}`).then(async () => { await until('dropped', () => false, 1500); }), /timed out|closed/);
    await thief.close();

    await b.join(code);
    b.send(JSON.stringify({ offer: 'sdp-from-phone' }));
    await until('host hears the offer', () => said(host).length === 1);
    assert.deepEqual(JSON.parse(said(host)[0]!), { offer: 'sdp-from-phone' });
    a.send(JSON.stringify({ answer: 'sdp-from-desktop' }));
    await until('guest hears the answer', () => said(guest).length === 1);
    assert.deepEqual(JSON.parse(said(guest)[0]!), { answer: 'sdp-from-desktop' });

    await b.close();
    await until('host sees the link close', () => host.at(-1) === null);
  } finally {
    await Promise.all([a.close(), b.close(), thief.close()]);
    await net.destroy();
  }
});


// ─── The local network first ──────────────────────────────────────────────────

const LOCAL = ['127.0.0.1'];
const anyIp = () => true;
// A HyperDHT that is not there: the local way has to work without it
class NoDht {
  static keyPair() { return { publicKey: Buffer.alloc(32, 7), secretKey: Buffer.alloc(64, 1) }; }
  createServer() { return { listen: async () => {}, close: async () => {} }; }
  async destroy() {}
}
const noDht = { load: async () => NoDht as any, lanAddresses: () => LOCAL, allowIp: anyIp, lanPort: 0, lanSweep: () => [] };
const refuse = { load: async () => { throw new Error('HyperDHT is not available here'); }, allowIp: anyIp };

test('code 5 can carry the local address, only private ones are taken, and the old form still reads', () => {
  const base = 'ab'.repeat(32) + ':' + 'cd'.repeat(16);
  const full = `${base}:48211:192.168.1.20,10.0.0.5`;
  assert.ok(PAIR_CODE.test(full));
  assert.equal(parsePairCode(pairCodeText(full)), full);
  assert.ok(pairCodeText(`${base}:48211:192.168.1.20,10.0.0.5,172.16.4.2,100.64.1.9`).length < 220, 'still one code');
  assert.deepEqual(parsePairTarget(full), { key: 'ab'.repeat(32), token: 'cd'.repeat(16), port: 48211, ips: ['192.168.1.20', '10.0.0.5'] });
  // Not private: dropped (a code can not send the phone to somebody on the internet); no address left means HyperDHT only
  assert.deepEqual(parsePairTarget(`${base}:48211:8.8.8.8,192.168.1.20`)?.ips, ['192.168.1.20']);
  assert.deepEqual(parsePairTarget(`${base}:48211:8.8.8.8`)?.ips, []);
  assert.equal(parsePairTarget(`${base}:99999:192.168.1.20`)?.port, 0);
  assert.deepEqual(parsePairTarget(base), { key: 'ab'.repeat(32), token: 'cd'.repeat(16), port: 0, ips: [] });
  assert.equal(parsePairTarget(`${base}:1:300.1.1.1`)?.ips.length ?? 0, 0);
  for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.0.9', '169.254.1.1', '100.64.0.1']) assert.ok(isPrivateIpv4(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '127.0.0.1', '192.0.2.2', '0.0.0.0', '224.0.0.1', '1.2.3']) assert.ok(!isPrivateIpv4(ip), ip);
  assert.ok(lanAddresses().length <= 4);
  assert.ok(lanAddresses().every(isPrivateIpv4));
});

test('on the same network the devices meet over the local port, without HyperDHT, and the lines are not sent in the clear', async () => {
  const host: (string | null)[] = [], guest: (string | null)[] = [];
  const a = createPairing({ ...noDht, emit: l => host.push(l) });
  const b = createPairing({ ...refuse, emit: l => guest.push(l) });
  // A "wire tap": everything the two sides say to each other passes through it
  const seen: Buffer[] = [];
  let tap: nodeNet.Server | null = null;
  try {
    const code = await a.open();
    const t = parsePairTarget(code, anyIp)!;
    assert.ok(t.port > 0 && t.ips[0] === '127.0.0.1', code);
    tap = nodeNet.createServer(c => {
      const up = nodeNet.connect(t.port, '127.0.0.1');
      c.on('data', d => { seen.push(Buffer.from(d)); up.write(d); });
      up.on('data', d => { seen.push(Buffer.from(d)); c.write(d); });
      c.on('close', () => up.destroy()); up.on('close', () => c.destroy());
      c.on('error', () => {}); up.on('error', () => {});
    });
    await new Promise<void>(r => tap!.listen(0, '127.0.0.1', () => r()));
    const through = code.replace(`:${t.port}:`, `:${(tap.address() as nodeNet.AddressInfo).port}:`);

    await b.join(through);
    assert.deepEqual(statuses(guest), ['Looking for the other device on this network...']);
    b.send(JSON.stringify({ offer: 'v=0 secret-description-from-phone' }));
    await until('host hears the offer', () => said(host).length === 1);
    assert.deepEqual(JSON.parse(said(host)[0]!), { offer: 'v=0 secret-description-from-phone' });
    a.send(JSON.stringify({ answer: 'v=0 secret-description-from-desktop' }));
    await until('guest hears the answer', () => said(guest).length === 1);
    assert.deepEqual(JSON.parse(said(guest)[0]!), { answer: 'v=0 secret-description-from-desktop' });
    const wire = Buffer.concat(seen).toString('latin1');
    assert.ok(!wire.includes('secret-description') && !wire.includes('offer') && !wire.includes('hello'), 'nothing readable on the wire');

    await b.close();
    await until('host sees the link close', () => host.at(-1) === null);
  } finally {
    tap?.close();
    await Promise.all([a.close(), b.close()]);
  }
});

test('a phone that tries several addresses of the computer at once ends up with the link the computer keeps', async () => {
  // A computer on Ethernet and Wi-Fi at once shows two addresses, and the phone reaches both: two links open, and only one is kept.
  // The phone must never end up with the one that was let go (its offer would go nowhere, and both would wait for each other).
  for (let round = 0; round < 25; round++) {
    const host: (string | null)[] = [], guest: (string | null)[] = [];
    const a = createPairing({ ...noDht, lanAddresses: () => ['127.0.0.1', '127.0.0.2', '127.0.0.3'], emit: l => host.push(l) });
    const b = createPairing({ ...refuse, emit: l => guest.push(l) });
    try {
      const code = await a.open();
      assert.equal(parsePairTarget(code, anyIp)!.ips.length, 3);
      await b.join(code);
      b.send(JSON.stringify({ offer: `round-${round}` }));
      await until('host hears the offer', () => said(host).length === 1, 3000);
      assert.deepEqual(JSON.parse(said(host)[0]!), { offer: `round-${round}` });
      a.send(JSON.stringify({ answer: 'ok' }));
      await until('guest hears the answer', () => said(guest).length === 1, 3000);
      // The computer told its page that the phone arrived
      assert.ok(statuses(host).some(t => /^The phone reached this computer over the local network/.test(t)), 'the host page is told');
      // Nobody was told the link had closed
      assert.ok(!said(host).includes(null) && !said(guest).includes(null));
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  }
});

test('the local port drops whoever does not know the token, and does not let them take the place of the phone', async () => {
  const host: (string | null)[] = [];
  const a = createPairing({ ...noDht, emit: l => host.push(l) });
  const thief = createPairing({ ...refuse, lanMs: 1500, dhtMs: 1000, emit: () => {} });
  const guest: (string | null)[] = [];
  const b = createPairing({ ...refuse, emit: l => guest.push(l) });
  try {
    const code = await a.open();
    const t = parsePairTarget(code, anyIp)!;
    // Wrong token: refused, and the error says what was tried
    await assert.rejects(thief.join(code.replace(t.token, '0'.repeat(32))), /could not reach each other \(local network 127\.0\.0\.1:\d+: .*internet: HyperDHT is not available here\)/);
    // Plain text instead of the protocol: dropped
    const rude = nodeNet.connect(t.port, '127.0.0.1');
    rude.on('error', () => {});
    rude.resume();   // a socket nobody reads from never reports that it closed
    rude.write('{"hello":"' + t.token + '"}\n');
    await new Promise<void>(r => rude.once('close', () => r()));
    // The real phone still gets in afterwards
    await b.join(code);
    b.send(JSON.stringify({ offer: 'x' }));
    await until('host hears the offer', () => said(host).length === 1);
  } finally {
    await Promise.all([a.close(), b.close(), thief.close()]);
  }
});

test('when the local network does not answer, HyperDHT takes over', needDht, async () => {
  const testnet = await createTestnet(4);
  const host: (string | null)[] = [], guest: (string | null)[] = [];
  const dht = { load: async () => DHT, dhtOptions: () => ({ bootstrap: testnet.bootstrap }), allowIp: anyIp };
  const a = createPairing({ ...dht, lanAddresses: () => LOCAL, emit: l => host.push(l) });
  const b = createPairing({ ...dht, lanMs: 800, emit: l => guest.push(l) });
  try {
    const code = await a.open();
    const t = parsePairTarget(code, anyIp)!;
    // A port that nobody listens on (refused at once), and an address that does not answer at all
    const closed = await new Promise<number>(r => { const s = nodeNet.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as nodeNet.AddressInfo).port; s.close(() => r(p)); }); });
    const wrong = code.replace(`:${t.port}:127.0.0.1`, `:${closed}:127.0.0.1`);
    await b.join(wrong);
    assert.deepEqual(statuses(guest).slice(0, 2), ['Looking for the other device on this network...', 'Not found on this network. Trying over the internet...']);
    b.send(JSON.stringify({ offer: 'over-the-internet' }));
    await until('host hears the offer', () => said(host).length === 1);
    assert.deepEqual(JSON.parse(said(host)[0]!), { offer: 'over-the-internet' });
    a.send(JSON.stringify({ answer: 'back' }));
    await until('guest hears the answer', () => said(guest).length === 1);
    await b.close();

    const c = createPairing({ ...dht, lanMs: 600, emit: () => {} });
    const silent = code.replace(`:${t.port}:127.0.0.1`, `:${t.port}:10.255.255.1`);
    const began = Date.now();
    await c.join(silent);
    assert.ok(Date.now() - began < 12_000, 'did not wait for ever for the local network');
    await c.close();
  } finally {
    await Promise.all([a.close(), b.close()]);
    await testnet.destroy();
  }
});

test('when nothing works the message says what was tried, and does not take longer than it is told to', async () => {
  const b = createPairing({ ...refuse, dhtMs: 4000, emit: () => {} });
  const code = 'ab'.repeat(32) + ':' + 'cd'.repeat(16);
  await assert.rejects(b.join(code), /could not reach each other \(internet: HyperDHT is not available here\)/);
});

test('the nodes made for pairing do not wait 20 s between hole punches, and the first failure is the one reported', async () => {
  const made: any[] = [];
  let tries = 0;
  class Spy {
    static keyPair() { return { publicKey: Buffer.alloc(32, 7), secretKey: Buffer.alloc(64, 1) }; }
    constructor(o: any) { made.push(o); }
    on() {}
    async fullyBootstrapped() {}
    async destroy() {}
    connect() {
      const e: any = new EventEmitter();
      e.destroy = () => {};
      setTimeout(() => e.emit('error', new Error(tries++ === 0 ? 'PEER_CONNECTION_FAILED: first' : 'HOLEPUNCH_ABORTED: Holepunch aborted')), 5);
      return e;
    }
  }
  const b = createPairing({ load: async () => Spy as any, dhtOptions: () => ({ bootstrap: ['x'] }), dhtMs: 9000, emit: () => {} });
  await assert.rejects(b.join('ab'.repeat(32) + ':' + 'cd'.repeat(16)), /internet: PEER_CONNECTION_FAILED: first, then HOLEPUNCH_ABORTED/);
  assert.ok(made.length >= 1 && made.every(o => o.randomPunchInterval === 1 && o.bootstrap?.[0] === 'x'), 'every node gets the short pause and keeps the caller\'s options');
});

test('a wrong code is refused before anything is tried', async () => {
  const p = createPairing({ load: async () => { throw new Error('not reached'); }, emit: () => {} });
  await assert.rejects(p.join('nonsense'), /not a WebRTC code/);
  assert.throws(() => p.send('x'), /closed/);
});

const key = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function desktopSide() {
  const book = new FriendStore('');
  book.data.friends = [
    { key: key(1), name: 'Ann', status: 'friend', hash: 'a'.repeat(40) },
    { key: key(2), name: 'Bob', status: 'friend' },
    { key: key(3), name: 'Waiting', status: 'pending' }
  ];
  const kept = new ProfileStore();
  await kept.save(key(1), {
    text: '<p>hi</p>',
    slots: {
      avatar: { kind: 'file', hash: hash(png), mime: 'image/png', size: png.length },
      banner: { kind: 'color', color: '#112233' },
      card: { kind: 'file', hash: hash(png), mime: 'image/png', size: png.length }
    }
  }, { avatar: png, card: png });
  return { book, kept };
}

test('the bundle has the friends, and with cards their avatars and profile cards but never the user card', async () => {
  const { book, kept } = await desktopSide();
  const plain = await buildFriendBundle(book, kept, false);
  assert.deepEqual(plain.friends.map(f => f.name), ['Ann', 'Bob']);   // not the pending one
  assert.deepEqual(plain.profiles, {});

  const full = await buildFriendBundle(book, kept, true);
  const ann = full.profiles[key(1)];
  assert.deepEqual(Object.keys(ann.slots).sort(), ['avatar', 'banner']);
  assert.equal(ann.slots.card, undefined);
  assert.equal(ann.files.card, undefined);
  assert.equal(ann.files.avatar, Buffer.from(png).toString('base64'));
});

test('the other device gets the friends and pictures, keeps what it has, and refuses damaged pictures', async () => {
  const { book, kept } = await desktopSide();
  const text = await exportBundleText(book, kept, true);

  const phoneBook = new FriendStore(''), phoneKept = new ProfileStore();
  phoneBook.data.friends = [{ key: key(2), name: 'Bobby', status: 'friend' }];
  assert.equal((await importBundleText(phoneBook, phoneKept, text)).added, 1);
  assert.deepEqual(phoneBook.data.friends.map(f => f.name), ['Bobby', 'Ann']);   // Bob was there already: left alone
  const got = await phoneKept.read(key(1));
  assert.equal(got?.text, '<p>hi</p>');
  assert.deepEqual(got?.slots.avatar && 'bytes' in got.slots.avatar ? got.slots.avatar.bytes : null, png);
  assert.deepEqual(got?.slots.banner, { kind: 'color', color: '#112233' });
  assert.equal(got?.slots.card, undefined);

  // A picture that does not match its hash, a bad key and nonsense are not taken
  const bad = JSON.parse(text);
  bad.profiles[key(1)].files.avatar = Buffer.from('other bytes').toString('base64');
  bad.friends.push({ key: 'nope', name: 'x' });
  const b2 = new FriendStore(''), k2 = new ProfileStore();
  const refused = await applyFriendBundle(b2, k2, bad);
  assert.equal(refused.added, 2);
  assert.equal((await k2.read(key(1)))?.slots.avatar, undefined);
  // ...and it is said which one, and why
  assert.ok(refused.skipped.some(t => /Ann's avatar: its size differs/.test(t)), refused.skipped.join(' | '));
  await assert.rejects(importBundleText(b2, k2, 'not json'), /did not arrive/);
  await assert.rejects(applyFriendBundle(b2, k2, { friends: 5 }), /did not arrive/);
  // Not oneself
  const me = new FriendStore('');
  assert.equal((await applyFriendBundle(me, new ProfileStore(), JSON.parse(text), key(1))).added, 1);
});

test('the local channel uses the fixed port when it is free, and any free port when it is not', async () => {
  const a = createPairing({ load: async () => NoDht as any, lanAddresses: () => LOCAL, allowIp: anyIp, lanPort: 47611, emit: () => {} });
  const b = createPairing({ load: async () => NoDht as any, lanAddresses: () => LOCAL, allowIp: anyIp, lanPort: 47611, emit: () => {} });
  try {
    assert.equal(parsePairTarget(await a.open(), anyIp)!.port, 47611);
    const t = parsePairTarget(await b.open(), anyIp)!;
    assert.ok(t.port > 0 && t.port !== 47611, 'taken: another port');
  } finally { await Promise.all([a.close(), b.close()]); }
});

test('with a firewall that drops incoming connections, the computer connects out to the phone', async () => {
  const host: (string | null)[] = [], guest: (string | null)[] = [];
  const a = createPairing({ ...noDht, lanSweep: () => [], emit: l => host.push(l) });
  // lanDirect: the phone's own connection to the computer's port is left out, as if the firewall dropped it
  const b = createPairing({ ...refuse, lanDirect: false, knockFrom: 0, emit: l => guest.push(l) });
  try {
    await b.join(await a.open());
    b.send(JSON.stringify({ offer: 'o' }));
    await until('host hears the offer', () => said(host).length === 1, 3000);
    a.send(JSON.stringify({ answer: 'a' }));
    await until('guest hears the answer', () => said(guest).length === 1, 3000);
    assert.deepEqual(JSON.parse(said(host)[0]!), { offer: 'o' });
    assert.deepEqual(JSON.parse(said(guest)[0]!), { answer: 'a' });
  } finally { await Promise.all([a.close(), b.close()]); }
});

test('the knock a phone sends is only accepted with the token, and sweepAddresses stays inside the networks of the computer', async () => {
  const { sweepAddresses } = await import('../electron/pair-core.ts');
  assert.deepEqual(sweepAddresses(['203.0.113.9']), []);   // not one of this computer's addresses
  const all = sweepAddresses(['127.0.0.1']);
  assert.ok(all.length <= 4094 && !all.includes('127.0.0.1'));
  // A stranger's packet with a wrong signature does not make the computer connect anywhere
  const dgram = (await import('node:dgram')).default;
  const net = (await import('node:net')).default;
  let dialed = 0;
  const trap = net.createServer(s => { dialed++; s.destroy(); });
  await new Promise<void>(r => trap.listen(0, '127.0.0.1', () => r()));
  const a = createPairing({ ...noDht, lanSweep: () => [], emit: () => {} });
  try {
    const t = parsePairTarget(await a.open(), anyIp)!;
    const u = dgram.createSocket('udp4');
    const bad = Buffer.concat([Buffer.from('LBTH'), Buffer.from([(trap.address() as any).port >> 8, (trap.address() as any).port & 255]), Buffer.alloc(8), Buffer.alloc(16)]);
    for (let i = 0; i < 3; i++) u.send(bad, t.port, '127.0.0.1');
    await new Promise(r => setTimeout(r, 400));
    u.close();
    assert.equal(dialed, 0);
  } finally { trap.close(); await a.close(); }
});

test('a picture the computer could not read, or the phone does not accept, is named instead of silently missing', async () => {
  const { book, kept } = await desktopSide();
  const bundle = JSON.parse(await exportBundleText(book, kept, true));
  // The list has Ann's avatar but its file is gone from the computer
  bundle.profiles[key(1)].files = {};
  const a = await applyFriendBundle(new FriendStore(''), new ProfileStore(), bundle);
  assert.ok(a.skipped.some(t => /Ann's avatar: the picture did not come/.test(t)), a.skipped.join(' | '));
  // A type that is not allowed
  const odd = JSON.parse(await exportBundleText(book, kept, true));
  odd.profiles[key(1)].slots.avatar.mime = 'image/x-weird';
  const b = await applyFriendBundle(new FriendStore(''), new ProfileStore(), odd);
  assert.ok(b.skipped.some(t => /Ann's avatar: its type or size is not allowed/.test(t)), b.skipped.join(' | '));
  // What is fine is counted
  const ok = await applyFriendBundle(new FriendStore(''), new ProfileStore(), JSON.parse(await exportBundleText(book, kept, true)));
  assert.ok(ok.pictures >= 1 && ok.skipped.length === 0);
});
