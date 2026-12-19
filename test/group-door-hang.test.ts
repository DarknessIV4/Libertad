// Going online used to wait for the network answer of every saved group's door, one after the other: on a slow or blocked network
// (listen() never answers) it hung, the timer that dials the other members never started, and nobody could join a call. A door that
// failed stayed dead. These run without a network: the DHT is a double whose servers answer as the test says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupHub } from '../electron/group-hub.ts';
import { GroupStore, newGroupSecret, groupIdOf } from '../electron/group-store.ts';
import { GroupCalls } from '../electron/group-core.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const keys = () => ({ publicKey: new Uint8Array(32).fill(7), secretKey: new Uint8Array(64).fill(9) });

function fakeDht(listen: (n: number) => Promise<void>) {
  let made = 0, closed = 0;
  const dht = {
    createServer: () => {
      const n = ++made;
      return { listen: () => listen(n), close: async () => { closed++; } };
    },
    connect: () => { const s: any = { on() {}, once() {}, write() {}, destroy() {}, destroyed: false, setTimeout() {} }; return s; }
  };
  return { dht: dht as any, made: () => made, closed: () => closed };
}

function hubWith(dht: any, groups: number, tickMs = 20, now?: () => number) {
  const store = new GroupStore();
  for (let i = 0; i < groups; i++) {
    const secret = newGroupSecret();
    store.put({ id: groupIdOf(secret), name: `g${i}`, secret: hex(secret), createdAt: Date.now(), people: { members: [], gone: [] }, readAt: Date.now() } as any);
  }
  const kp = keys();
  const calls = { busy: () => false, ringingGroup: () => null, groupCall: () => null } as unknown as GroupCalls;
  return new GroupHub({ dht, keyPair: kp, store, calls, name: () => 'me', friendOfCallKey: () => undefined, friendName: () => 'x', changed() {}, onChat() {}, tickMs, ...(now && { now }) });
}

test('start() does not wait for doors that the network never answers', async () => {
  const f = fakeDht(() => new Promise<void>(() => {}));
  const hub = hubWith(f.dht, 5);
  const t = Date.now();
  await hub.start();
  const took = Date.now() - t;
  assert.ok(took < 4000, `start took ${took} ms with 5 hung doors`);
  assert.equal(f.made(), 5);
  await hub.stop();
});

test('a door whose announcement failed is made again', async () => {
  let calls = 0, clock = 1_000_000;
  const f = fakeDht(async () => { calls++; if (calls === 1) throw new Error('no network'); });
  const hub = hubWith(f.dht, 1, 10, () => clock);
  await hub.start();
  assert.equal(calls, 1);
  clock += 6000;   // past the first wait before another try
  await new Promise(r => setTimeout(r, 120));
  assert.equal(calls, 2, 'the door was announced again');
  await hub.stop();
});
