import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RangePlan, MIN_STEAL } from '../src/core/range-plan.ts';

const MB = 1024 * 1024;

test('the first source gets the whole file; a resumed prefix is not asked again', () => {
  const p = new RangePlan(10 * MB, 3 * MB);
  const a = p.next()!;
  assert.deepEqual(a.seg, { start: 3 * MB, pos: 3 * MB, end: 10 * MB });
  assert.equal(p.done, 3 * MB);
});

test('a second source takes half of what is left of the largest stretch, and the first is told its new end', () => {
  const p = new RangePlan(8 * MB);
  const a = p.next()!.seg;
  assert.deepEqual(p.accept(a, 0, MB), { skip: 0, take: MB });
  const b = p.next()!;
  assert.equal(b.victim, a);
  assert.equal(a.end, b.seg.start);
  assert.equal(b.seg.end, 8 * MB);
  assert.equal(a.end, 4.5 * MB);   // 1 MB done + half of the 7 MB left
  assert.equal(b.seg.start % 4096, 0);
});

test('a small remainder is not split', () => {
  const p = new RangePlan(MIN_STEAL + 10);
  p.next();
  assert.equal(p.next(), null);
});

test('many sources share the file and it completes exactly once', () => {
  const total = 64 * MB;
  const p = new RangePlan(total);
  const segs = [p.next()!.seg];
  for (let i = 0; i < 7; i++) { const n = p.next(); assert.ok(n); segs.push(n.seg); }
  // every byte belongs to exactly one segment
  const sorted = [...segs].sort((x, y) => x.start - y.start);
  assert.equal(sorted[0].start, 0);
  for (let i = 1; i < sorted.length; i++) assert.equal(sorted[i].start, sorted[i - 1].end);
  assert.equal(sorted.at(-1)!.end, total);
  // deliver everything in chunks of 48 KB, round robin
  const CH = 48 * 1024;
  let live = [...segs];
  while (live.length) {
    for (const s of [...live]) {
      const len = Math.min(CH, s.end - s.pos);
      const r = p.accept(s, s.pos, len)!;
      assert.equal(r.take, len);
      if (p.finished(s)) { p.finish(s); live = live.filter(x => x !== s); const n = p.next(); if (n) live.push(n.seg); }
    }
  }
  assert.ok(p.complete);
  assert.equal(p.done, total);
});

test('a source that goes away gives its stretch back, and a later source takes it', () => {
  const p = new RangePlan(10 * MB);
  const a = p.next()!.seg;
  const b = p.next()!.seg;
  p.accept(b, b.start, 100_000);
  p.release(b);
  assert.equal(p.unassigned, b.end - b.start - 100_000);
  const c = p.next()!.seg;
  assert.equal(c.start, b.start + 100_000);
  assert.equal(c.end, b.end);
  assert.ok(a.end <= b.start);
});

test('the resume point is the lowest byte not yet here', () => {
  const p = new RangePlan(10 * MB);
  const a = p.next()!.seg;
  const b = p.next()!.seg;
  p.accept(b, b.start, 500_000);
  p.accept(a, 0, 200_000);
  assert.equal(p.prefix(), 200_000);
  p.release(a);
  assert.equal(p.prefix(), 200_000);
});

test('repeated, late and overrunning chunks are handled', () => {
  const p = new RangePlan(4 * MB);
  const a = p.next()!.seg;
  p.accept(a, 0, 1000);
  assert.deepEqual(p.accept(a, 0, 1000), { skip: 1000, take: 0 });          // repeated
  assert.deepEqual(p.accept(a, 500, 1000), { skip: 500, take: 500 });       // overlapping
  assert.equal(p.accept(a, 5000, 100), null);                               // a gap: not from a sender that follows the rules
  const b = p.next()!;                                                       // the first is cut at its new end
  const over = p.accept(a, a.pos, 10 * MB)!;                                 // an old sender that does not know the new end
  assert.equal(a.pos, b.seg.start);
  assert.equal(over.take, b.seg.start - 1500);
  assert.ok(p.finished(a));
});
