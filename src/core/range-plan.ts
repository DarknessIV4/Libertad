// Who fetches which bytes of a group file, Prism-download-manager style: the file starts as one segment on one source; whenever another
// source becomes available (or finishes its own segment) it takes half of the largest segment that is still being fetched, so every
// source works on its own stretch in parallel and the end of the file is shared out as the sources turn out to be fast or slow.
// No clock, no sockets: Node tests drive it (test/range-plan.test.ts).
//
// A segment is [start, end) with `pos` the next byte expected: [start, pos) has arrived. One source works on one segment at a time.

export interface Seg { start: number; pos: number; end: number }

export const MIN_STEAL = 1024 * 1024;   // never split a stretch that has less than twice this left: the restart costs a round trip
const ALIGN = 4096;

export class RangePlan {
  readonly total: number;
  private free: [number, number][];       // gaps nobody is fetching, ascending
  private active = new Set<Seg>();
  private minSteal: number;
  // Bytes that have arrived (the prefix that was on disk counts)
  done: number;

  // `have` is a prefix already on disk
  constructor(total: number, have = 0, minSteal = MIN_STEAL) {
    this.total = total;
    this.minSteal = minSteal;
    this.done = Math.min(total, Math.max(0, have));
    this.free = this.done < total ? [[this.done, total]] : [];
  }

  get complete(): boolean { return this.done >= this.total; }
  get sources(): number { return this.active.size; }

  // Everything below this is on disk, so a file that stops here can be continued from this byte
  prefix(): number {
    let p = this.total;
    for (const s of this.active) p = Math.min(p, s.pos);
    for (const [a] of this.free) p = Math.min(p, a);
    return p;
  }

  // The biggest unassigned gap, or null
  private takeFree(): Seg | null {
    if (!this.free.length) return null;
    let at = 0;
    for (let i = 1; i < this.free.length; i++) if (this.free[i][1] - this.free[i][0] > this.free[at][1] - this.free[at][0]) at = i;
    const [a, b] = this.free.splice(at, 1)[0];
    const seg = { start: a, pos: a, end: b };
    this.active.add(seg);
    return seg;
  }

  // A source asks for work. A gap first, else half of the largest stretch somebody is still fetching.
  // victim: the segment that was cut, which must be told its new end (its source is still sending to the old one)
  next(): { seg: Seg; victim?: Seg } | null {
    const seg = this.takeFree();
    if (seg) return { seg };
    let big: Seg | null = null;
    for (const s of this.active) if (!big || s.end - s.pos > big.end - big.pos) big = s;
    if (!big || big.end - big.pos < 2 * this.minSteal) return null;
    let mid = big.pos + Math.floor((big.end - big.pos) / 2);
    mid -= mid % ALIGN;
    if (mid <= big.pos || mid >= big.end) return null;
    const seg2 = { start: mid, pos: mid, end: big.end };
    big.end = mid;
    this.active.add(seg2);
    return { seg: seg2, victim: big };
  }

  // Bytes arrived for a segment at `off`: how many of them are wanted (taken from the start of the chunk's useful part).
  // skip: bytes at the front that were already here (a stretch that was asked again); take: the ones to write, at off + skip
  accept(seg: Seg, off: number, len: number): { skip: number; take: number } | null {
    if (!this.active.has(seg) || off > seg.pos) return null;
    const skip = seg.pos - off;
    if (skip >= len) return { skip: len, take: 0 };
    const take = Math.min(len - skip, seg.end - seg.pos);
    seg.pos += take;
    this.done += take;
    return { skip, take };
  }

  finished(seg: Seg): boolean { return seg.pos >= seg.end; }

  // The segment is done: its source is free for the next one
  finish(seg: Seg): void { this.active.delete(seg); }

  // The source stopped (left, said no, failed): what it has not delivered goes back to the gaps
  release(seg: Seg): void {
    if (!this.active.delete(seg) || seg.pos >= seg.end) return;
    this.free.push([seg.pos, seg.end]);
    this.free.sort((x, y) => x[0] - y[0]);
    // Neighbouring gaps join
    for (let i = this.free.length - 1; i > 0; i--) if (this.free[i - 1][1] === this.free[i][0]) { this.free[i - 1][1] = this.free[i][1]; this.free.splice(i, 1); }
  }

  // Free bytes nobody fetches (for the caller to know that a new source has something to do)
  get unassigned(): number { return this.free.reduce((n, [a, b]) => n + b - a, 0); }
  // The most a new source could take by stealing
  get stealable(): number { let m = 0; for (const s of this.active) m = Math.max(m, s.end - s.pos); return m >= 2 * this.minSteal ? m >> 1 : 0; }
}
