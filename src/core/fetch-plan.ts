// Who fetches which piece of a file, and when that changes. No imports of browser objects and no clock of its own
// (every call is given `now`), so Node tests and a simulation can drive it.
//
// What it replaces: files.svelte.ts assign() deals the missing pieces out once, in equal slices (core/file-transfer.ts
// split()). A source that is slower than the rest then decides when the download ends, and a source that stops
// silently is noticed only after 45 s of nothing from anybody. Here the work is handed out in short leases that follow
// each source's measured speed, an idle source takes the tail of the slowest one (like Prism's "take half of the largest
// segment"), and the last pieces are asked from two sources at once.
//
// The wire protocol does not change: a lease is sent as FILE.want ({ i, r: ranges }), which already means "these
// pieces, replacing what I asked before", and a sender already sends the lowest wanted piece first.
import { toRanges } from './file-transfer.ts';

export type SourceKind = 'direct' | 'relay' | 'server';

// Lease sizing per road. A "server" source (pieces carried by the Mumble server, about one message a second) makes each
// change of lease expensive, so it gets few, large leases; a direct channel can be re-asked in a few milliseconds.
interface Tuning { targetMs: number; min: number; max: number; initial: number }
const TUNING: Record<SourceKind, Tuning> = {
  direct: { targetMs: 3000, min: 2, max: 256, initial: 4 },
  relay: { targetMs: 4000, min: 2, max: 128, initial: 2 },
  server: { targetMs: 20000, min: 8, max: 64, initial: 8 }
};

export interface PlanOptions {
  count: number;
  pieceSize: (k: number) => number;
  // The size a typical piece has, for turning a speed into a number of pieces
  pieceBytes: number;
  minStallMs?: number;       // 8000
  maxStallMs?: number;       // 45000
  maxStrikes?: number;       // stalls in a row before a source is given up on (3)
  minStealMs?: number;       // do not bother taking work that would be done within this (800)
  hedgeBudget?: number;      // pieces that may be asked twice in the end game (64)
}

export interface Want { source: string; ranges: [number, number][] }

interface Src {
  id: string;
  kind: SourceKind;
  pending: number[];     // ascending: what this source was asked for and has not sent
  rate: number;          // bytes per second, smoothed; 0 = not measured yet
  busySince: number;
  lastGot: number;
  got: number;
  bytes: number;
  strikes: number;
  retries: number;
  state: 'active' | 'probation' | 'banned' | 'gone';
  until: number;
  dirty: boolean;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const removeOne = (a: number[], v: number) => { const i = a.indexOf(v); if (i >= 0) a.splice(i, 1); };

export class FetchPlan {
  readonly count: number;
  private o: Required<Omit<PlanOptions, 'count' | 'pieceSize' | 'pieceBytes'>> & Pick<PlanOptions, 'pieceSize' | 'pieceBytes'>;
  private have: Uint8Array;
  private owner: (Src | undefined)[];
  private assigned = 0;
  private lowFree = 0;
  private hedges = new Map<number, Set<Src>>();
  private sources = new Map<string, Src>();
  private now = 0;
  private paused = false;
  haveCount = 0;
  // Bytes that arrived twice (end-game duplicates and pieces already taken over by someone else)
  wasted = 0;
  hedged = 0;

  constructor(opts: PlanOptions) {
    this.count = opts.count;
    this.o = {
      minStallMs: 8000, maxStallMs: 45000, maxStrikes: 3, minStealMs: 800, hedgeBudget: 64, ...opts
    };
    this.have = new Uint8Array(opts.count);
    this.owner = new Array(opts.count);
  }

  get complete(): boolean { return this.haveCount === this.count; }
  has(k: number): boolean { return this.have[k] === 1; }
  missing(): number[] { const out: number[] = []; for (let k = 0; k < this.count; k++) if (!this.have[k]) out.push(k); return out; }

  // A piece found on disk when a download is resumed (already checked by the caller)
  markHave(k: number): void {
    if (k < 0 || k >= this.count || this.have[k]) return;
    this.have[k] = 1;
    this.haveCount++;
  }

  // The caller found this piece bad (hash mismatch on resume or on arrival): it is missing again
  markMissing(k: number): void {
    if (k < 0 || k >= this.count || !this.have[k]) return;
    this.have[k] = 0;
    this.haveCount--;
    this.lowFree = Math.min(this.lowFree, k);
  }

  // ─── Sources ──────────────────────────────────────────────────────────────

  addSource(id: string, kind: SourceKind, now: number): void {
    this.now = now;
    const known = this.sources.get(id);
    if (known && known.state !== 'gone' && known.state !== 'banned') return;
    if (known?.state === 'banned') return;
    this.sources.set(id, {
      id, kind, pending: [], rate: 0, busySince: now, lastGot: now, got: 0, bytes: 0, strikes: 0, retries: 0,
      state: 'active', until: 0, dirty: false
    });
    this.rebalance();
  }

  removeSource(id: string, now: number): void {
    this.now = now;
    const s = this.sources.get(id);
    if (!s) return;
    this.reclaim(s);
    this.sources.delete(id);
    this.rebalance();
  }

  // A source sent something that failed its hash: nothing more is asked of it
  ban(id: string, now: number): void {
    this.now = now;
    const s = this.sources.get(id);
    if (!s) return;
    this.reclaim(s);
    s.state = 'banned';
    s.dirty = true;
    this.rebalance();
  }

  // The road to a source changed (its direct connection opened or closed): later leases are sized for the new road
  setKind(id: string, kind: SourceKind): void {
    const s = this.sources.get(id);
    if (s) s.kind = kind;
  }

  activeSources(): number {
    let n = 0;
    for (const s of this.sources.values()) if (s.state === 'active' || s.state === 'probation') n++;
    return n;
  }

  rateOf(id: string): number { return this.sources.get(id)?.rate ?? 0; }

  // ─── Events ───────────────────────────────────────────────────────────────

  // A piece arrived from `id`. Returns 'dup' when we had it already (the bytes are not needed).
  onPiece(id: string, k: number, now: number): 'new' | 'dup' | 'unknown' {
    this.now = now;
    const s = this.sources.get(id);
    if (!s || k < 0 || k >= this.count) return 'unknown';
    const size = this.o.pieceSize(k);
    removeOne(s.pending, k);
    if (this.have[k]) {
      this.wasted += size;
      return 'dup';
    }
    this.have[k] = 1;
    this.haveCount++;
    const o = this.owner[k];
    if (o) {
      this.owner[k] = undefined;
      this.assigned--;
      if (o !== s) { removeOne(o.pending, k); o.dirty = true; }
    }
    const h = this.hedges.get(k);
    if (h) {
      for (const x of h) if (x !== s) { removeOne(x.pending, k); x.dirty = true; }
      this.hedges.delete(k);
    }
    // Speed: the time since this source last delivered, or since it was last given work if it had been idle
    const dt = Math.max(1, now - Math.max(s.lastGot, s.busySince)) / 1000;
    const inst = size / dt;
    s.rate = s.rate ? 0.7 * s.rate + 0.3 * inst : inst;
    s.lastGot = now;
    s.got++;
    s.bytes += size;
    s.strikes = 0;
    s.retries = 0;
    if (s.state === 'probation') s.state = 'active';
    if (s.pending.length) s.busySince = Math.max(s.busySince, now);
    this.rebalance();
    return 'new';
  }

  // The source says it sent everything we asked for. If pieces are still missing from its lease they were lost on the way.
  onSourceDone(id: string, now: number): void {
    this.now = now;
    const s = this.sources.get(id);
    if (!s || !s.pending.length) return;
    if (++s.retries > 2) { this.stall(s); this.rebalance(); return; }
    s.dirty = true;
  }

  // Call about once a second: finds sources that went quiet and gives idle ones something to do
  tick(now: number): void {
    this.now = now;
    for (const s of this.sources.values()) {
      if (s.state === 'active' && s.pending.length) {
        const expect = this.o.pieceBytes / this.effectiveRate(s) * 1000;
        const limit = clamp(6 * expect, this.o.minStallMs, this.o.maxStallMs);
        if (now - Math.max(s.lastGot, s.busySince) > limit) this.stall(s);
      } else if (s.state === 'probation' && now >= s.until) {
        s.state = 'active';
        s.busySince = now;
        s.lastGot = now;
      }
    }
    this.rebalance();
  }

  // ─── Pause and resume ─────────────────────────────────────────────────────

  // Every source is told to stop sending; what has arrived is kept
  pause(now: number): void {
    this.now = now;
    this.paused = true;
    for (const s of this.sources.values()) {
      this.reclaim(s);
      s.dirty = true;
    }
  }

  resume(now: number): void {
    this.now = now;
    this.paused = false;
    for (const s of this.sources.values()) {
      if (s.state === 'probation') { s.state = 'active'; s.strikes = 0; }
      s.busySince = now;
      s.lastGot = now;
    }
    this.rebalance();
  }

  // The messages to send now: one per source whose lease changed. An empty range list means "stop".
  drain(): Want[] {
    const out: Want[] = [];
    for (const s of this.sources.values()) {
      if (!s.dirty) continue;
      s.dirty = false;
      out.push({ source: s.id, ranges: toRanges(s.pending) });
    }
    return out;
  }

  stats(): { have: number; count: number; sources: { id: string; kind: SourceKind; rate: number; pending: number; state: string }[]; wasted: number; hedged: number } {
    return {
      have: this.haveCount, count: this.count, wasted: this.wasted, hedged: this.hedged,
      sources: [...this.sources.values()].map(s => ({ id: s.id, kind: s.kind, rate: s.rate, pending: s.pending.length, state: s.state }))
    };
  }

  // ─── Inside ───────────────────────────────────────────────────────────────

  private reclaim(s: Src): void {
    for (const p of s.pending) {
      if (this.owner[p] === s) { this.owner[p] = undefined; this.assigned--; this.lowFree = Math.min(this.lowFree, p); }
      const h = this.hedges.get(p);
      if (h) { h.delete(s); if (!h.size) this.hedges.delete(p); }
    }
    s.pending = [];
  }

  private stall(s: Src): void {
    this.reclaim(s);
    s.strikes++;
    s.dirty = true;
    if (s.strikes >= this.o.maxStrikes) { s.state = 'gone'; return; }
    s.state = 'probation';
    s.until = this.now + Math.min(60000, 5000 * 2 ** (s.strikes - 1));
  }

  private effectiveRate(s: Src): number {
    if (s.rate) return s.rate;
    const known = [...this.sources.values()].map(x => x.rate).filter(r => r > 0).sort((a, b) => a - b);
    return known.length ? known[Math.floor(known.length / 2)] : 1_000_000;
  }

  private target(s: Src): number {
    const t = TUNING[s.kind];
    if (s.state === 'probation') return 1;
    if (!s.rate) return t.initial;
    return clamp(Math.ceil(s.rate * t.targetMs / 1000 / this.o.pieceBytes), t.min, t.max);
  }

  private takeFree(n: number): number[] {
    while (this.lowFree < this.count && (this.have[this.lowFree] || this.owner[this.lowFree])) this.lowFree++;
    const out: number[] = [];
    for (let k = this.lowFree; k < this.count && out.length < n; k++) if (!this.have[k] && !this.owner[k]) out.push(k);
    return out;
  }

  private give(s: Src, pieces: number[]): void {
    if (!pieces.length) return;
    if (!s.pending.length) { s.busySince = this.now; s.lastGot = Math.max(s.lastGot, this.now); }
    for (const p of pieces) { this.owner[p] = s; this.assigned++; }
    s.pending.push(...pieces);
    s.pending.sort((a, b) => a - b);
    s.dirty = true;
  }

  private rebalance(): void {
    if (this.paused || this.complete) return;
    // Fast sources first, so the best road gets first pick of what is left
    const list = [...this.sources.values()].filter(s => s.state === 'active' || s.state === 'probation').sort((a, b) => b.rate - a.rate);
    for (const s of list) {
      const target = this.target(s);
      if (s.pending.length < Math.ceil(target / 2)) this.give(s, this.takeFree(target - s.pending.length));
    }
    if (this.count - this.haveCount - this.assigned > 0) return;
    // Nothing unassigned is left: idle sources take over from the ones that will take longest
    for (const s of list) if (s.state === 'active' && !s.pending.length) { if (!this.steal(s)) this.hedge(s); }
  }

  private etaMs(v: Src, pieces = v.pending.length): number {
    return pieces * this.o.pieceBytes / this.effectiveRate(v) * 1000;
  }

  private slowest(except: Src, minPieces: number): Src | undefined {
    let victim: Src | undefined, worst = 0;
    for (const v of this.sources.values()) {
      if (v === except || v.state !== 'active' || v.pending.length < minPieces) continue;
      const eta = this.etaMs(v);
      if (eta > worst) { worst = eta; victim = v; }
    }
    return victim;
  }

  // The thief takes the last pieces of the source that will finish last, in proportion to their speeds, so that both
  // are done at about the same time. The sender goes lowest piece first, so the tail is what the victim would do last.
  private steal(thief: Src): boolean {
    const victim = this.slowest(thief, 2);
    if (!victim) return false;
    const eta = this.etaMs(victim);
    if (eta < this.o.minStealMs) return false;
    const rt = this.effectiveRate(thief), rv = this.effectiveRate(victim);
    let k = Math.floor(victim.pending.length * rt / (rt + rv));
    // At least one, as long as the thief would be quicker than the victim at that piece
    if (k < 1 && this.etaMs(victim, 1) > 2 * this.etaMs(thief, 1)) k = 1;
    if (k < 1) return false;
    const taken = victim.pending.splice(victim.pending.length - k, k);
    for (const p of taken) this.owner[p] = thief;
    thief.busySince = this.now;
    thief.lastGot = Math.max(thief.lastGot, this.now);
    thief.pending.push(...taken);
    thief.pending.sort((a, b) => a - b);
    thief.dirty = victim.dirty = true;
    return true;
  }

  // The end game: the last pieces sit with a slow source and nothing is left to take, so a quick source asks for the
  // same piece too. Whoever delivers first wins and the other is told to drop it. Limited, because the second copy is waste.
  private hedge(thief: Src): void {
    if (this.hedged >= this.o.hedgeBudget) return;
    const victim = this.slowest(thief, 1);
    if (!victim) return;
    const p = victim.pending[victim.pending.length - 1];
    if (this.hedges.get(p)?.has(thief)) return;
    if (this.etaMs(victim) < 2 * this.etaMs(thief, 1) + this.o.minStealMs) return;
    let set = this.hedges.get(p);
    if (!set) this.hedges.set(p, set = new Set());
    set.add(thief);
    thief.busySince = this.now;
    thief.lastGot = Math.max(thief.lastGot, this.now);
    thief.pending.push(p);
    thief.dirty = true;
    this.hedged++;
  }
}

// ─── Sender side: do not send again what has just been sent ──────────────────
//
// FILE.want replaces the whole set, so a request written before the receiver has seen a piece arrive still lists it.
// With leases that change every few seconds, that costs about (speed x round trip) of repeated bytes per request. On a
// reliable ordered channel a piece that was sent is as good as received, so the sender leaves it out of the new request.
// The key is the connection, not the person: when a connection dies, pieces that were in it are lost, and a new
// connection starts with an empty log, so a re-ask is answered in full. Pieces that travel through the Mumble server are
// not reliable that way and do not use this.
export class SentLog {
  private at = new Map<string, number>();
  private ttlMs: number;
  private max: number;
  constructor(ttlMs = 10000, max = 8192) {
    this.ttlMs = ttlMs;
    this.max = max;
  }

  record(conn: string, file: string, piece: number, now: number): void {
    if (this.at.size >= this.max) this.prune(now);
    this.at.set(`${conn}:${file}:${piece}`, now);
  }

  filter(conn: string, file: string, pieces: number[], now: number): number[] {
    return pieces.filter(p => { const t = this.at.get(`${conn}:${file}:${p}`); return t === undefined || now - t > this.ttlMs; });
  }

  // The receiver stopped asking (or started over): whatever it is sent next, it has to get in full
  reset(conn: string, file: string): void {
    const head = `${conn}:${file}:`;
    for (const k of this.at.keys()) if (k.startsWith(head)) this.at.delete(k);
  }

  // A piece that was recorded did not go out after all
  unrecord(conn: string, file: string, piece: number): void {
    this.at.delete(`${conn}:${file}:${piece}`);
  }

  // The connection closed
  forget(conn: string): void {
    const head = `${conn}:`;
    for (const k of this.at.keys()) if (k.startsWith(head)) this.at.delete(k);
  }

  private prune(now: number): void {
    for (const [k, t] of this.at) if (now - t > this.ttlMs) this.at.delete(k);
    // Still full: the oldest half goes
    if (this.at.size >= this.max) { let n = 0; for (const k of this.at.keys()) { this.at.delete(k); if (++n >= this.max / 2) break; } }
  }
}

// ─── How many lanes (parallel connections) to a source ────────────────────────
//
// More lanes only help while something per connection is the limit (a congestion window on a long path, a shaper that
// limits each flow). When the limit is the sender's upload or our own download, more lanes add overhead and nothing
// else. So the count grows in steps while the total speed keeps rising by at least `gain`, goes back to the last count
// that paid off when it does not, and tries one step higher again now and then because the network changes.
export interface GovernorOptions { steps?: number[]; gain?: number; windowMs?: number; reprobeMs?: number }

export class LaneGovernor {
  private steps: number[];
  private gain: number;
  private windowMs: number;
  private reprobeMs: number;
  private i = 0;
  private best = { rate: 0, i: 0 };
  private win: { at: number; bytes: number } | null = null;
  private settledAt = 0;
  // After a long calm the network may have changed: first measure today's speed at the current count, then try one step up
  private baseline = false;
  private maxLanes = Infinity;

  constructor(o: GovernorOptions = {}) {
    this.steps = o.steps ?? [1, 2, 4, 8, 16, 32];
    this.gain = o.gain ?? 0.12;
    this.windowMs = o.windowMs ?? 5000;
    this.reprobeMs = o.reprobeMs ?? 60000;
  }

  get lanes(): number { return Math.min(this.steps[this.i], this.maxLanes); }
  get settled(): boolean { return this.settledAt > 0; }

  // What the transports can offer right now (connections that came up, the other side's limit)
  cap(n: number): void { this.maxLanes = Math.max(1, n); }

  private canStep(): boolean { return this.i + 1 < this.steps.length && this.steps[this.i + 1] <= this.maxLanes; }

  // Called regularly with the total bytes received so far on all lanes. Returns how many lanes there should be.
  update(totalBytes: number, now: number): number {
    if (!this.win) { this.win = { at: now, bytes: totalBytes }; return this.lanes; }
    if (this.settledAt) {
      if (now - this.settledAt < this.reprobeMs) return this.lanes;
      if (!this.canStep()) { this.settledAt = now; return this.lanes; }
      this.settledAt = 0;
      this.baseline = true;
      this.win = { at: now, bytes: totalBytes };
      return this.lanes;
    }
    if (now - this.win.at < this.windowMs) return this.lanes;
    const rate = (totalBytes - this.win.bytes) / ((now - this.win.at) / 1000);
    this.win = { at: now, bytes: totalBytes };
    if (this.baseline) {
      this.baseline = false;
      this.best = { rate, i: this.i };
      this.i++;
      return this.lanes;
    }
    if (this.best.rate === 0 || rate >= this.best.rate * (1 + this.gain)) {
      this.best = { rate, i: this.i };
      if (this.canStep()) this.i++;
      else this.settledAt = now;
    } else {
      // The last step did not pay: back to the count before it
      this.i = this.best.i;
      this.settledAt = now;
    }
    return this.lanes;
  }
}
