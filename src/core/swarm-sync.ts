// Keeping the sound of a swarm stream in step with its picture. Pure code, no DOM (test/swarm-sync.test.ts).
//
// The picture and the sound travel as separate frames. The sharer stamps both with ONE clock (its own, in ms, see CaptureClock).
// A viewer cannot compare that clock with its own, but it does not have to: for each kind it measures lag = (arrival - stamp),
// and the smallest lag seen lately is that kind's fastest path (the unknown clock difference is the same for both kinds and
// cancels). The faster kind is then held back until both play at the same lag. Nothing here is a guess about the network: it
// only equalizes what was measured.

export type Kind = 'audio' | 'video';

// u32 millisecond stamps wrap; differences are taken modulo 2^32 and read as signed
const diff = (a: number, b: number): number => (Math.round(a) - Math.round(b)) | 0;

// A minimum over a sliding window, in buckets so it stays small at 60 values a second
class WindowMin {
  private b: { start: number; min: number }[] = [];
  private windowMs: number;
  private bucketMs: number;
  constructor(windowMs: number, bucketMs = 500) { this.windowMs = windowMs; this.bucketMs = bucketMs; }
  add(now: number, v: number): void {
    const last = this.b[this.b.length - 1];
    if (last && now - last.start < this.bucketMs) last.min = Math.min(last.min, v);
    else this.b.push({ start: now, min: v });
    this.prune(now);
  }
  private prune(now: number): void { while (this.b.length && now - this.b[0].start > this.windowMs) this.b.shift(); }
  get(now: number): number | null {
    this.prune(now);
    return this.b.length ? Math.min(...this.b.map(x => x.min)) : null;
  }
}

export interface SyncOptions {
  windowMs?: number;      // how far back the fastest path is looked for
  marginMs?: number;      // extra room so ordinary jitter does not put the slower kind behind its own target
  maxHoldMs?: number;     // the longest a frame is ever held
  maxSkewMs?: number;     // two kinds this far apart are not from one clock (an old sharer): do nothing
  trimMs?: () => number;  // owner knob: positive holds the picture longer, negative holds the sound longer
}

export class PlayoutSync {
  private win: Record<Kind, WindowMin>;
  private ref: number | null = null;
  private o: Required<Omit<SyncOptions, 'trimMs'>> & { trimMs: () => number };
  private last: Record<Kind, number> = { audio: -Infinity, video: -Infinity };
  private lastHold: Record<Kind, number> = { audio: 0, video: 0 };

  constructor(opts: SyncOptions = {}) {
    this.o = { windowMs: 6000, marginMs: 20, maxHoldMs: 600, maxSkewMs: 1500, trimMs: () => 0, ...opts };
    this.win = { audio: new WindowMin(this.o.windowMs), video: new WindowMin(this.o.windowMs) };
  }

  // A frame of this kind is ready to play at `nowMs` (the viewer's clock); `ts` is the sharer's stamp. Returns how long to hold it.
  note(kind: Kind, ts: number, nowMs: number): number {
    const raw = diff(nowMs, ts);
    if (this.ref === null) this.ref = raw;
    const lag = (raw - this.ref) | 0;
    this.win[kind].add(nowMs, lag);
    this.last[kind] = nowMs;
    const hold = this.holdFor(kind, lag, nowMs);
    this.lastHold[kind] = hold;
    return hold;
  }

  private bases(nowMs: number): { v: number; a: number } | null {
    // Both kinds must be flowing: a stream without sound, or a silent gap, is not held back for nothing
    if (nowMs - this.last.audio > 3000 || nowMs - this.last.video > 6000) return null;
    const v = this.win.video.get(nowMs), a = this.win.audio.get(nowMs);
    return v === null || a === null ? null : { v, a };
  }

  private holdFor(kind: Kind, lag: number, nowMs: number): number {
    const b = this.bases(nowMs);
    if (!b || Math.abs(b.a - b.v) > this.o.maxSkewMs) return 0;
    const target = Math.max(b.a, b.v) + this.o.marginMs;
    const trim = this.o.trimMs();
    const extra = kind === 'video' ? Math.max(0, trim) : Math.max(0, -trim);
    return Math.min(this.o.maxHoldMs, Math.max(0, target - lag) + extra);
  }

  // Sound path minus picture path in ms (positive: the sound is the slower one), or null when it is not known
  skewMs(nowMs: number): number | null {
    const b = this.bases(nowMs);
    return b && Math.abs(b.a - b.v) <= this.o.maxSkewMs ? Math.round(b.a - b.v) : null;
  }

  // The hold most recently given to each kind, for the overlay
  get holds(): Readonly<Record<Kind, number>> { return this.lastHold; }
}

// Frames waiting for their time. First in, first out: a frame never overtakes an earlier one.
export class HoldQueue<T> {
  private q: { due: number; item: T }[] = [];
  private lastDue = -Infinity;
  push(item: T, due: number): void {
    const d = Math.max(due, this.lastDue);
    this.lastDue = d;
    this.q.push({ due: d, item });
  }
  take(now: number): T[] {
    const out: T[] = [];
    while (this.q.length && this.q[0].due <= now) out.push(this.q.shift()!.item);
    return out;
  }
  next(): number | null { return this.q.length ? this.q[0].due : null; }
  clear(): T[] { const all = this.q.map(x => x.item); this.q = []; this.lastDue = -Infinity; return all; }
  get size(): number { return this.q.length; }
}

// The sharer's stamp for sound: the sound's own timestamps run on the audio device's clock, so the clock is mapped onto the
// page's clock with a sliding minimum of (read time - timestamp); the read delay is taken as zero.
export class CaptureClock {
  private m = new WindowMin(4000);
  observe(tsUs: number, nowMs: number): void { this.m.add(nowMs, nowMs - tsUs / 1000); }
  // ms on the page's clock for a media timestamp (microseconds); null until something was observed
  stamp(tsUs: number, nowMs: number): number | null {
    const off = this.m.get(nowMs);
    return off === null ? null : tsUs / 1000 + off;
  }
}
