import test from 'node:test';
import assert from 'node:assert/strict';
import DHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';
import { startTunnel } from '../scripts/tunnel-server.mjs';
import { withTcp } from '../electron/dht-tcp.ts';

// The blocked node's own UDP goes nowhere; only the TCP node knows the test network
async function setup() {
  const net = await createTestnet(10);
  const relay = await startTunnel({ udp: true, udpAnywhere: true });
  const keyPair = DHT.keyPair();
  const blocked = withTcp(new DHT({ bootstrap: [{ host: '127.0.0.1', port: 1 }] }), {
    keyPair, blocked: () => true, checkMs: 200, urls: () => [`ws://127.0.0.1:${relay.port}`],
    make: udx => new DHT({ bootstrap: net.bootstrap, udx: udx as any, ephemeral: true })
  });
  const plain = new DHT({ bootstrap: net.bootstrap });
  const end = async () => { await blocked.destroy({ force: true }); await plain.destroy({ force: true }); await relay.close(); await net.destroy(); };
  return { blocked, plain, keyPair, end };
}

test('UDP that nothing answers counts as blocked, without being told', { timeout: 60_000 }, async () => {
  const node = new DHT({ bootstrap: [{ host: '127.0.0.1', port: 1 }] }) as any;
  await node.fullyBootstrapped();
  assert.equal(node.bootstrapped, true);
  assert.equal(node.nodes.length, 0);
  await node.destroy();
});

const echo = (s: any) => { s.on('error', () => {}); s.on('data', (d: Buffer) => s.write(d)); };
function roundTrip(s: any, data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const got: Buffer[] = [];
    let n = 0;
    s.on('error', reject);
    s.on('data', (d: Buffer) => { got.push(d); if ((n += d.length) >= data.length) resolve(Buffer.concat(got)); });
    s.write(data);
  });
}
const big = Buffer.alloc(2_000_000, 7);

test('a node with no UDP dials a plain HyperDHT server over TCP', { timeout: 60_000 }, async () => {
  const t = await setup(), kp = DHT.keyPair();
  const server = t.plain.createServer(echo);
  await server.listen(kp);
  const s = t.blocked.connect(kp.publicKey, { keyPair: t.keyPair });
  assert.ok((await roundTrip(s, big)).equals(big));
  s.destroy();
  await t.end();
});

test('a plain HyperDHT node reaches a server whose UDP is blocked', { timeout: 60_000 }, async () => {
  const t = await setup();
  const server = t.blocked.createServer({}, echo);
  await server.listen(t.keyPair);
  let got: Buffer | undefined;
  for (let i = 0; i < 20 && !got; i++) {
    await new Promise(r => setTimeout(r, 500));
    const s = t.plain.connect(t.keyPair.publicKey, { localConnection: false });
    got = await roundTrip(s, big).catch(() => undefined);
    s.destroy();
  }
  assert.ok(got?.equals(big));
  await server.close();
  await t.end();
});
