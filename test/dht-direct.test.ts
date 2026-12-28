import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import DHT from 'hyperdht';
import { startDirect, mapPort, trackerPeers } from '../electron/dht-direct.ts';
import { dialTunnel, withTunnels } from '../electron/dht-tunnel.ts';
import { setNamedBootstrap, directConfig, tunnelUrls } from '../src/core/dht-net.ts';
import { parseBootstrap } from '../src/core/bootstrap.ts';

const kp = (n: number) => DHT.keyPair(Buffer.alloc(32, n));
const hex = (n: number) => kp(n).publicKey.toString('hex');
const listen = (s: http.Server) => new Promise<number>(r => s.listen(0, '127.0.0.1', () => r((s.address() as any).port)));
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 150 && !ok(); i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(ok(), what);
};
function blocked() {
  const stuck = () => Object.assign(new EventEmitter(), { destroy(this: EventEmitter) { this.emit('close'); } });
  return { bootstrapped: false, connect: stuck, createServer: () => ({ listen: () => new Promise(() => {}), close: async () => {} }), destroy: async () => {} };
}
// A tracker that remembers who announced what
function tracker() {
  const seen = new Map<string, Set<number>>();
  return http.createServer((req, res) => {
    const hash = /info_hash=([^&]+)/.exec(req.url!)![1]!, port = Number(/[?&]port=(\d+)/.exec(req.url!)![1]);
    if (!seen.has(hash)) seen.set(hash, new Set());
    seen.get(hash)!.add(port);
    const list = Buffer.concat([...seen.get(hash)!].map(p => Buffer.from([127, 0, 0, 1, p >> 8, p & 255])));
    res.end(Buffer.concat([Buffer.from(`d8:intervali60e5:peers${list.length}:`), list, Buffer.from('e')]));
  });
}

test('the direct entries are read and a lookup is not taken for an address', () => {
  assert.deepEqual(parseBootstrap('direct:on tracker:https://t.example/announce direct:99999').list, ['direct:on', 'tracker:https://t.example/announce']);
  assert.deepEqual(trackerPeers(Buffer.concat([Buffer.from('d5:peers12:'), Buffer.from([1, 2, 3, 4, 0, 1, 5, 6, 7, 8, 1, 187]), Buffer.from('e')])), ['5.6.7.8:443']);
});

test('the router is asked for 443 and the mapping is removed again', async () => {
  const calls: string[] = [];
  const router = http.createServer((req, res) => {
    if (req.method === 'GET') return void res.end('<serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/c</controlURL>');
    const action = String(req.headers.soapaction).split('#')[1]!.replace('"', '');
    calls.push(action);
    res.statusCode = action.startsWith('Get') ? 500 : 200;
    res.end();
  });
  const port = await listen(router);
  const m = await mapPort(8443, [`http://127.0.0.1:${port}/d.xml`]);
  assert.equal(m.port, 443);
  await m.close();
  assert.deepEqual(calls, ['GetSpecificPortMappingEntry', 'AddPortMapping', 'DeletePortMapping']);
  router.close();
});

// One reachable person (3) and two on networks with no UDP (1, 2). Only the address book is shared.
test('two blocked friends find a reachable friend and connect through them, with no server', async () => {
  const t = tracker(), url = `http://127.0.0.1:${await listen(t)}/announce`;
  setNamedBootstrap(['direct:18443', `tracker:${url}`]);
  assert.equal(directConfig()!.port, 18443);
  // The reachable friend runs in its own process, as on another computer
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startDirect } from './electron/dht-direct.ts';
    import { setNamedBootstrap } from './src/core/dht-net.ts';
    setNamedBootstrap(['direct:18443', 'tracker:${url}']);
    startDirect({ self: [Buffer.from('${hex(3)}', 'hex')], friends: () => ['${hex(1)}', '${hex(2)}'].map(key => ({ key, status: 'friend' })), found: () => {}, routers: [], everyMs: 300 });
  `], { stdio: 'inherit' });
  setNamedBootstrap(['direct:on', `tracker:${url}`]);
  assert.equal(directConfig()!.port, 8443);
  const look = startDirect({ self: [kp(1).publicKey], friends: () => [{ key: hex(3), status: 'pending' }], found: () => {}, listen: false, everyMs: 300 });
  await until(() => tunnelUrls().includes('wss://127.0.0.1:18443/direct'), 'found on the tracker');

  const a = withTunnels(blocked() as any), b = withTunnels(blocked() as any);
  const server = b.createServer({}, (s: any) => { s.on('error', () => {}); s.on('data', (d: Buffer) => s.write(d)); });
  await server.listen(kp(2));
  await new Promise(r => setTimeout(r, 1500));
  const s = a.connect(kp(2).publicKey, { keyPair: kp(1) });
  let got = '';
  s.on('error', () => {});
  s.on('data', (d: Buffer) => { got += d; });
  s.write('hi');
  console.log('URLS', tunnelUrls());
  await until(() => got === 'hi', 'data through the friend');
  s.destroy();
  await server.close();
  await look();
  child.kill();
  setNamedBootstrap([]);
  t.close();
});

test('a stranger cannot wait on my computer to be called', async () => {
  setNamedBootstrap(['direct:18543', 'tracker:http://127.0.0.1:1/announce']);
  const stop = startDirect({ self: [kp(3).publicKey], friends: () => [], found: () => {}, routers: [] });
  await until(() => tunnelUrls().length === 1, 'listening');
  // From this computer everything is allowed, so ask over another local address
  const { networkInterfaces } = await import('node:os');
  const lan = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)?.address;
  if (lan) {
    const url = `wss://${lan}:18543/direct`;
    const n = withTunnels(blocked() as any, () => [url]);
    const server = n.createServer({}, () => {});
    server.listen(kp(9)).catch(() => {});
    await new Promise(r => setTimeout(r, 800));
    await assert.rejects(dialTunnel(url, kp(9).publicKey, kp(1)).socket, /not on this tunnel/);
    await server.close();
  }
  await stop();
  setNamedBootstrap([]);
});
