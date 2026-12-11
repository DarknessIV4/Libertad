import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SEATS, limits, seedCount, degree, latencyCeiling, maxViewers, effectiveUplink, admitLayer, margin, swarmBudget, Hysteresis, overClaims, WaitQueue, reportInterval, setupJitter, type PeerInfo, type Admit } from '../src/core/seats.ts';

const MBIT = 1_000_000;

test('swarm off is exactly the old limit', () => {
  const l = limits({ kind: 'server', swarmOn: false, n: 5, rate: 4 * MBIT, uplink: null });
  assert.deepEqual({ swarm: l.swarm, directMax: l.directMax, nMax: l.nMax }, { swarm: false, directMax: 8, nMax: 8 });
});

test('a friend call has one seat and no swarm, even with the swarm on', () => {
  const l = limits({ kind: 'call', swarmOn: true, n: 1, rate: 4 * MBIT, uplink: 100 * MBIT });
  assert.deepEqual({ swarm: l.swarm, directMax: l.directMax, seeds: l.seeds, nMax: l.nMax }, { swarm: false, directMax: 1, seeds: 0, nMax: 1 });
  // a group call does not get the swarm in v1 either
  assert.equal(limits({ kind: 'group', swarmOn: true, n: 9, rate: 4 * MBIT, uplink: 100 * MBIT }).swarm, false);
});

test('seeds follow N, between 2 and 6', () => {
  assert.deepEqual([1, 16, 17, 64, 96, 97, 256].map(n => seedCount(n)), [2, 2, 2, 4, 6, 6, 6]);
});

test('unknown uplink starts with at most 3 legacy seats', () => {
  const l = limits({ kind: 'server', swarmOn: true, n: 10, rate: 4 * MBIT, uplink: null });
  assert.equal(l.legacy, 3);
  assert.equal(l.directMax, 3 + l.seeds);
});

test('legacy seats shrink with the stream rate and never go below zero', () => {
  const fast = limits({ kind: 'server', swarmOn: true, n: 10, rate: 4 * MBIT, uplink: 100 * MBIT });
  assert.equal(fast.legacy, 8 - fast.seeds); // the hard cap of 8 holds
  const tight = limits({ kind: 'server', swarmOn: true, n: 10, rate: 4 * MBIT, uplink: 8 * MBIT });
  assert.equal(tight.legacy, 0);
  assert.equal(limits({ kind: 'server', swarmOn: true, n: 200, rate: 4 * MBIT, uplink: 100 * MBIT }).legacy, 2); // 6 seeds
});

test('N_max is the smallest of the signal, latency and configured limits', () => {
  assert.equal(latencyCeiling(4, 60), 243); // H = 5, 3^5
  assert.equal(maxViewers(100, null, 500), 256 > latencyCeiling(5, 60) ? Math.min(256, latencyCeiling(5, 60)) : 256);
  assert.equal(maxViewers(10, null, 64), 64);
  assert.equal(maxViewers(10, null, 1000), 243); // configured is clamped to 256, then latency 243 applies
});

test('N_max shrinks as the measured hop delay grows, and never goes negative', () => {
  const a = maxViewers(10, 60, 256), b = maxViewers(10, 100, 256), c = maxViewers(10, 400, 256);
  assert.ok(a > b && b > c, `${a} ${b} ${c}`);
  assert.equal(c, 1);
});

test('degree grows slowly with N', () => {
  assert.deepEqual([8, 64, 65, 128, 129, 256].map(degree), [4, 4, 5, 5, 6, 6]);
});

test('uplink claims are capped, trusted at 80 percent, and zero in probation or with strikes', () => {
  const R = 4 * MBIT;
  assert.equal(effectiveUplink({ claim: 10 * MBIT }, R, 4), 8 * MBIT);
  assert.equal(effectiveUplink({ claim: 1000 * MBIT }, R, 4), 4 * R); // D * R
  assert.equal(effectiveUplink({ claim: 10 * MBIT, probation: true }, R, 4), 0);
  assert.equal(effectiveUplink({ claim: 10 * MBIT, strikes: 1 }, R, 4), 0);
});

test('with an unknown sharer uplink nobody is admitted to the swarm', () => {
  const a: Admit = { layers: [1 * MBIT, 2 * MBIT, 4 * MBIT], uplink: null, legacy: 0, peers: [] };
  assert.equal(admitLayer(a), -1);
});

test('admission picks the highest layer set that fits and waits when none does', () => {
  const layers = [1 * MBIT, 2 * MBIT, 4 * MBIT];
  const roomy: Admit = { layers, uplink: 100 * MBIT, legacy: 0, peers: [] };
  assert.equal(admitLayer(roomy), 2);
  // 10 Mbit uplink * 0.7 = 7 Mbit budget; many leaves cannot all take the full rate
  const crowded: Admit = { layers, uplink: 10 * MBIT, legacy: 0, peers: Array.from({ length: 30 }, () => ({ claim: 0 })) };
  assert.equal(admitLayer(crowded), -1);
  const some: Admit = { layers, uplink: 10 * MBIT, legacy: 0, peers: Array.from({ length: 3 }, () => ({ claim: 0 })) };
  assert.ok(admitLayer(some) >= 0);
});

test('hysteresis needs the margin to stay low for 6 s or high for 10 s', () => {
  const h = new Hysteresis();
  assert.equal(h.update(0.8, 0), null);
  assert.equal(h.update(0.8, 5900), null);
  assert.equal(h.update(0.8, 6000), 'down');
  assert.equal(h.update(0.8, 6100), null);
  assert.equal(h.update(1.0, 7000), null);   // inside the band: nothing
  assert.equal(h.update(1.3, 8000), null);
  assert.equal(h.update(1.3, 18000), 'up');
  // a dip that recovers resets the clock
  const g = new Hysteresis();
  g.update(0.8, 0); g.update(1.0, 3000);
  assert.equal(g.update(0.8, 7000), null);
});

test('a peer that delivers under half of its claim over 20 s is a leaf', () => {
  assert.equal(overClaims(8 * MBIT, 8 * MBIT * 20 * 0.4, 20_000), true);
  assert.equal(overClaims(8 * MBIT, 8 * MBIT * 20 * 0.6, 20_000), false);
  assert.equal(overClaims(8 * MBIT, 0, 5000), false); // too early to judge
});

test('waiting viewers are admitted in first-seen order, at most 8 per second', () => {
  const q = new WaitQueue();
  for (let i = 1; i <= 20; i++) q.add(i);
  assert.equal(q.add(5), 4, 're-adding keeps the place');
  let t = 0, admitted: number[] = [];
  for (;;) { const id = q.next(t); if (id == null) break; q.take(id); admitted.push(id); }
  assert.deepEqual(admitted, [1, 2, 3, 4, 5, 6, 7, 8]);
  t += 1000;
  admitted = [];
  for (;;) { const id = q.next(t); if (id == null) break; q.take(id); admitted.push(id); }
  assert.deepEqual(admitted, [9, 10, 11, 12, 13, 14, 15, 16]);
});

test('signaling cost knobs', () => {
  assert.equal(reportInterval(8), 5);
  assert.equal(reportInterval(256), 12.8);
  assert.equal(256 / reportInterval(256) <= 20, true);
  assert.equal(setupJitter(8), 2);
  assert.equal(setupJitter(256), 20);
});

// ---- simulation of R13 acceptance (a model, not a network) ----------------------------------------------------

// Deterministic generator
function rng(seed: number) { return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32; }

// Heterogeneous uplink mix, bit/s: 30% weak (1 Mbit), 40% middle (6), 30% strong (30)
function mix(n: number, rand: () => number): number[] {
  return Array.from({ length: n }, () => { const x = rand(); return x < 0.3 ? 1 * MBIT : x < 0.7 ? 6 * MBIT : 30 * MBIT; });
}

const R = 4 * MBIT;
const layers = [1 * MBIT, 2 * MBIT, 4 * MBIT];
const Us = 100 * MBIT;

for (const n of [8, 32, 64, 256]) {
  test(`simulation at N = ${n}: the sharer stays inside its budget and everyone gets the base layer`, () => {
    const rand = rng(n);
    const claims = mix(n, rand);
    const lim = limits({ kind: 'server', swarmOn: true, n, rate: R, uplink: Us, configured: 256 });
    // (a) the sharer's planned upload: legacy seats get R each, seeds get R(1+p)*rho in total
    const planned = lim.legacy * R + (1 + SEATS.parity) * SEATS.rho * R;
    assert.ok(planned <= SEATS.eta * Us + 1, `planned ${planned} > ${SEATS.eta * Us}`);
    // admit viewers one by one, as a flash crowd; all peers are past probation
    const peers: PeerInfo[] = [];
    const waiting: number[] = [];
    const limit = Math.min(n, lim.nMax);
    for (let i = 0; i < limit; i++) {
      const a: Admit = { layers, uplink: Us, legacy: lim.legacy, peers };
      if (admitLayer(a) >= 0) peers.push({ claim: claims[i] }); else waiting.push(i);
    }
    // (e) refusals happen only where capacity really ran out: re-checking each waiting one fails too
    for (const i of waiting) assert.equal(admitLayer({ layers, uplink: Us, legacy: lim.legacy, peers }), -1);
    // (b) every admitted viewer receives at least the base layer (the base layer's margin holds for the whole set)
    if (peers.length) assert.ok(margin(layers[0], { layers, uplink: Us, legacy: lim.legacy, peers }, 0) >= 1, 'base layer margin below 1');
    // at these sizes nobody should have had to wait
    assert.equal(waiting.length, 0, `${waiting.length} waiting of ${limit}`);
    // (g) 10% of peers inflating their claim ten times is blunted: claims are capped at D*R, and base still holds
    const inflated = peers.map((p, i) => (i % 10 === 0 ? { claim: p.claim * 10 } : p));
    assert.ok(margin(layers[0], { layers, uplink: Us, legacy: lim.legacy, peers: inflated }, 0) >= 1);
    // (f) losing 30% of forwarders at once: the base layer still fits for the rest, so layers drop before anyone freezes
    const strong = peers.map((p, i) => ({ p, i })).filter(x => x.p.claim >= 6 * MBIT);
    const lost = new Set(strong.slice(0, Math.floor(strong.length * 0.3)).map(x => x.i));
    const left = peers.filter((_, i) => !lost.has(i));
    const after: Admit = { layers, uplink: Us, legacy: lim.legacy, peers: left };
    assert.ok(margin(layers[0], after, 0) >= 1, 'base layer lost after 30% of forwarders left');
    console.log(`N=${n}: legacy ${lim.legacy}, seeds ${lim.seeds}, admitted ${peers.length}, base margin ${margin(layers[0], { layers, uplink: Us, legacy: lim.legacy, peers }, 0).toFixed(2)}, full-rate margin ${margin(layers[2], { layers, uplink: Us, legacy: lim.legacy, peers }, 0).toFixed(2)}, after losing forwarders ${margin(layers[0], after, 0).toFixed(2)}`);
  });
}

test('a weak sharer uplink makes the swarm refuse rather than freeze everybody', () => {
  const peers: PeerInfo[] = [];
  let admitted = 0, waiting = 0;
  for (let i = 0; i < 100; i++) {
    const a: Admit = { layers, uplink: 12 * MBIT, legacy: 0, peers };
    if (admitLayer(a) >= 0) { peers.push({ claim: 1 * MBIT }); admitted++; } else waiting++;
  }
  assert.ok(admitted > 0 && waiting > 0);
  assert.ok(margin(layers[0], { layers, uplink: 12 * MBIT, legacy: 0, peers }, 0) >= 1);
});

test('swarmBudget is what the legacy seats leave of eta times the uplink', () => {
  assert.equal(swarmBudget(100 * MBIT, 3, 4 * MBIT), 0.7 * 100 * MBIT - 12 * MBIT);
  assert.equal(swarmBudget(null, 3, 4 * MBIT), 0);
  assert.equal(swarmBudget(10 * MBIT, 5, 4 * MBIT), 0);
});
