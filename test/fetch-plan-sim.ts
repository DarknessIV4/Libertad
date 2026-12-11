// A small event simulation of one download from several sources, used by test/fetch-plan.test.ts.
// "static" follows what files.svelte.ts does today: split what is missing evenly once, ask again only when nobody
// delivered for 45 s (and give up after three such stalls). "plan" is core/fetch-plan.ts.
// It models a sender that goes lowest wanted piece first at a fixed speed, and control messages that take `ctl` ms.
import { FetchPlan, SentLog, type SourceKind } from '../src/core/fetch-plan.ts';
import { split, toRanges } from '../src/core/file-transfer.ts';

export interface SimSource { id: string; rate: number; kind?: SourceKind; joinAt?: number; dieAt?: number; ctl?: number }
export interface SimResult { done: boolean; ms: number; got: number; wastedBytes: number; sent: number; hedged: number; wants: number; reason?: string }

export function simulate(mode: 'static' | 'plan', o: { count: number; piece: number; sources: SimSource[]; maxMs?: number; sentLog?: boolean }): SimResult {
  const { count, piece } = o;
  const maxMs = o.maxMs ?? 3_600_000;
  const events: { t: number; seq: number; fn: () => void }[] = [];
  let seq = 0, now = 0;
  const at = (t: number, fn: () => void) => { events.push({ t, seq: seq++, fn }); };

  const have = new Uint8Array(count);
  let got = 0, wasted = 0, sent = 0, wants = 0, lastAny = 0, stalls = 0, failed = '';
  const src = new Map<string, SimSource & { wanted: Set<number>; busy: boolean; dead: boolean }>();
  const log = new SentLog();
  const useLog = o.sentLog !== false && mode === 'plan';
  const plan = mode === 'plan' ? new FetchPlan({ count, pieceBytes: piece, pieceSize: () => piece }) : null;

  const sendWant = (id: string, pieces: number[] | null, ranges?: [number, number][]) => {
    const s = src.get(id)!;
    wants++;
    const list = pieces ?? (ranges ?? []).flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i));
    at(now + (s.ctl ?? 50), () => {
      // The sender leaves out what it already sent on this (reliable, direct) connection
      s.wanted = new Set(useLog && s.kind !== 'server' ? log.filter(s.id, 'f', list, now) : list);
      work(s);
    });
  };

  const work = (s: ReturnType<typeof src.get> & {}) => {
    if (s.busy || s.dead || !s.wanted.size) return;
    let k = Infinity;
    for (const p of s.wanted) if (p < k) k = p;
    s.busy = true;
    const dur = piece / s.rate * 1000;
    at(now + dur, () => {
      s.busy = false;
      if (s.dead || (s.dieAt != null && now >= s.dieAt)) { s.dead = true; return; }
      s.wanted.delete(k);
      if (useLog) log.record(s.id, 'f', k, now);
      sent++;
      at(now + (s.ctl ?? 50), () => arrive(s.id, k));
      work(s);
    });
  };

  const arrive = (id: string, k: number) => {
    if (have[k]) { wasted += piece; plan?.onPiece(id, k, now); flush(); return; }
    have[k] = 1; got++; lastAny = now;
    stalls = 0;
    plan?.onPiece(id, k, now);
    flush();
  };

  const flush = () => { if (plan) for (const w of plan.drain()) sendWant(w.source, null, w.ranges); };

  const join = (s: SimSource) => {
    const e = { ...s, wanted: new Set<number>(), busy: false, dead: false };
    src.set(s.id, e);
    if (s.dieAt != null) at(s.dieAt, () => { e.dead = true; });
    if (plan) { plan.addSource(s.id, s.kind ?? 'direct', now); flush(); }
  };

  const staticAssign = () => {
    const missing: number[] = [];
    for (let k = 0; k < count; k++) if (!have[k]) missing.push(k);
    // split() is typed for session numbers; it only uses the ids as map keys, so the simulation's string ids work as they are
    const parts = split(missing, [...src.keys()] as unknown as number[]) as unknown as Map<string, number[]>;
    for (const [id, pieces] of parts) sendWant(id, null, toRanges(pieces));
  };

  for (const s of o.sources) at(s.joinAt ?? 0, () => { join(s); if (!plan && (s.joinAt ?? 0) === 0 && src.size === o.sources.filter(x => (x.joinAt ?? 0) === 0).length) staticAssign(); });

  // Once a second: the plan's own checks, and the stall rule of the static version
  const tick = () => {
    if (plan) { plan.tick(now); flush(); }
    else if (now - lastAny > 45000) { lastAny = now; if (++stalls > 2) failed = 'The transfer stopped'; else staticAssign(); }
    if (got < count && !failed && now < maxMs) at(now + 1000, tick);
  };
  at(1000, tick);

  while (events.length && got < count && !failed) {
    events.sort((a, b) => a.t - b.t || a.seq - b.seq);
    const e = events.shift()!;
    if (e.t > maxMs) break;
    now = e.t;
    e.fn();
  }
  return { done: got === count, ms: now, got, wastedBytes: wasted, sent, hedged: plan?.hedged ?? 0, wants, reason: failed || undefined };
}
