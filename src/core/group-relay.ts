// Group calls, Step 4: who relays. Everything here is a pure function or a small class of plain values (no Node, no clock of its own,
// no network), so the election is unit tested and a simulation of 100 members can run it without a single socket. The networked
// parts (attaching, failover, forwarding between relays) are in electron/group-core.ts.
//
// The vocabulary:
//   caps      what a member reports about itself every 10 s (and when it joins)
//   rung      how far down the relay ladder the call had to step (serverless fallback; there is never a server at the bottom)
//   plan      the result of an election: the relays, the standby, the order of succession and how many people the room can take
//   assign    a plan that was signed and sent; clients obey the one with the highest epoch
import { cleanCallId, cleanCallKey, toHex, unhex } from './group-wire.ts';

// What one listener costs a relay: the loudest 3 speakers at 24 kbps, plus 30% for headers, tags and loss
export const SPEAKERS = 3;
export const OPUS_KBPS = 24;
export const LISTENER_KBPS = SPEAKERS * OPUS_KBPS * 1.3;     // 93.6
// A relay answers attachFull when it has this share of its capacity
export const FULL_AT = 0.7;
// The most relays one call has at once, the primary included
export const MAX_RELAYS = 3;
// The most listeners one relay is expected to carry when the election asks whether it is fit to be THE relay (the plan's "about 8 to
// 10 members through one relay"); more people than that are carried by cascade relays, not by a bigger single relay
export const SOLO_LISTENERS = 10;
// Used for a device whose upload has not been measured yet: enough for a small call and no more
export const ASSUMED_UP_KBPS = 1000;
// The succession list is this long
export const MAX_CANDS = 5;
// A relay must be reachable directly by this share of the members
export const REACH_MIN = 0.9;
// Below this battery level (percent) a device that is not charging does not relay
export const BATTERY_MIN = 20;
// A better candidate has to score this much higher than the relay, for this long, before the call moves
export const MIGRATE_RATIO = 1.3;
export const MIGRATE_HOLD_MS = 10_000;

// ─── Caps ─────────────────────────────────────────────────────────────────────

export interface Caps {
  up_kbps: number;                      // measured upload (0 = not measured yet)
  budget_kbps: number;                  // the most this device allows itself to spend on others (0 = none set)
  rtt_ms: Record<string, number>;       // round trip to candidate relays, by call key
  reach: string[];                      // call keys reached directly
  fail: string[];                       // call keys tried and not reached
  cpu: number;                          // headroom 0..1
  metered: boolean;
  battery: { pct: number; charging: boolean };   // pct -1 = unknown
  uptime_s: number;
  relay: boolean;                       // this device is listening for relay duty (relayForOthers)
}

export const emptyCaps = (): Caps => ({ up_kbps: 0, budget_kbps: 0, rtt_ms: {}, reach: [], fail: [], cpu: 0.5, metered: false, battery: { pct: -1, charging: false }, uptime_s: 0, relay: false });

const num = (v: unknown, lo: number, hi: number, d: number): number => typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
const keys = (v: unknown, max: number): string[] => Array.isArray(v) ? [...new Set(v.map(cleanCallKey).filter(Boolean))].slice(0, max) : [];

// Caps from the wire: every value is clamped, so a member can say anything and the election still gets numbers it can use
export function parseCaps(o: unknown): Caps | null {
  if (!o || typeof o !== 'object') return null;
  const c = o as Record<string, unknown>;
  const rtt: Record<string, number> = {};
  if (c.rtt_ms && typeof c.rtt_ms === 'object') {
    let n = 0;
    for (const [k, v] of Object.entries(c.rtt_ms as Record<string, unknown>)) {
      if (n >= 16) break;
      if (cleanCallKey(k) && typeof v === 'number' && Number.isFinite(v)) { rtt[k] = num(v, 0, 10_000, 0); n++; }
    }
  }
  const b = (c.battery && typeof c.battery === 'object' ? c.battery : {}) as Record<string, unknown>;
  return {
    up_kbps: num(c.up_kbps, 0, 10_000_000, 0), budget_kbps: num(c.budget_kbps, 0, 10_000_000, 0), rtt_ms: rtt,
    reach: keys(c.reach, 16), fail: keys(c.fail, 16), cpu: num(c.cpu, 0, 1, 0.5), metered: c.metered === true,
    battery: { pct: num(b.pct, -1, 100, -1), charging: b.charging === true },
    uptime_s: num(c.uptime_s, 0, 1e9, 0), relay: c.relay === true
  };
}

// ─── Capacity ─────────────────────────────────────────────────────────────────

// What a device may spend: what it measured, held to the budget the person set (a measurement that hit the probe's ceiling says
// "at least", so the budget is what counts then)
export const effectiveUp = (c: Caps): number => c.budget_kbps > 0 ? Math.min(c.up_kbps || 0, c.budget_kbps) : (c.up_kbps || 0);
// How many listeners a relay can carry in all
export const capacityOf = (upKbps: number): number => Math.max(0, Math.floor(upKbps / LISTENER_KBPS + 1e-9));
// How many it takes before it answers attachFull
export const slotsOf = (upKbps: number): number => Math.max(0, Math.floor(FULL_AT * upKbps / LISTENER_KBPS + 1e-9));

// ─── Hard filters, score, ladder ──────────────────────────────────────────────

export interface Member { key: string; caps: Caps | null }

export function batteryOk(c: Caps): boolean { return c.battery.pct < 0 || c.battery.pct >= BATTERY_MIN || c.battery.charging; }

// The share of members that reach this candidate directly. A member who has not tried it yet is not held against it.
export function reachShare(key: string, members: Member[]): number {
  if (!members.length) return 1;
  let ok = 0;
  for (const m of members) {
    if (m.key === key) { ok++; continue; }
    if (!m.caps || !m.caps.fail.includes(key)) ok++;
  }
  return ok / members.length;
}

const median = (v: number[]): number => { if (!v.length) return NaN; const s = [...v].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };

export interface ScoreInput { c: Caps; reach: number; rtt: number }

// 0.40 norm(up) + 0.25 reach + 0.15 (1 - norm(median rtt)) + 0.10 cpu + 0.10 norm(uptime). norm() divides by the best of the candidates.
export function scoreAll(cands: Member[], all: Member[]): Map<string, number> {
  const ups = cands.map(m => effectiveUp(m.caps!));
  const ups1 = Math.max(1, ...ups);
  const upt1 = Math.max(1, ...cands.map(m => m.caps!.uptime_s));
  const rtts = cands.map(m => median(all.map(a => a.caps?.rtt_ms[m.key]).filter((x): x is number => typeof x === 'number')));
  const rtt1 = Math.max(1, ...rtts.filter(Number.isFinite));
  const out = new Map<string, number>();
  cands.forEach((m, i) => {
    const r = Number.isFinite(rtts[i]) ? rtts[i] / rtt1 : 0.5;   // nobody measured it: neither good nor bad
    out.set(m.key, 0.40 * (ups[i] / ups1) + 0.25 * reachShare(m.key, all) + 0.15 * (1 - r) + 0.10 * m.caps!.cpu + 0.10 * (m.caps!.uptime_s / upt1));
  });
  return out;
}

export type Rung = 1 | 2 | 3 | 4;

export interface Plan {
  rung: Rung;
  relays: string[];                      // the primary first, then the cascade relays
  standby: string;                       // '' when there is none
  cands: string[];                       // the order of succession (relays and standby first), at most MAX_CANDS
  cap: number;                           // the most people the room can take now
  measured: boolean;                     // the numbers come from measurements, not from the assumed upload
  scores: Record<string, number>;
  note: '' | 'relaying' | 'full' | 'norelay';   // what the UI says: rung 3 "You are relaying this call. Up to N people can join."
}

export interface PlanInput {
  admin: string;
  members: Member[];                     // everyone in the roster, the admin included
  dead?: Iterable<string>;               // relays known not to answer (never chosen)
}

// Who may be the relay, rung by rung. The admin always counts as willing: relay duty for a call you created is implicit.
function fit(m: Member, rung: 1 | 2, admin: string, all: Member[], need: number, dead: Set<string>): boolean {
  const c = m.caps;
  if (!c || dead.has(m.key)) return false;
  // Rung 1: the admin always counts (relay duty for a call you created is implicit). Rung 2 is for members who allow relaying.
  if (!(rung === 1 ? (m.key === admin || c.relay) : c.relay)) return false;
  if (!batteryOk(c)) return false;
  if (rung === 1 && c.metered) return false;
  if (reachShare(m.key, all) < REACH_MIN) return false;
  return effectiveUp(c) >= need - 1e-6;
}

// The election. Stepping down only as far as needed:
//   rung 1  every hard filter
//   rung 2  members who allow relaying may serve even on a metered link, within their budget
//   rung 3  the admin serves, whatever their link, and the room is capped to what their upload supports
//   rung 4  not even that: nobody can carry the room (joins are refused; a running call ends with "Nobody left can relay this call.")
// Never a server.
export function planRelays(p: PlanInput): Plan {
  const dead = new Set(p.dead ?? []);
  const all = p.members;
  const D = all.length;
  const need = LISTENER_KBPS * Math.max(1, Math.min(D - 1, SOLO_LISTENERS));
  const admin = all.find(m => m.key === p.admin);
  for (const rung of [1, 2] as const) {
    const E = all.filter(m => fit(m, rung, p.admin, all, need, dead));
    if (!E.length) continue;
    const sc = scoreAll(E, all);
    E.sort((a, b) => sc.get(b.key)! - sc.get(a.key)! || (a.key < b.key ? -1 : 1));
    return cascade(rung, E, sc, all, D, p.admin);
  }
  // Rung 3: the admin, if the admin is not known to be gone
  const measured = !!admin?.caps && admin.caps.up_kbps > 0;
  const up = measured ? effectiveUp(admin!.caps!) || admin!.caps!.up_kbps : ASSUMED_UP_KBPS;
  const cap = Math.max(1, capacityOf(up));
  if (!admin || dead.has(p.admin) || D > cap) {
    return { rung: 4, relays: [], standby: '', cands: [], cap: Math.min(cap, D), measured, scores: {}, note: 'norelay' };
  }
  return { rung: 3, relays: [p.admin], standby: '', cands: [p.admin], cap, measured, scores: { [p.admin]: 1 }, note: 'relaying' };
}

// The primary is the best of the fit; more relays are added while the room is bigger than the relays can take (slots), up to
// MAX_RELAYS, and for members who can reach none of the relays so far
function cascade(rung: 1 | 2, E: Member[], sc: Map<string, number>, all: Member[], D: number, admin: string): Plan {
  const slots = (m: Member) => slotsOf(effectiveUp(m.caps!));
  const relays: Member[] = [E[0]];
  let room = slots(E[0]);
  const rest = () => E.filter(m => !relays.includes(m));
  while (relays.length < MAX_RELAYS && rest().length && room < D) {
    const next = rest()[0];
    relays.push(next);
    room += slots(next);
  }
  // Members who can not reach any relay of the set: a relay they do reach is added (when there is room for one more)
  for (;;) {
    const stranded = all.filter(m => m.caps && relays.every(r => r.key !== m.key && m.caps!.fail.includes(r.key)));
    if (!stranded.length || relays.length >= MAX_RELAYS) break;
    let best: Member | null = null, bestN = 0;
    for (const c of rest()) {
      const n = stranded.filter(m => !m.caps!.fail.includes(c.key)).length;
      if (n > bestN) { best = c; bestN = n; }
    }
    if (!best) break;
    relays.push(best);
    room += slots(best);
  }
  const standby = E.find(m => !relays.includes(m))?.key ?? '';
  const cands = [...relays.map(r => r.key), ...(standby ? [standby] : []), ...E.map(m => m.key).filter(k => !relays.some(r => r.key === k) && k !== standby)].slice(0, MAX_CANDS);
  const cap = Math.max(1, Math.min(room, 100));
  const measured = relays.every(r => r.caps!.up_kbps > 0);
  void admin;
  return { rung, relays: relays.map(r => r.key), standby, cands, cap, measured, scores: Object.fromEntries(sc), note: '' };
}

// ─── Moving the call: only when it is worth it ────────────────────────────────

// The primary changes only when a better candidate scores at least MIGRATE_RATIO higher than the relay for MIGRATE_HOLD_MS in a row.
// A relay that is no longer fit (gone, metered, low battery) is replaced at once. The caller passes a monotonic clock in ms.
export class MigrationGate {
  private since = 0;
  private who = '';
  private ratio: number;
  private holdMs: number;
  constructor(ratio = MIGRATE_RATIO, holdMs = MIGRATE_HOLD_MS) { this.ratio = ratio; this.holdMs = holdMs; }

  // cur: the relay now and its score (null when it is no longer fit). best: the best candidate and its score.
  decide(cur: string, curScore: number | null, best: string, bestScore: number, now: number): boolean {
    if (!best || best === cur) { this.reset(); return false; }
    if (curScore === null) { this.reset(); return true; }
    if (bestScore >= curScore * this.ratio) {
      if (this.who !== best) { this.who = best; this.since = now; }
      if (now - this.since >= this.holdMs) { this.reset(); return true; }
    } else this.reset();
    return false;
  }

  reset(): void { this.who = ''; this.since = 0; }
}

// ─── The assignment on the wire ───────────────────────────────────────────────

// callId, the epoch (counts up; the highest signed one wins), the primary, the standby, the cascade relays, the order of succession,
// the rung and the room cap, and who signed it (the admin, the relay or the standby, see acceptAssign)
export interface GroupAssign {
  callId: string; epoch: number; primary: string; standby: string; cascade: string[]; cands: string[]; rung: Rung; cap: number; signer: string; sig: string;
}

export function assignBytes(a: Omit<GroupAssign, 'sig'>): Uint8Array {
  return new TextEncoder().encode(`libertad/group/assign/v1\n${JSON.stringify([a.callId, a.epoch, a.primary, a.standby, a.cascade, a.cands, a.rung, a.cap, a.signer])}`);
}

const SIGHEX = /^[0-9a-f]{128}$/;

export function parseAssign(o: unknown): GroupAssign | null {
  if (!o || typeof o !== 'object') return null;
  const a = o as Record<string, unknown>;
  const callId = cleanCallId(a.callId);
  const primary = cleanCallKey(a.primary);
  const signer = cleanCallKey(a.signer);
  const standby = a.standby === '' ? '' : cleanCallKey(a.standby);
  const sig = typeof a.sig === 'string' && SIGHEX.test(a.sig) ? a.sig : '';
  const epoch = a.epoch;
  const rung = a.rung;
  const cap = a.cap;
  if (!callId || !primary || !signer || !sig || (a.standby !== '' && !standby)) return null;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > 0xffffffff) return null;
  if (rung !== 1 && rung !== 2 && rung !== 3 && rung !== 4) return null;
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 0 || cap > 100000) return null;
  if (!Array.isArray(a.cascade) || !Array.isArray(a.cands) || a.cascade.length > MAX_RELAYS - 1 || a.cands.length > MAX_CANDS) return null;
  const cascade = a.cascade.map(cleanCallKey);
  const cands = a.cands.map(cleanCallKey);
  if (cascade.some(k => !k) || cands.some(k => !k)) return null;
  return { callId, epoch, primary, standby, cascade, cands, rung, cap, signer, sig };
}

export const relaySet = (a: Pick<GroupAssign, 'primary' | 'cascade'>): string[] => [a.primary, ...a.cascade];

export interface AcceptContext {
  callId: string;
  admin: string;
  roster: Set<string>;                   // the call keys of the roster
  cur: GroupAssign | null;               // the one held now
  verify: (publicKeyHex: string, message: Uint8Array, sigHex: string) => boolean;
  // The assignment came over the member's own link to the admin: the first one a member ever holds may then be signed by whoever
  // the admin passes it from (a standby that took over), since the admin vouches for it
  trusted?: boolean;
}

// Whether to obey an assignment: it must be for this call, signed by a member, name only members, and have the highest epoch (equal
// epochs go to the lowest signer key). Who may sign: the admin, the relay and the standby of the one held, and, so that the call
// survives when both of those are gone, a key from its order of succession that names itself the primary.
export function acceptAssign(a: GroupAssign, x: AcceptContext): boolean {
  if (a.callId !== x.callId) return false;
  const named = [a.primary, a.standby, ...a.cascade, ...a.cands].filter(Boolean);
  if (named.some(k => !x.roster.has(k))) return false;
  if (!x.roster.has(a.signer)) return false;
  if (new Set([a.primary, ...a.cascade]).size !== 1 + a.cascade.length) return false;
  if (x.cur) {
    if (a.epoch < x.cur.epoch) return false;
    if (a.epoch === x.cur.epoch && !(a.signer < x.cur.signer)) return false;
    const ok = a.signer === x.admin || a.signer === x.cur.primary || a.signer === x.cur.standby || x.cur.cascade.includes(a.signer) ||
      (a.signer === a.primary && x.cur.cands.includes(a.signer));
    if (!ok) return false;
  } else if (a.signer !== x.admin && !x.trusted) return false;
  return x.verify(a.signer, assignBytes(a), a.sig);
}

// ─── Relay-to-relay forwarding (cascade) ──────────────────────────────────────

// The rule for a frame that has to cross relays: a relay passes on to the other relays only the loudest 3 of its OWN senders, and
// forwards to its own clients the loudest 3 of everyone it hears (own senders and the other relays'). A frame that came from a relay
// never goes to a relay again, so the depth is one relay-to-relay hop. These two decisions are all this class makes; the caller holds
// the sockets.
export interface Router {
  // A frame arrived from one of my own members; sender id, level byte, last flag. Where does it go?
  local(sender: number, level: number, last: boolean, now: number): { toClients: boolean; toRelays: boolean };
  // A frame arrived from another relay: it goes to my clients or nowhere
  remote(sender: number, level: number, last: boolean, now: number): { toClients: boolean };
}

export interface ActiveLike { hear(sender: number, levelByte: number, now: number): void; admit(sender: number, now: number): boolean; forget(sender: number): void }

export function makeRouter(global: ActiveLike, local: ActiveLike): Router {
  return {
    local(sender, level, last, now) {
      global.hear(sender, level, now);
      local.hear(sender, level, now);
      const toClients = global.admit(sender, now) || last;
      const toRelays = local.admit(sender, now) || last;
      return { toClients, toRelays };
    },
    remote(sender, level, last, now) {
      global.hear(sender, level, now);
      return { toClients: global.admit(sender, now) || last };
    }
  };
}

// ─── Small helpers for the key lists ──────────────────────────────────────────

// Two relays are linked by the one with the lower key dialing the other
export const dialsPeer = (me: string, other: string): boolean => me < other;

export { toHex, unhex };
