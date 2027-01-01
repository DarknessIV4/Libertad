// A link through a tunnel or a friend's computer that has nothing to say must stay up past the idle timeout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { startTunnel } from '../scripts/tunnel-server.mjs';
import { dialTunnel, withTunnels } from '../electron/dht-tunnel.ts';

const pair = () => {
  const k = generateKeyPairSync('ed25519');
  const pub = k.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32), seed = k.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  return { publicKey: Buffer.from(pub), secretKey: Buffer.concat([seed, pub]) };
};
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test('a quiet tunnel link is kept up', async t => {
  const server = await startTunnel({ port: 0 }), url = `ws://127.0.0.1:${server.port}/`;
  const me = pair(), them = pair();
  const node = withTunnels({ connect: () => null, createServer: () => ({ listen: async () => {}, close: async () => {} }) } as any, () => [url]) as any;
  let theirs: any;
  const listener = node.createServer({}, (s: any) => { theirs = s; s.setTimeout(600); s.on('error', () => {}); s.resume(); });
  await listener.listen(them);
  await wait(300);
  const mine = await dialTunnel(url, them.publicKey, me).socket;
  mine.on('error', () => {});
  mine.resume();
  mine.setTimeout(600);
  t.after(async () => { mine.destroy(); await listener.close(); await server.close(); });
  await wait(2000);
  assert.equal(mine.destroyed, false, 'the dialing side dropped the link');
  assert.equal(theirs.destroyed, false, 'the answering side dropped the link');
});
