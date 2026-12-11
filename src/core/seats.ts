// Seat limits for a stream (spec R13): how many viewers the sharer connects to directly, how many the swarm may carry,
// and the hard ceiling. Pure functions, no DOM and no imports, so every number can be tested in Node
// (test/seats.test.ts). Every constant is a named value that a test can override.

// 'server': a Mumble session. 'call': the stand-in session of a friend call (one other person). 'group': a group call
// (sharing there is not built; the kind exists so the swarm never assumes Mumble).
export type SessionKind = 'server' | 'call' | 'group';

export interface SeatConfig {
  // the old tested limit on direct connections (processor and file descriptors); stays the hard cap
  maxDirect: number;
  // the share of the sharer's measured uplink the stream may use; the rest is for voice, chat and headroom
  eta: number;
  // parity overhead (one XOR piece per 8)
  parity: number;
  // how many seeds each piece is sent to (redundancy, 1.0 to 1.5)
  rho: number;
  // efficiency of forwarding among viewers; a first guess to be measured
  phi: number;
  // direct legacy seats allowed until the uplink has been measured
  startLegacy: number;
  // a peer cannot usefully forward more than this many copies, and a claim is only believed to this share
  claimTrust: number;
  // the roster must fit in one signaling chunk
  nSignal: number;
  // latency the swarm may add, ms, and the assumed p95 delay per hop, ms
  latencyBudgetMs: number;
  hopMs: number;
  // setting shareMaxViewers and its hard maximum
  nConfig: number;
  nHard: number;
  // joins the sharer processes per second
  joinsPerSecond: number;
  // a peer with fewer bytes delivered than this share of its claim over deliveryWindowMs is a leaf
  minDelivery: number;
  deliveryWindowMs: number;
  // new peers count as leaves for this long
  probationMs: number;
}

export const SEATS: SeatConfig = {
  maxDirect: 8,
  eta: 0.7,
  parity: 0.125,
  rho: 1.25,
  phi: 0.8,
  startLegacy: 3,
  claimTrust: 0.8,
  nSignal: 256,
  latencyBudgetMs: 300,
  hopMs: 60,
  nConfig: 64,
  nHard: 256,
  joinsPerSecond: 8,
  minDelivery: 0.5,
  deliveryWindowMs: 20_000,
  probationMs: 20_000
};

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

// Seeds: the viewers the sharer feeds directly, which feed the swarm
export function seedCount(n: number, c: SeatConfig = SEATS): number {
  return Math.min(c.maxDirect, clamp(Math.ceil(n / 16), 2, 6));
}

// Neighbors per peer
export function degree(n: number): number {
  return n <= 64 ? 4 : n <= 128 ? 5 : 6;
}

export interface Limits {
  kind: SessionKind;
  swarm: boolean;
  // connections the sharer holds itself (legacy seats plus seeds)
  directMax: number;
  seeds: number;
  legacy: number;
  // viewers in total (direct plus swarm)
  nMax: number;
}

export interface LimitInput {
  kind: SessionKind;
  // is the swarm on for this stream (setting on, and the kind allows it)
  swarmOn: boolean;
  // viewers now, including the one asking
  n: number;
  // the stream rate with all layers, bit/s
  rate: number;
  // the sharer's measured sustained uplink, bit/s; null until measured
  uplink: number | null;
  // measured p95 delay per hop, ms; null until measured
  hopMs?: number | null;
  // the setting shareMaxViewers
  configured?: number;
}

export function limits(i: LimitInput, c: SeatConfig = SEATS): Limits {
  // A friend call has one other person: one seat, no swarm, no roster
  if (i.kind === 'call') return { kind: 'call', swarm: false, directMax: 1, seeds: 0, legacy: 1, nMax: 1 };
  // Swarm off (the default): exactly the old behavior
  if (!i.swarmOn || i.kind !== 'server') return { kind: i.kind, swarm: false, directMax: c.maxDirect, seeds: 0, legacy: c.maxDirect, nMax: c.maxDirect };
  const seeds = seedCount(i.n, c);
  const room = c.maxDirect - seeds;
  let legacy: number;
  if (i.uplink == null || i.rate <= 0) legacy = Math.min(c.startLegacy, room);
  else legacy = Math.min(room, Math.floor(c.eta * i.uplink / i.rate - (1 + c.parity) * c.rho));
  legacy = Math.max(0, legacy);
  return { kind: i.kind, swarm: true, directMax: legacy + seeds, seeds, legacy, nMax: maxViewers(i.n, i.hopMs ?? null, i.configured ?? c.nConfig, c) };
}

// N_max = min(N_signal, N_latency, N_config)
export function latencyCeiling(d: number, hopMs: number, c: SeatConfig = SEATS): number {
  const hops = Math.floor(c.latencyBudgetMs / Math.max(1, hopMs));
  return hops < 1 ? 1 : Math.floor(Math.pow(Math.max(1, d - 1), hops));
}
export function maxViewers(n: number, hopMs: number | null, configured: number, c: SeatConfig = SEATS): number {
  const byLatency = latencyCeiling(degree(n), hopMs ?? c.hopMs, c);
  return Math.max(0, Math.min(c.nSignal, byLatency, clamp(configured, 1, c.nHard)));
}

// Effective uplink of one viewer. Probation and strikes count as 0 (a leaf).
export interface PeerInfo { claim: number; probation?: boolean; strikes?: number }
export function effectiveUplink(p: PeerInfo, rate: number, d: number, c: SeatConfig = SEATS): number {
  if (p.probation || (p.strikes ?? 0) > 0) return 0;
  return Math.max(0, Math.min(c.claimTrust * p.claim, d * rate));
}

// Layer rates, cumulative: [R0, R1, R]. Admission picks the highest set that fits.
export interface Admit {
  layers: number[];
  // the sharer's measured uplink, null until measured (then nobody is admitted to the swarm)
  uplink: number | null;
  legacy: number;
  // viewers already in the swarm; the candidate is added as a leaf
  peers: PeerInfo[];
}

export function swarmBudget(uplink: number | null, legacy: number, rate: number, c: SeatConfig = SEATS): number {
  if (uplink == null) return 0;
  return Math.max(0, c.eta * uplink - legacy * rate);
}

// margin >= 1: the layer fits. Below 1 it does not.
export function margin(layerRate: number, a: Admit, candidates: number, c: SeatConfig = SEATS): number {
  const need = layerRate * (1 + c.parity);
  const rate = a.layers[a.layers.length - 1];
  const us = swarmBudget(a.uplink, a.legacy, rate, c);
  if (us < need) return us / need;
  const n = a.peers.length + candidates;
  const d = degree(n);
  const supply = c.phi * (us + a.peers.reduce((s, p) => s + effectiveUplink(p, rate, d, c), 0));
  return supply / (n * need);
}

// The highest layer index that fits with the candidate counted as a leaf, or -1 (it waits)
export function admitLayer(a: Admit, c: SeatConfig = SEATS): number {
  for (let l = a.layers.length - 1; l >= 0; l--) if (margin(a.layers[l], a, 1, c) >= 1) return l;
  return -1;
}

// Hysteresis for the layer ceiling of the newest leaves: under 0.9 for 6 s steps down, over 1.15 for 10 s steps up
export class Hysteresis {
  private since = 0;
  private side: 'low' | 'high' | null = null;
  private lowFor: number;
  private highFor: number;
  private low: number;
  private high: number;
  constructor(lowFor = 6000, highFor = 10_000, low = 0.9, high = 1.15) {
    this.lowFor = lowFor; this.highFor = highFor; this.low = low; this.high = high;
  }
  update(m: number, now: number): 'down' | 'up' | null {
    const side = m < this.low ? 'low' : m > this.high ? 'high' : null;
    if (side !== this.side) { this.side = side; this.since = now; return null; }
    if (!side) return null;
    if (side === 'low' && now - this.since >= this.lowFor) { this.since = now; return 'down'; }
    if (side === 'high' && now - this.since >= this.highFor) { this.since = now; return 'up'; }
    return null;
  }
}

// Measured, not trusted: a peer that delivered under half of what it claimed over the window is a leaf
export function overClaims(claim: number, deliveredBits: number, windowMs: number, c: SeatConfig = SEATS): boolean {
  if (claim <= 0 || windowMs < c.deliveryWindowMs) return false;
  return deliveredBits / (windowMs / 1000) < c.minDelivery * claim;
}

// Waiting viewers are admitted in first-seen order, at most joinsPerSecond per second
export class WaitQueue {
  private order: number[] = [];
  private tokens: number;
  private at: number | null = null;
  private c: SeatConfig;
  constructor(c: SeatConfig = SEATS) { this.c = c; this.tokens = c.joinsPerSecond; }
  add(id: number): number {
    const i = this.order.indexOf(id);
    if (i >= 0) return i;
    this.order.push(id);
    return this.order.length - 1;
  }
  remove(id: number): void { this.order = this.order.filter(x => x !== id); }
  get size(): number { return this.order.length; }
  position(id: number): number { return this.order.indexOf(id); }
  // Who may be considered for admission now (the caller checks capacity for each, and calls take() on success)
  next(now: number): number | null {
    this.tokens = Math.min(this.c.joinsPerSecond, this.tokens + (this.at != null ? Math.max(0, now - this.at) / 1000 * this.c.joinsPerSecond : 0));
    this.at = now;
    return this.tokens >= 1 && this.order.length ? this.order[0] : null;
  }
  take(id: number): void {
    if (this.order[0] !== id) return;
    this.order.shift();
    this.tokens -= 1;
  }
}

// Reports from viewers: at most 20 per second reach the sharer
export const reportInterval = (n: number): number => Math.max(5, n / 20);
// Window over which link setup is spread, seconds
export const setupJitter = (n: number): number => clamp(n / 10, 2, 20);
