// Paces the signals of link setup so a flash crowd stays inside the transport's rate limit (spec R4), and chooses
// neighbors (spec R3, R12). Pure logic: the clock is passed in, so tests run on a fake one.
import type { TransportProfile } from './swarm-transport.ts';

// The bucket a transport profile describes: `burst` packets at once, then `perSecond` more each second.
// perSecond 0 means no known limit (the burst is the only cap, refilled fully each second).
export class Bucket {
  private tokens: number;
  private at: number;
  private p: TransportProfile;
  constructor(profile: TransportProfile, now = 0) {
    this.p = profile; this.tokens = profile.burst; this.at = now;
  }
  private fill(now: number): void {
    const rate = this.p.perSecond > 0 ? this.p.perSecond : this.p.burst;
    this.tokens = Math.min(this.p.burst, this.tokens + Math.max(0, now - this.at) / 1000 * rate);
    this.at = now;
  }
  // Takes n packets if they are available now
  take(n: number, now: number): boolean {
    this.fill(now);
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
  level(now: number): number { this.fill(now); return this.tokens; }
}

export interface Job { id: string; packets: number; urgent?: boolean; readyAt: number }

// Link setups wait in a queue. At most `inFlight` setups run at once, and a setup starts only when its packets fit
// the bucket. A reserve of the bucket is left for chat and the sharer's own offers: setup never uses the last of it.
export class SetupScheduler {
  private queue: Job[] = [];
  private running = new Set<string>();
  private bucket: Bucket;
  private inFlight: number;
  private reserve: number;
  constructor(profile: TransportProfile, inFlight = 2, reserve = 3, now = 0) {
    this.bucket = new Bucket(profile, now); this.inFlight = inFlight; this.reserve = reserve;
  }
  add(job: Job): void { if (!this.queue.some(j => j.id === job.id) && !this.running.has(job.id)) this.queue.push(job); }
  // Jobs that may start now
  poll(now: number): Job[] {
    const out: Job[] = [];
    this.queue.sort((a, b) => Number(!!b.urgent) - Number(!!a.urgent) || a.readyAt - b.readyAt);
    for (const job of [...this.queue]) {
      if (this.running.size >= this.inFlight) break;
      if (job.readyAt > now) continue;
      // keep the reserve free unless the job is urgent
      if (!job.urgent && this.bucket.level(now) - job.packets < this.reserve) continue;
      if (!this.bucket.take(job.packets, now)) continue;
      this.queue = this.queue.filter(j => j !== job);
      this.running.add(job.id);
      out.push(job);
    }
    return out;
  }
  done(id: string): void { this.running.delete(id); }
  get waiting(): number { return this.queue.length; }
}

// Pairs that could not connect are not tried again for a while
export class Unreachable {
  private until = new Map<string, number>();
  private static key(a: number, b: number) { return a < b ? `${a}:${b}` : `${b}:${a}`; }
  mark(a: number, b: number, now: number, forMs = 60_000): void { this.until.set(Unreachable.key(a, b), now + forMs); }
  blocked(a: number, b: number, now: number): boolean { return (this.until.get(Unreachable.key(a, b)) ?? 0) > now; }
}

export interface Candidate { id: number; spareInbound: number }

// Neighbors: random choice among the roster, preferring peers with spare inbound capacity, skipping those that failed
// recently, those already linked and those struck. `rand` is injectable for tests.
export function chooseNeighbors(me: number, roster: Candidate[], have: Set<number>, want: number, unreachable: Unreachable, struck: Set<number>, now: number, rand: () => number = Math.random): number[] {
  const pool = roster.filter(c => c.id !== me && !have.has(c.id) && !struck.has(c.id) && c.spareInbound > 0 && !unreachable.blocked(me, c.id, now));
  const out: number[] = [];
  while (out.length < want && pool.length) {
    // weight by spare capacity so a full peer is chosen less
    const total = pool.reduce((s, c) => s + c.spareInbound, 0);
    let r = rand() * total;
    let i = 0;
    for (; i < pool.length - 1; i++) { r -= pool[i].spareInbound; if (r < 0) break; }
    out.push(pool[i].id);
    pool.splice(i, 1);
  }
  return out;
}
