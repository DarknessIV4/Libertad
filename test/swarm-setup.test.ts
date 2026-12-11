import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bucket, SetupScheduler, Unreachable, chooseNeighbors } from '../src/core/swarm-setup.ts';
import { MUMBLE_PROFILE, CALL_PROFILE } from '../src/core/swarm-transport.ts';
import { withoutRelay } from '../src/core/ice-filter.ts';
import { limits, latencyCeiling, degree } from '../src/core/seats.ts';

test('the bucket gives a burst of 15 and then 4 per second', () => {
  const b = new Bucket(MUMBLE_PROFILE);
  assert.equal(b.take(15, 0), true);
  assert.equal(b.take(1, 0), false);
  assert.equal(b.take(4, 1000), true);
  assert.equal(b.take(1, 1000), false);
});

// 16 viewers join within 2 seconds. Every viewer sends from its own signaling bucket (the limit is per sender), so each
// has its own scheduler. A link costs its initiator about 3 packets (an offer of 2 chunks and the answer's share).
function run(profile = MUMBLE_PROFILE) {
  const viewers = 16, perLink = 3, want = 2;
  const sched = Array.from({ length: viewers }, () => new SetupScheduler(profile, 2, 3));
  const bucket = Array.from({ length: viewers }, () => new Bucket(profile)); // an independent check of what each really sent
  const links = new Array<number>(viewers).fill(0);
  let jobs = 0;
  for (let v = 0; v < viewers; v++) for (let k = 0; k < want; k++) sched[v].add({ id: `${v}:${k}`, packets: perLink, readyAt: Math.floor((v * 2000) / viewers) });
  const finishing: { at: number; v: number; id: string }[] = [];
  let doneAt = 0;
  for (let t = 0; t <= 60_000; t += 100) {
    for (let i = finishing.length - 1; i >= 0; i--) if (finishing[i].at <= t) { const f = finishing.splice(i, 1)[0]; sched[f.v].done(f.id); links[f.v]++; }
    for (let v = 0; v < viewers; v++) for (const j of sched[v].poll(t)) {
      jobs++;
      assert.equal(bucket[v].take(j.packets, t), true, `bucket of viewer ${v} exceeded at ${t} ms`);
      finishing.push({ at: t + 400, v, id: j.id });
    }
    if (links.every(n => n >= want)) { doneAt = t; break; }
  }
  return { doneAt, jobs, links };
}

test('16 viewers joining within 2 seconds all reach 2 neighbors inside 15 s without exceeding the bucket', () => {
  const r = run();
  assert.ok(r.doneAt > 0 && r.doneAt <= 15_000, `done at ${r.doneAt}`);
  assert.equal(r.jobs, 32);
  console.log(`setup finished at ${r.doneAt} ms`);
});

test('one peer sending alone for many links is slowed by the Mumble limit, not broken by it', () => {
  // 32 links of 3 packets from ONE sender: 96 packets at 15 + 4/s cannot finish inside 15 s. This is why the swarm
  // gives every viewer its own signaling (R13) and the sharer only one roster message per interval.
  const s = new SetupScheduler(MUMBLE_PROFILE, 2, 3);
  for (let i = 0; i < 32; i++) s.add({ id: String(i), packets: 3, readyAt: 0 });
  let started = 0, t = 0;
  for (; t <= 60_000 && started < 32; t += 100) for (const j of s.poll(t)) { started++; s.done(j.id); }
  assert.equal(started, 32);
  assert.ok(t > 15_000);
});

test('the scheduler also works against the friend-call profile', () => {
  const r = run(CALL_PROFILE);
  assert.ok(r.doneAt > 0 && r.doneAt <= 15_000);
});

test('urgent jobs go first, and setup leaves a reserve of the bucket free', () => {
  const s = new SetupScheduler({ maxPacket: 1000, burst: 5, perSecond: 1, multiReceiver: false }, 10, 3);
  s.add({ id: 'a', packets: 3, readyAt: 0 });
  s.add({ id: 'b', packets: 3, readyAt: 0, urgent: true });
  const first = s.poll(0).map(j => j.id);
  assert.deepEqual(first, ['b'], 'a normal job would leave less than the reserve');
});

test('unreachable pairs are skipped for 60 s and then tried again', () => {
  const u = new Unreachable();
  u.mark(1, 2, 0);
  const roster = [1, 2, 3, 4].map(id => ({ id, spareInbound: 4 }));
  const pick = (now: number) => chooseNeighbors(1, roster, new Set(), 3, u, new Set(), now, () => 0.3).sort();
  assert.deepEqual(pick(1000), [3, 4]);
  assert.deepEqual(pick(61_000), [2, 3, 4]);
  // struck peers and linked peers are never chosen; full peers are skipped
  assert.deepEqual(chooseNeighbors(1, roster, new Set([3]), 3, new Unreachable(), new Set([4]), 0, () => 0.1), [2]);
  assert.deepEqual(chooseNeighbors(1, [{ id: 2, spareInbound: 0 }], new Set(), 3, new Unreachable(), new Set(), 0), []);
});

test('the neighbor chooser prefers peers with spare capacity', () => {
  const roster = [{ id: 2, spareInbound: 1 }, { id: 3, spareInbound: 99 }];
  let three = 0;
  let seed = 7;
  const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let i = 0; i < 1000; i++) if (chooseNeighbors(1, roster, new Set(), 1, new Unreachable(), new Set(), 0, rand)[0] === 3) three++;
  assert.ok(three > 900);
});

test('swarm links drop every relay route and keep STUN', () => {
  const servers = [
    { urls: 'stun:stun.example:3478' },
    { urls: ['stun:relay.example:3478', 'turn:relay.example:3478?transport=udp', 'turns:relay.example:443'], username: 'u', credential: 'c' }
  ];
  assert.deepEqual(withoutRelay(servers), [{ urls: ['stun:stun.example:3478'] }, { urls: ['stun:relay.example:3478'] }]);
  assert.deepEqual(withoutRelay([{ urls: 'turn:x', username: 'u', credential: 'c' }]), []);
});

test('hop depth: with a degree D random mesh the p95 depth stays within the latency budget H', () => {
  // N viewers, each linked to D random others plus the seeds linked to the sharer; breadth-first depth from the seeds
  for (const n of [32, 64, 256]) {
    const d = degree(n);
    let seed = n;
    const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const adj: Set<number>[] = Array.from({ length: n }, () => new Set());
    for (let i = 0; i < n; i++) while (adj[i].size < d) { const j = Math.floor(rand() * n); if (j !== i && adj[j].size < 2 * d) { adj[i].add(j); adj[j].add(i); } }
    const k = limits({ kind: 'server', swarmOn: true, n, rate: 4e6, uplink: 100e6 }).seeds;
    const depth = new Array<number>(n).fill(-1);
    const q: number[] = [];
    for (let i = 0; i < k; i++) { depth[i] = 1; q.push(i); }
    for (let h = 0; h < q.length; h++) for (const j of adj[q[h]]) if (depth[j] < 0) { depth[j] = depth[q[h]] + 1; q.push(j); }
    const reached = depth.filter(x => x >= 0).sort((a, b) => a - b);
    assert.equal(reached.length, n, 'everyone is reachable');
    const p95 = reached[Math.floor(reached.length * 0.95) - 1];
    const H = Math.floor(300 / 60);
    assert.ok(p95 <= H, `N=${n}: p95 depth ${p95} > ${H}`);
    assert.ok(latencyCeiling(d, 60) >= n);
    console.log(`N=${n}: D=${d}, seeds ${k}, p95 depth ${p95}, max ${reached[reached.length - 1]}`);
  }
});
