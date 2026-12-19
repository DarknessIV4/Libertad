import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SimLink, type SimOptions } from '../src/core/sim-link.ts';
import { rng } from './swarm-sim.ts';

// A clock and a timer that only move when the test says so
function world(o: Partial<SimOptions> = {}) {
  let t = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const opts: SimOptions = { loss: 0, delayMs: 0, jitterMs: 0, rateBps: 0, fragment: 0, rand: rng(1), now: () => t, later: (fn, ms) => { timers.push({ at: t + ms, fn }); }, ...o };
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const n = timers[0];
      if (!n || n.at > end) break;
      timers.shift(); t = Math.max(t, n.at); n.fn();
    }
    t = end;
  };
  return { opts, advance, now: () => t };
}

test('a message arrives after the delay, and not before', () => {
  const w = world({ delayMs: 40 });
  const l = new SimLink(1, w.opts);
  const got: number[] = [];
  l.deliver = () => got.push(w.now());
  l.send(new Uint8Array(100));
  w.advance(39); assert.equal(got.length, 0);
  w.advance(2); assert.deepEqual(got, [40]);
});

test('the rate limit makes a big message arrive later, and what waits shows as buffered', () => {
  const w = world({ rateBps: 8_000_000 }); // 1 MB/s
  const l = new SimLink(1, w.opts);
  const got: number[] = [];
  l.deliver = () => got.push(w.now());
  l.send(new Uint8Array(500_000));
  assert.equal(l.buffered(), 500_000);
  w.advance(250); assert.equal(l.buffered(), 250_000); assert.equal(got.length, 0);
  w.advance(251); assert.equal(got.length, 1);
  assert.equal(l.buffered(), 0);
});

test('the low callback fires when what waits has gone below 200 kB', () => {
  const w = world({ rateBps: 8_000_000 });
  const l = new SimLink(1, w.opts);
  let at = -1;
  l.onLow(() => { at = w.now(); });
  l.send(new Uint8Array(600_000));
  w.advance(1000);
  assert.ok(at >= 399 && at <= 401, `fired at ${at}`);
});

test('one lost packet loses the whole message: 1% packet loss costs a 16 kB piece about 13%, a 1.1 kB piece about 1%', () => {
  const run = (size: number) => {
    const w = world({ loss: 0.01, fragment: 1200, rand: rng(7) });
    const l = new SimLink(1, w.opts);
    let got = 0;
    l.deliver = () => got++;
    for (let i = 0; i < 20000; i++) l.send(new Uint8Array(size));
    w.advance(10);
    return l.lost / l.sent;
  };
  const big = run(16000), small = run(1100);
  assert.ok(big > 0.11 && big < 0.16, `16 kB: ${big}`);
  assert.ok(small > 0.006 && small < 0.014, `1.1 kB: ${small}`);
});

test('a closed link delivers nothing more', () => {
  const w = world({ delayMs: 10 });
  const l = new SimLink(1, w.opts);
  let got = 0;
  l.deliver = () => got++;
  l.send(new Uint8Array(10));
  l.close();
  w.advance(100);
  assert.equal(got, 0);
});
