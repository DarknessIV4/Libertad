import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRingNotifier } from '../nodejs/src/ring.ts';

// localStorage the way the page has it, kept in memory
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); }
};
const svc = await import('../../src/lib/android-service.ts');

const TOKEN = 'a'.repeat(32);

// Stands in for the service's loopback listener (LibertadRingServer.java)
async function listener() {
  const seen: { path: string; token: string | undefined; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      seen.push({ path: req.url ?? '', token: req.headers['x-libertad-token'] as string | undefined, body });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { seen, port: (server.address() as AddressInfo).port, close: () => new Promise<void>(r => server.close(() => r())) };
}
const settle = () => new Promise(r => setTimeout(r, 80));

test('a call while the page is closed reaches the service, once, with the secret; the end cancels it', async () => {
  const l = await listener();
  const ring = createRingNotifier();
  ring.link(l.port, TOKEN);
  ring.update('Ann');
  ring.update('Ann');           // the same state again says nothing
  await settle();
  ring.update(null);
  ring.update(null);
  await settle();
  assert.deepEqual(l.seen.map(s => s.path), ['/ring', '/cancel']);
  assert.ok(l.seen.every(s => s.token === TOKEN));
  assert.equal(JSON.parse(l.seen[0].body).name, 'Ann');
  await l.close();
});

test('a call that rang before the service address was known is announced when it is', async () => {
  const l = await listener();
  const ring = createRingNotifier();
  ring.update('Bob');
  ring.link(l.port, TOKEN);
  await settle();
  assert.deepEqual(l.seen.map(s => s.path), ['/ring']);
  await l.close();
});

test('no service, or one that is gone, never throws', async () => {
  const ring = createRingNotifier();
  ring.update('Ann');           // not linked yet
  const l = await listener();
  const port = l.port;
  await l.close();              // nothing listens there any more
  ring.link(port, TOKEN);
  ring.update(null);
  await settle();
});

test('a bad ring address is refused', () => {
  const ring = createRingNotifier();
  assert.throws(() => ring.link(0, TOKEN));
  assert.throws(() => ring.link(5000, 'nope'));
  assert.throws(() => ring.link(5000, 'x'.repeat(32)));
});

test('the two checkboxes: keep online is off until chosen, the notification is on until chosen', () => {
  store.clear();
  assert.equal(svc.backgroundPref.keepOnline(), false);
  assert.equal(svc.backgroundPref.showNotification(), true);
  let told = 0;
  const off = svc.backgroundPref.subscribe(() => { told++; });
  svc.backgroundPref.setKeepOnline(true);
  svc.backgroundPref.setShowNotification(false);
  assert.equal(svc.backgroundPref.keepOnline(), true);
  assert.equal(svc.backgroundPref.showNotification(), false);
  assert.equal(told, 2);
  off();
  svc.backgroundPref.setKeepOnline(false);
  assert.equal(told, 2);
});

test('the notification is quiet only when nothing but friend discovery is up and it is switched off', async () => {
  store.clear();
  const starts: any[] = [];
  const service: any = { start: async (o: any) => { starts.push(o); return { microphone: false, ringPort: 4242, ringToken: TOKEN }; }, stop: async () => {} };
  const told: any[] = [];
  const keep = svc.createKeepAlive(async () => service, r => told.push(r));

  keep.update([svc.ONLINE_LABEL]);                       // notification on (default): normal
  svc.backgroundPref.setShowNotification(false);
  keep.refresh();                                          // switched off: quiet
  keep.update(['Home', svc.ONLINE_LABEL]);                // connected to a server: normal again
  keep.update([svc.ONLINE_LABEL, `${svc.CALL_PREFIX}Ann`]); // in a call: normal
  await settle();
  assert.deepEqual(starts.map(s => s.quiet), [false, true, false, false]);
  assert.equal(told.length, 4);
  assert.deepEqual(told[0], { microphone: false, ringPort: 4242, ringToken: TOKEN });
  assert.deepEqual(svc.serviceLabels.get(), [svc.ONLINE_LABEL, `${svc.CALL_PREFIX}Ann`]);
});

test('only friend discovery up means the app may close itself', () => {
  assert.equal(svc.onlyOnline([svc.ONLINE_LABEL]), true);
  assert.equal(svc.onlyOnline([]), false);
  assert.equal(svc.onlyOnline(['Home', svc.ONLINE_LABEL]), false);
  assert.equal(svc.onlyOnline([svc.ONLINE_LABEL, `${svc.RING_PREFIX}Ann`]), false);
  assert.equal(svc.onlyOnline([svc.ONLINE_LABEL, `${svc.CALL_PREFIX}Ann`]), false);
});

test('with the background choice on, an empty list only stops the service when it stays empty (the page was just opening); with it off it stops at once', async () => {
  const stops: number[] = [];
  const service: any = { start: async () => ({ microphone: false }), stop: async () => { stops.push(Date.now()); } };
  const timers: { fn: () => void; ms: number }[] = [];
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  (globalThis as any).setTimeout = (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; };
  (globalThis as any).clearTimeout = (id: number) => { if (id) timers[id - 1] = { fn: () => {}, ms: 0 }; };
  try {
    // Off: stops now
    svc.backgroundPref.setKeepOnline(false);
    let keep = svc.createKeepAlive(async () => service);
    keep.update([]);
    await new Promise<void>(r => realSet(r as () => void, 20));
    assert.equal(stops.length, 1);
    // On: waits; coming online again in between cancels the stop
    svc.backgroundPref.setKeepOnline(true);
    keep = svc.createKeepAlive(async () => service);
    keep.update([]);
    keep.update([svc.ONLINE_LABEL]);
    for (const t of timers) t.fn();
    await new Promise<void>(r => realSet(r as () => void, 20));
    assert.equal(stops.length, 1);
    // On: still empty when the wait is over: stops
    keep.update([]);
    const wait = timers.at(-1)!;
    assert.equal(wait.ms, svc.STOP_GRACE_MS);
    wait.fn();
    await new Promise<void>(r => realSet(r as () => void, 20));
    assert.equal(stops.length, 2);
  } finally {
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear;
    svc.backgroundPref.setKeepOnline(false);
  }
});

test('a backend that went online without a page tells the service, with the secret', async () => {
  const l = await listener();
  const ring = createRingNotifier();
  ring.link(l.port, TOKEN);
  ring.online();
  await settle();
  assert.deepEqual(l.seen.map(s => s.path), ['/online']);
  assert.equal(l.seen[0].token, TOKEN);
  await l.close();
  createRingNotifier().online();   // not linked: nothing happens, nothing throws
});
