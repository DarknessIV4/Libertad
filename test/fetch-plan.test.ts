import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FetchPlan, LaneGovernor, SentLog } from '../src/core/fetch-plan.ts';
import { simulate } from './fetch-plan-sim.ts';

const MB = 1024 * 1024;
const PIECE = 256 * 1024;
const COUNT = 1000; // 250 MB
const ideal = (rates: number[]) => COUNT * PIECE / rates.reduce((a, b) => a + b, 0) * 1000;
const fmt = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

test('every piece is asked of exactly one source at first', () => {
  const p = new FetchPlan({ count: 100, pieceBytes: PIECE, pieceSize: () => PIECE });
  p.addSource('a', 'direct', 0);
  p.addSource('b', 'direct', 0);
  p.addSource('c', 'server', 0);
  const seen = new Set<number>();
  for (const w of p.drain()) for (const [a, b] of w.ranges) for (let k = a; k < b; k++) { assert.ok(!seen.has(k), `piece ${k} twice`); seen.add(k); }
  assert.ok(seen.size >= 16 && seen.size <= 100);
});

test('a piece that arrives is never asked again, and a duplicate is told so', () => {
  const p = new FetchPlan({ count: 20, pieceBytes: PIECE, pieceSize: () => PIECE });
  p.addSource('a', 'direct', 0);
  p.drain();
  assert.equal(p.onPiece('a', 0, 100), 'new');
  assert.equal(p.onPiece('a', 0, 200), 'dup');
  assert.equal(p.onPiece('zzz', 1, 200), 'unknown');
  assert.equal(p.haveCount, 1);
  for (const w of p.drain()) for (const [a, b] of w.ranges) assert.ok(!(a <= 0 && 0 < b));
});

test('pieces found on disk are skipped; pieces found bad are asked again', () => {
  const p = new FetchPlan({ count: 10, pieceBytes: PIECE, pieceSize: () => PIECE });
  for (let k = 0; k < 8; k++) p.markHave(k);
  p.markMissing(3);
  p.addSource('a', 'direct', 0);
  const asked = p.drain().flatMap(w => w.ranges).flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i));
  assert.deepEqual(asked.sort((x, y) => x - y), [3, 8, 9]);
});

test('pause asks every source to stop and keeps what arrived; resume asks again', () => {
  const p = new FetchPlan({ count: 50, pieceBytes: PIECE, pieceSize: () => PIECE });
  p.addSource('a', 'direct', 0);
  p.addSource('b', 'direct', 0);
  p.drain();
  p.onPiece('a', 0, 100);
  p.pause(200);
  const stop = p.drain();
  assert.equal(stop.length, 2);
  assert.ok(stop.every(w => w.ranges.length === 0));
  p.tick(5000);
  assert.equal(p.drain().length, 0, 'nothing is asked while paused');
  assert.equal(p.haveCount, 1);
  p.resume(6000);
  const again = p.drain();
  assert.ok(again.length > 0 && again.every(w => w.ranges.length > 0));
  assert.ok(!again.flatMap(w => w.ranges).some(([a, b]) => a <= 0 && 0 < b), 'the piece that arrived is not asked again');
});

// Follows the wants a plan sends, like a sender would: the lowest piece of the current lease goes first
function harness(p: FetchPlan) {
  const lease = new Map<string, number[]>();
  const absorb = () => { for (const w of p.drain()) lease.set(w.source, w.ranges.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i))); };
  const deliver = (id: string, t: number): number | null => {
    const k = (lease.get(id) ?? []).find(x => !p.has(x));
    if (k == null) return null;
    p.onPiece(id, k, t);
    return k;
  };
  return { absorb, deliver, lease };
}

test('a silent source loses its lease after the stall time, and its pieces are finished by another', () => {
  const p = new FetchPlan({ count: 60, pieceBytes: PIECE, pieceSize: () => PIECE });
  const h = harness(p);
  p.addSource('a', 'direct', 0);
  p.addSource('b', 'direct', 0);
  h.absorb();
  const heldByA = [...h.lease.get('a')!];
  assert.ok(heldByA.length > 0);
  let t = 0;
  for (let i = 0; i < 400 && !p.complete; i++) {
    t += 250;
    h.absorb();
    h.deliver('b', t);   // only b ever sends
    p.tick(t);
  }
  assert.ok(p.complete, 'the file was finished by b alone');
  assert.ok(heldByA.every(k => p.has(k)));
  assert.equal(p.stats().sources.find(s => s.id === 'a')!.rate, 0, 'a never delivered');
});

test('end game: a fast source does not wait for the slow one that holds the last pieces', () => {
  const p = new FetchPlan({ count: 6, pieceBytes: PIECE, pieceSize: () => PIECE, minStealMs: 100 });
  const h = harness(p);
  p.addSource('slow', 'direct', 0);
  p.addSource('fast', 'direct', 0);
  h.absorb();
  // fast delivers a piece every 30 ms, slow delivers one piece after 2 s
  let t = 0;
  p.onPiece('slow', h.lease.get('slow')![0], 2000);
  for (; t < 1500 && !p.complete; t += 30) { h.absorb(); h.deliver('fast', t); p.tick(t); }
  assert.ok(p.complete, `finished at ${t} ms, before the slow source's next piece`);
});

// ─── Simulation: the same downloads under the two strategies ─────────────────

test('simulation: four sources of very different speeds', () => {
  const rates = [10 * MB, 3 * MB, 1 * MB, 0.5 * MB];
  const sources = rates.map((rate, i) => ({ id: `s${i}`, rate }));
  const base = { count: COUNT, piece: PIECE, sources };
  const a = simulate('static', base), b = simulate('plan', base);
  const best = ideal(rates);
  console.log(`  ideal ${fmt(best)}, static ${fmt(a.ms)}, plan ${fmt(b.ms)}, plan wasted ${(b.wastedBytes / MB).toFixed(1)} MB of 250`);
  assert.ok(a.done && b.done);
  assert.ok(b.ms < best * 1.3, `plan within 30% of ideal (${fmt(b.ms)} vs ${fmt(best)})`);
  assert.ok(b.ms < a.ms / 3, 'plan is at least 3x faster than equal slices here');
  assert.ok(b.wastedBytes < 0.03 * COUNT * PIECE, 'under 3% of the file arrived twice');
});

test('simulation: slow control messages do not turn into repeated pieces', () => {
  const rates = [10 * MB, 3 * MB, 1 * MB, 0.5 * MB];
  const mk = (ctl: number) => ({ count: COUNT, piece: PIECE, sources: rates.map((rate, i) => ({ id: `s${i}`, rate, ctl })) });
  const without = simulate('plan', { ...mk(200), sentLog: false }), withLog = simulate('plan', mk(200));
  console.log(`  200 ms control delay: repeated pieces ${without.wastedBytes / PIECE} without the sent log, ${withLog.wastedBytes / PIECE} with it; ${fmt(without.ms)} vs ${fmt(withLog.ms)}`);
  assert.ok(withLog.wastedBytes < 0.02 * COUNT * PIECE);
  assert.ok(withLog.wastedBytes * 10 < without.wastedBytes, 'the log removes most of the repeats');
  assert.ok(withLog.ms < ideal(rates) * 1.2);
});

test('simulation: equal sources are not made worse', () => {
  const rates = [4 * MB, 4 * MB, 4 * MB, 4 * MB];
  const base = { count: COUNT, piece: PIECE, sources: rates.map((rate, i) => ({ id: `s${i}`, rate })) };
  const a = simulate('static', base), b = simulate('plan', base);
  console.log(`  ideal ${fmt(ideal(rates))}, static ${fmt(a.ms)}, plan ${fmt(b.ms)}`);
  assert.ok(b.done && b.ms < a.ms * 1.15);
});

test('simulation: one source goes silent at 10 s', () => {
  const rates = [5 * MB, 5 * MB, 5 * MB];
  const sources = rates.map((rate, i) => ({ id: `s${i}`, rate, dieAt: i === 2 ? 10_000 : undefined }));
  const base = { count: COUNT, piece: PIECE, sources };
  const a = simulate('static', base), b = simulate('plan', base);
  console.log(`  static: ${a.done ? fmt(a.ms) : `FAILED at ${fmt(a.ms)} (${a.reason})`}, plan ${fmt(b.ms)} (${b.done ? 'done' : 'not done'})`);
  assert.ok(b.done, 'plan finishes with the two sources that are left');
  // Two sources at 5 MB/s carry 250 MB in 25 s; the silent one costs its stall time (8 s) plus the lost 10 s of its work
  assert.ok(b.ms < 40_000, `finished in ${fmt(b.ms)}`);
  assert.ok(!a.done || a.ms > b.ms * 1.5, 'the equal-slices version is much slower or gives up');
});

test('simulation: a source that appears late is put to work at once', () => {
  const sources = [{ id: 'a', rate: 2 * MB }, { id: 'b', rate: 8 * MB, joinAt: 20_000 }];
  const b = simulate('plan', { count: COUNT, piece: PIECE, sources });
  const aloneOnly = COUNT * PIECE / (2 * MB) * 1000;
  console.log(`  alone ${fmt(aloneOnly)}, with the late one ${fmt(b.ms)}`);
  assert.ok(b.done && b.ms < aloneOnly * 0.5);
});

test('simulation: a lone source is neither slowed nor made to repeat itself', () => {
  const b = simulate('plan', { count: 400, piece: PIECE, sources: [{ id: 'only', rate: 2 * MB }] });
  const alone = 400 * PIECE / (2 * MB) * 1000;
  assert.ok(b.done && b.ms < alone * 1.05 && b.wastedBytes === 0);
});

test('simulation: a source behind the Mumble server (expensive requests) takes big leases and still helps', () => {
  const sources = [{ id: 'direct', rate: 6 * MB }, { id: 'server', rate: 0.24 * MB, kind: 'server' as const, ctl: 600 }];
  const b = simulate('plan', { count: COUNT, piece: PIECE, sources });
  console.log(`  direct alone ${fmt(COUNT * PIECE / (6 * MB) * 1000)}, with the server road ${fmt(b.ms)}`);
  assert.ok(b.done && b.ms < COUNT * PIECE / (6 * MB) * 1000 * 1.05);
});

// ─── SentLog ─────────────────────────────────────────────────────────────────

test('sent log: leaves out recent pieces of the same connection only', () => {
  const log = new SentLog(1000);
  log.record('c1', 'f', 5, 0);
  assert.deepEqual(log.filter('c1', 'f', [4, 5, 6], 500), [4, 6]);
  assert.deepEqual(log.filter('c2', 'f', [4, 5, 6], 500), [4, 5, 6], 'a new connection starts clean');
  assert.deepEqual(log.filter('c1', 'g', [5], 500), [5], 'another file');
  assert.deepEqual(log.filter('c1', 'f', [5], 1500), [5], 'after the time it may be sent again');
  log.forget('c1');
  assert.deepEqual(log.filter('c1', 'f', [5], 500), [5]);
});

test('sent log: a stop clears one file on one connection; a failed send can be taken back', () => {
  const log = new SentLog(10_000);
  log.record('c1', 'f', 1, 0); log.record('c1', 'f', 2, 0); log.record('c1', 'g', 1, 0); log.record('c2', 'f', 1, 0);
  log.reset('c1', 'f');
  assert.deepEqual(log.filter('c1', 'f', [1, 2], 10), [1, 2]);
  assert.deepEqual(log.filter('c1', 'g', [1], 10), [], 'the other file is untouched');
  assert.deepEqual(log.filter('c2', 'f', [1], 10), [], 'so is the other connection');
  log.unrecord('c2', 'f', 1);
  assert.deepEqual(log.filter('c2', 'f', [1], 10), [1]);
  // File ids that start the same way are not mixed up
  log.record('c1', 'ab', 7, 0); log.reset('c1', 'a');
  assert.deepEqual(log.filter('c1', 'ab', [7], 10), []);
});

test('sent log: stays bounded', () => {
  const log = new SentLog(60_000, 100);
  for (let i = 0; i < 1000; i++) log.record('c', 'f', i, i);
  assert.ok(log.filter('c', 'f', Array.from({ length: 1000 }, (_, i) => i), 1000).length >= 900);
});

// ─── Lanes ───────────────────────────────────────────────────────────────────

// A link where each lane gets `per` bytes/s until the total reaches `ceiling`
function drive(g: LaneGovernor, per: number, ceiling: number, seconds: number): number[] {
  let bytes = 0, t = 0;
  const seen: number[] = [];
  for (; t <= seconds * 1000; t += 1000) {
    const lanes = g.update(bytes, t);
    bytes += Math.min(per * lanes, ceiling);
    seen.push(lanes);
  }
  return seen;
}

test('lanes: grow while each lane is the limit, stop at the knee', () => {
  const g = new LaneGovernor();
  // 1 MB/s per lane, link carries 10 MB/s: the knee is between 8 and 16 lanes
  drive(g, 1 * MB, 10 * MB, 120);
  assert.ok(g.lanes === 8 || g.lanes === 16, `settled at ${g.lanes}`);
  assert.ok(g.settled);
});

test('lanes: stay at one when the limit is not per connection', () => {
  const g = new LaneGovernor();
  drive(g, 50 * MB, 5 * MB, 60);
  assert.equal(g.lanes, 1);
});

test('lanes: reach 32 when every lane is slow and the link is wide', () => {
  const g = new LaneGovernor();
  drive(g, 0.1 * MB, 100 * MB, 120);
  assert.equal(g.lanes, 32);
});

test('lanes: the cap from the transports is respected', () => {
  const g = new LaneGovernor();
  g.cap(4);
  drive(g, 0.1 * MB, 100 * MB, 120);
  assert.equal(g.lanes, 4);
});

test('lanes: when the network gets worse, a later probe does not blame the extra lane', () => {
  const g = new LaneGovernor({ reprobeMs: 20_000 });
  let bytes = 0;
  const run = (per: number, ceiling: number, from: number, to: number) => {
    for (let t = from; t < to; t += 1000) { const l = g.update(bytes, t); bytes += Math.min(per * l, ceiling); }
  };
  run(1 * MB, 10 * MB, 0, 100_000);
  const before = g.lanes;
  // The link halves: every lane is still the limit
  run(0.5 * MB, 5 * MB, 100_000, 400_000);
  assert.ok(g.lanes >= before, `kept ${g.lanes} (was ${before})`);
});
