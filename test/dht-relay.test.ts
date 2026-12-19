import test from 'node:test';
import assert from 'node:assert/strict';
import { setNamedBootstrap, namedBootstrap, withRelay } from '../src/core/dht-net.ts';
import { parseBootstrap } from '../src/core/bootstrap.ts';

const key = 'ab'.repeat(32);

test('a relay entry is kept apart from the bootstrap nodes', () => {
  const { list, bad } = parseBootstrap(`host.example:49737\nrelay:${key.toUpperCase()}`);
  assert.deepEqual([list, bad], [['host.example:49737', `relay:${key}`], []]);
  setNamedBootstrap(list);
  assert.deepEqual(namedBootstrap(), ['host.example:49737']);
  setNamedBootstrap([]);
});

test('the relay is used by a randomized node or after a failed punch, and never to reach itself', () => {
  setNamedBootstrap([`relay:${key}`]);
  const seen: any[] = [], errors: ((e: { code: string }) => void)[] = [];
  const node = withRelay({
    randomized: false,
    connect: (_k: Uint8Array, o: any) => { seen.push(o); return { on: (_: string, f: any) => errors.push(f), once: () => {} }; },
    createServer: (o: any) => o
  });
  const peer = new Uint8Array(32).fill(1), relay = new Uint8Array(32).fill(0xab);
  node.connect(peer, {});
  assert.equal(seen[0].relayThrough(), null);
  errors[0]!({ code: 'HOLEPUNCH_ABORTED' });
  node.connect(peer, {});
  assert.deepEqual(seen[1].relayThrough(), relay);
  node.connect(relay, {});
  assert.equal(seen[2].relayThrough, undefined);
  node.randomized = true;
  assert.deepEqual((node.createServer({}) as any).relayThrough(), relay);
  setNamedBootstrap([]);
});
