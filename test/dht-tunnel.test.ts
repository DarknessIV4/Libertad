import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import DHT from 'hyperdht';
import { startTunnel } from '../scripts/tunnel.mjs';
import { dialTunnel, withTunnels } from '../electron/dht-tunnel.ts';
import { parseBootstrap } from '../src/core/bootstrap.ts';

const kp = (n: number) => DHT.keyPair(Buffer.alloc(32, n));

// A node on a network with no UDP: nothing direct ever opens
function blocked() {
  const stuck = () => Object.assign(new EventEmitter(), { destroy(this: EventEmitter) { this.emit('close'); } });
  return { bootstrapped: false, connect: stuck, createServer: () => ({ listen: () => new Promise(() => {}), close: async () => {} }), destroy: async () => {} };
}

test('a wss address is a tunnel entry', () => {
  assert.deepEqual(parseBootstrap('wss://Tunnel.example.com/ host:1 wss://u:p@x.y'), { list: ['wss://tunnel.example.com', 'host:1'], bad: ['wss://u:p@x.y'] });
});

test('with no UDP, two nodes connect through the tunnel, pass data both ways and close', async () => {
  const tunnel = await startTunnel();
  const urls = () => [`ws://127.0.0.1:${tunnel.port}`];
  const a = withTunnels(blocked() as any, urls), b = withTunnels(blocked() as any, urls);
  const big = Buffer.alloc(3_000_000, 7);
  let caller = '';
  const server = b.createServer({ firewall: () => false }, (s: any) => { caller = s.remotePublicKey.toString('hex'); s.on('data', (d: Buffer) => s.write(d)); });
  await server.listen(kp(2));
  const socket = a.connect(kp(2).publicKey, { keyPair: kp(1) });
  const chunks: Buffer[] = [];
  let got = 0;
  const all = new Promise<void>(done => socket.on('data', (d: Buffer) => { chunks.push(d); if ((got += d.length) === big.length) done(); }));
  socket.write(big);
  await all;
  assert.ok(Buffer.concat(chunks).equals(big));
  assert.equal(caller, kp(1).publicKey.toString('hex'));
  socket.end();
  await once(socket, 'close');
  await server.close();
  await tunnel.close();
});

test('a refused caller gets no connection, and an absent key cannot be dialed', async () => {
  const tunnel = await startTunnel(), url = `ws://127.0.0.1:${tunnel.port}`;
  const b = withTunnels(blocked() as any, () => [url]);
  let reached = 0;
  const server = b.createServer({ firewall: () => true }, () => { reached++; });
  await server.listen(kp(2));
  const s = await dialTunnel(url, kp(2).publicKey, kp(1)).socket;
  s.resume();
  await once(s, 'close');
  assert.equal(reached, 0);
  await assert.rejects(dialTunnel(url, kp(9).publicKey, kp(1)).socket, /not on this tunnel/);
  await server.close();
  await tunnel.close();
});

test('a key cannot be registered without its secret key', async () => {
  const tunnel = await startTunnel(), url = `ws://127.0.0.1:${tunnel.port}`;
  const fake = { publicKey: kp(2).publicKey, secretKey: kp(3).secretKey };
  const b = withTunnels(blocked() as any, () => [url]);
  const server = b.createServer({}, () => {});
  server.listen(fake).catch(() => {});
  await new Promise(r => setTimeout(r, 500));
  await assert.rejects(dialTunnel(url, kp(2).publicKey, kp(1)).socket, /not on this tunnel/);
  await server.close();
  await tunnel.close();
});

// The real friend and saved group code over the tunnel, with the direct network switched off
test('two friends come online to each other through the tunnel alone', async () => {
  const { P2p, FriendStore } = await import('../electron/p2p-core.ts');
  const tunnel = await startTunnel(), url = `ws://127.0.0.1:${tunnel.port}`;
  const states: any[] = [null, null];
  const nodes = [1, 2].map((n, i) => {
    const store = new FriendStore(`/tmp/libertad-tunnel-test-${process.pid}-${n}.json`);
    store.data.friends = [{ key: kp(3 - n).publicKey.toString('hex'), name: `f${n}`, status: 'friend' }];
    return new P2p({ dht: withTunnels(blocked() as any, () => [url]) as any, keyPair: kp(n), store, name: `n${n}`, onState: s => { states[i] = s; }, onAudio: () => {} });
  });
  await Promise.all(nodes.map(n => n.start()));
  for (let i = 0; i < 100 && !states.every(s => s?.friends[0]?.online); i++) await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(states.map(s => s.friends[0].online), [true, true]);
  await Promise.all(nodes.map(n => n.stop()));
  await tunnel.close();
});

const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 150 && !ok(); i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(ok(), what);
};

test('friend calls, group calls and saved groups work through the tunnel alone', async () => {
  const { P2p, FriendStore } = await import('../electron/p2p-core.ts');
  const tunnel = await startTunnel(), url = `ws://127.0.0.1:${tunnel.port}`;
  const states: any[] = [null, null];
  let heard = 0, groupHeard = 0;
  const nodes = [1, 2].map((n, i) => {
    const store = new FriendStore(`/tmp/libertad-tunnel-call-${process.pid}-${n}.json`);
    store.data.friends = [{ key: kp(3 - n).publicKey.toString('hex'), name: `f${n}`, status: 'friend' }];
    return new P2p({ dht: withTunnels(blocked() as any, () => [url]) as any, keyPair: kp(n), callKeyPair: kp(n + 10), mlsSeed: Buffer.alloc(32, n + 20), store, name: `n${n}`,
      onState: s => { states[i] = s; }, onAudio: () => { heard++; }, onGroupAudio: () => { groupHeard++; } });
  });
  const [a, b] = nodes as [any, any], other = kp(2).publicKey.toString('hex');
  await Promise.all(nodes.map(n => n.start()));
  await until(() => states.every(s => s?.friends[0]?.online), 'friends online');

  assert.ok(a.callFriend(other));
  await until(() => states[1].call?.state === 'ringing', 'call rings');
  b.acceptCall();
  await until(() => states.every(s => s.call?.state === 'active'), 'call active');
  a.sendAudio(0, false, new Uint8Array(40));
  await until(() => heard > 0, 'call audio');
  a.hangUp();
  await until(() => states.every(s => !s.call), 'call over');

  assert.ok(await a.startGroup([other], 'g'));
  await until(() => states[1].group?.state === 'ringing', 'group rings');
  b.acceptGroup();
  await until(() => states.every(s => s.group?.state === 'active'), 'group active');
  let frame = 0;
  await until(() => { a.sendGroupAudio(frame++, false, -20, new Uint8Array(40)); return groupHeard > 0; }, 'group audio');
  assert.ok(a.endGroup());
  await until(() => states.every(s => !s.group), 'group over');

  const id = await a.createSavedGroup('saved', [other]);
  assert.ok(id);
  await until(() => states[1].group?.state === 'ringing', 'saved group rings the friend');
  b.acceptGroup();
  await until(() => states[1].groups.some((g: any) => g.id === id), 'saved group reaches the friend');
  await until(() => states.every(s => s.group?.state === 'active'), 'in the saved group call');

  await Promise.all(nodes.map(n => n.stop()));
  await tunnel.close();
});

test('with a real HyperDHT node and a tunnel set, the direct link still works', async () => {
  const createTestnet = (await import('hyperdht/testnet.js')).default;
  const net = await createTestnet(3), tunnel = await startTunnel();
  const urls = () => [`ws://127.0.0.1:${tunnel.port}`];
  const a = withTunnels(new DHT({ bootstrap: net.bootstrap, host: '127.0.0.1' }), urls), b = withTunnels(new DHT({ bootstrap: net.bootstrap, host: '127.0.0.1' }), urls);
  const server = b.createServer({}, (s: any) => { s.on('error', () => {}); s.on('data', (d: Buffer) => s.write(d)); });
  await server.listen(kp(2));
  const s = a.connect(kp(2).publicKey, { keyPair: kp(1) });
  s.write('hi');
  const [d] = await once(s, 'data');
  assert.equal(String(d), 'hi');
  assert.ok(s.rawStream, 'the direct link, not the tunnel');
  s.destroy();
  await server.close();
  await a.destroy(); await b.destroy(); await net.destroy(); await tunnel.close();
});
