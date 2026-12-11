// Group calls, Step 4, the part with no network: the election, the relay ladder, hysteresis, assignments, cascade forwarding, and a
// simulation of 100 members across 3 relays. test/group-relay-net.test.ts runs the same on a local DHT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { signBytes, verifyBytes } from '../electron/group-core.ts';
import { ActiveSet } from '../src/core/group-wire.ts';
import {
  planRelays, scoreAll, MigrationGate, emptyCaps, parseCaps, parseAssign, assignBytes, acceptAssign, makeRouter, capacityOf, slotsOf, effectiveUp,
  LISTENER_KBPS, MAX_RELAYS, type Caps, type Member, type GroupAssign
} from '../src/core/group-relay.ts';

let DHT: any = null;
try { DHT = (await import('hyperdht')).default; } catch { /* not installed */ }

const key = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const caps = (o: Partial<Caps> = {}): Caps => ({ ...emptyCaps(), up_kbps: 4000, relay: true, uptime_s: 100, ...o });
const mem = (n: number, o: Partial<Caps> | null = {}): Member => ({ key: key(n), caps: o === null ? null : caps(o) });

test('the capacity of a relay is its upload over three speakers at 24 kbps with 30% on top, and it is full at 70%', () => {
  assert.ok(Math.abs(LISTENER_KBPS - 93.6) < 1e-9);
  assert.equal(capacityOf(936), 10);
  assert.equal(slotsOf(936), 7);
  assert.equal(effectiveUp(caps({ up_kbps: 9000, budget_kbps: 2000 })), 2000, 'held to the budget the person set');
  assert.equal(effectiveUp(caps({ up_kbps: 900, budget_kbps: 2000 })), 900);
  assert.equal(effectiveUp(caps({ up_kbps: 900, budget_kbps: 0 })), 900, 'no budget set: what was measured');
});

test('caps from the wire are clamped and anything odd is dropped', () => {
  const c = parseCaps({ up_kbps: 1e99, cpu: 7, rtt_ms: { [key(1)]: 20, nope: 5 }, reach: [key(2), 'x', key(2)], battery: { pct: 400, charging: true }, metered: 'yes', relay: true })!;
  assert.equal(c.up_kbps, 10_000_000);
  assert.equal(c.cpu, 1);
  assert.deepEqual(c.rtt_ms, { [key(1)]: 20 });
  assert.deepEqual(c.reach, [key(2)]);
  assert.equal(c.battery.pct, 100);
  assert.equal(c.metered, false, 'only a real true counts');
  assert.equal(parseCaps('x'), null);
  assert.equal(parseCaps(null), null);
});

test('a phone on mobile data is never elected, even when it is the best by score; a laptop on wifi is', () => {
  const members = [mem(1, { metered: true, up_kbps: 9000, uptime_s: 900, cpu: 1 }), mem(2, { up_kbps: 1500 }), mem(3, { relay: false })];
  const p = planRelays({ admin: key(1), members });
  assert.equal(p.rung, 1);
  assert.equal(p.relays[0], key(2));
  // the metered admin would have the top score if it were allowed to compete
  const sc = scoreAll(members.filter(m => m.caps!.relay), members);
  assert.ok(sc.get(key(1))! > sc.get(key(2))!);
  assert.ok(!p.relays.includes(key(1)) && p.standby !== key(1));
  // low battery that is not charging is out too; charging is in
  const low = planRelays({ admin: key(1), members: [mem(1, { battery: { pct: 10, charging: false } }), mem(2, { battery: { pct: 10, charging: false }, relay: true })] });
  assert.equal(low.rung, 3);
  const chg = planRelays({ admin: key(1), members: [mem(1, { battery: { pct: 10, charging: true } }), mem(2, { relay: false })] });
  assert.equal(chg.rung, 1);
});

test('hard filters: not enough upload, or unreachable by more than 10% of the members, is not fit', () => {
  const weak = planRelays({ admin: key(1), members: [mem(1, { up_kbps: 100, metered: true }), mem(2, { up_kbps: 100 }), mem(3, { up_kbps: 100 })] });
  assert.equal(weak.rung, 4, 'nobody has the upload for even a small room: not even the admin can carry three');
  // 3 of 10 members could not reach member 2: it is not fit; member 3 is
  const ms: Member[] = [mem(1, { metered: true }), mem(2), mem(3)];
  for (let i = 4; i <= 10; i++) ms.push(mem(i, i <= 6 ? { fail: [key(2)] } : {}));
  const p = planRelays({ admin: key(1), members: ms });
  assert.equal(p.relays[0], key(3));
  assert.ok(!p.relays.includes(key(2)));
  // a member nobody has tried yet is not held against it
  assert.equal(planRelays({ admin: key(1), members: [mem(1, { metered: true }), mem(2)] }).relays[0], key(2));
});

test('the relay ladder steps down only as far as needed, and never reaches for a server', () => {
  // rung 1: a normal relay exists
  assert.equal(planRelays({ admin: key(1), members: [mem(1), mem(2)] }).rung, 1);
  // rung 2: every member is metered, but one allows relaying: it serves within its budget
  const all = [mem(1, { metered: true, relay: false }), mem(2, { metered: true, relay: true, budget_kbps: 1500 }), mem(3, { metered: true, relay: false })];
  const r2 = planRelays({ admin: key(1), members: all });
  assert.equal(r2.rung, 2);
  assert.equal(r2.relays[0], key(2));
  assert.equal(capacityOf(effectiveUp(all[1].caps!)), 16);
  // rung 3: all metered and nobody allows it: the admin serves, with the room capped to what its upload supports
  const r3 = planRelays({ admin: key(1), members: [mem(1, { metered: true, relay: false, up_kbps: 1000 }), mem(2, { metered: true, relay: false }), mem(3, { metered: true, relay: false })] });
  assert.equal(r3.rung, 3);
  assert.deepEqual(r3.relays, [key(1)]);
  assert.equal(r3.cap, 10);
  assert.equal(r3.note, 'relaying');
  assert.equal(r3.measured, true);
  // admin alone on a phone, not measured yet: rung 3 with the assumed upload, and it says so
  const alone = planRelays({ admin: key(1), members: [mem(1, { metered: true, relay: false, up_kbps: 0 })] });
  assert.equal(alone.rung, 3);
  assert.equal(alone.cap, 10);
  assert.equal(alone.measured, false);
  // rung 4: the room is bigger than the admin can carry and nobody else can
  const many: Member[] = [mem(1, { metered: true, relay: false, up_kbps: 400 })];
  for (let i = 2; i <= 8; i++) many.push(mem(i, { metered: true, relay: false }));
  const r4 = planRelays({ admin: key(1), members: many });
  assert.equal(r4.rung, 4);
  assert.equal(r4.note, 'norelay');
  assert.deepEqual(r4.relays, []);
  // and a relay known to be dead is not chosen
  assert.equal(planRelays({ admin: key(1), members: [mem(1, { metered: true, relay: false }), mem(2)], dead: [key(2)] }).rung, 3);
});

test('a room bigger than one relay takes cascade relays, up to three; members that reach no relay get one they do reach', () => {
  // each relay takes 7 at 70% of 936 kbps: 20 members need 3 relays
  const ms: Member[] = [];
  for (let i = 1; i <= 20; i++) ms.push(mem(i, { up_kbps: i <= 4 ? 1000 : 100, relay: i <= 4, metered: i > 4 }));
  const p = planRelays({ admin: key(1), members: ms });
  assert.equal(p.relays.length, 3);
  assert.equal(new Set(p.relays).size, 3);
  assert.ok(p.relays.length <= MAX_RELAYS);
  assert.ok(p.cap >= 20);
  assert.ok(p.standby && !p.relays.includes(p.standby), 'the standby is a fourth');
  // stranded: 3 members fail the primary (and only they), so a relay they reach joins as cascade
  const ms2: Member[] = [mem(1, { metered: true }), mem(2, { up_kbps: 4000 }), mem(3, { up_kbps: 3000 }), mem(4, { fail: [key(2)], relay: false }), mem(5, { fail: [key(2)], relay: false })];
  for (let i = 6; i <= 20; i++) ms2.push(mem(i, { relay: false, metered: true }));
  const p2 = planRelays({ admin: key(1), members: ms2 });
  assert.equal(p2.relays[0], key(2));
  assert.ok(p2.relays.includes(key(3)), 'a relay the stranded members reach was added');
});

test('the call moves only when a better relay stays 30% better for 10 s; a relay that is no longer fit is replaced at once', () => {
  const g = new MigrationGate();
  let t = 0;
  // flapping around the threshold: never moves
  for (let i = 0; i < 100; i++) { t += 500; assert.equal(g.decide('A', 1, 'B', i % 2 ? 1.5 : 1.2, t), false); }
  // better by 29% for a long time: never moves
  for (let i = 0; i < 100; i++) { t += 500; assert.equal(g.decide('A', 1, 'B', 1.29, t), false); }
  // better by 30%: moves after 10 s in a row, not before
  g.reset();
  let moved = -1;
  const start = t;
  for (let i = 0; i < 40 && moved < 0; i++) { t += 500; if (g.decide('A', 1, 'B', 1.3, t)) moved = t - start; }
  assert.ok(moved >= 10_000 && moved <= 10_500, `moved after ${moved} ms`);
  // a different challenger starts the clock again
  g.reset(); t += 1000;
  assert.equal(g.decide('A', 1, 'B', 2, t), false);
  assert.equal(g.decide('A', 1, 'C', 2, t + 9000), false);
  assert.equal(g.decide('A', 1, 'C', 2, t + 18000), false);
  assert.equal(g.decide('A', 1, 'C', 2, t + 19500), true);
  // the relay is gone or no longer fit: at once
  assert.equal(new MigrationGate().decide('A', null, 'B', 1, 0), true);
  // nothing better: no move
  assert.equal(new MigrationGate().decide('A', 1, 'A', 1, 0), false);
});

test('an assignment is signed, and only the right keys can change it', { skip: DHT ? false : 'hyperdht is not installed' }, () => {
  const kp = (n: number) => DHT.keyPair(new Uint8Array(32).fill(n));
  const pairs = [1, 2, 3, 4, 5].map(kp);
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  const [admin, relay, standby, other, outsider] = pairs.map(p => hex(p.publicKey));
  const roster = new Set([admin, relay, standby, other]);
  const callId = 'ab'.repeat(16);
  const make = (signer: number, over: Partial<GroupAssign> = {}): GroupAssign => {
    const u = { callId, epoch: 2, primary: relay, standby, cascade: [] as string[], cands: [relay, standby, admin], rung: 1 as const, cap: 20, signer: hex(pairs[signer].publicKey), ...over };
    return { ...u, sig: signBytes(pairs[signer].secretKey, assignBytes(u)) };
  };
  const ctx = (cur: GroupAssign | null, trusted = false) => ({ callId, admin, roster, cur, verify: verifyBytes, trusted });
  const first = make(0, { epoch: 1 });
  assert.equal(acceptAssign(first, ctx(null)), true, 'the first one, from the admin');
  assert.deepEqual(parseAssign(JSON.parse(JSON.stringify(first))), first);
  assert.equal(acceptAssign(make(1, { epoch: 1 }), ctx(null)), false, 'the first one from anyone else, over a link that is not the admin');
  assert.equal(acceptAssign(make(1, { epoch: 1 }), ctx(null, true)), true, '... unless the admin handed it over');
  const cur = make(0, { epoch: 3 });
  assert.equal(acceptAssign(make(0, { epoch: 4 }), ctx(cur)), true);
  assert.equal(acceptAssign(make(0, { epoch: 2 }), ctx(cur)), false, 'an older epoch is ignored');
  assert.equal(acceptAssign(make(0, { epoch: 3 }), ctx(cur)), false, 'same epoch, same signer: nothing new');
  // the relay and the standby of the one held may sign; a plain member may not
  assert.equal(acceptAssign(make(2, { epoch: 4, primary: standby, standby: '', cands: [standby, admin] }), ctx(cur)), true, 'the standby takes over');
  assert.equal(acceptAssign(make(3, { epoch: 4, primary: other, standby: '', cands: [other] }), ctx(cur)), false, 'a member that is nothing special');
  // both relays gone: a key from the order of succession may name itself
  const stale = make(0, { epoch: 3, primary: relay, standby: standby, cands: [relay, standby, other] });
  assert.equal(acceptAssign(make(3, { epoch: 4, primary: other, standby: '', cands: [other, admin] }), ctx(stale)), true);
  assert.equal(acceptAssign(make(3, { epoch: 4, primary: relay, standby: '', cands: [relay] }), ctx(stale)), false, 'but it may not name someone else');
  // equal epochs: the lowest signer key wins
  const a = make(2, { epoch: 4, primary: standby, standby: '', cands: [standby, relay, admin] });
  const b = make(1, { epoch: 4, primary: relay, standby: '', cands: [relay, standby, admin] });
  const [lo, hi] = hex(pairs[1].publicKey) < hex(pairs[2].publicKey) ? [b, a] : [a, b];
  assert.equal(acceptAssign(lo, ctx(hi)), true);
  assert.equal(acceptAssign(hi, ctx(lo)), false);
  // tampering, outsiders, unknown names, another call
  assert.equal(acceptAssign({ ...make(0, { epoch: 9 }), primary: other }, ctx(cur)), false, 'a changed field breaks the signature');
  assert.equal(acceptAssign(make(4, { epoch: 9 }), ctx(cur)), false, 'signed by someone outside the roster');
  assert.equal(acceptAssign(make(0, { epoch: 9, primary: hex(pairs[4].publicKey), cands: [hex(pairs[4].publicKey)] }), ctx(cur)), false, 'names someone outside the roster');
  assert.equal(acceptAssign({ ...make(0, { epoch: 9 }), callId: 'cd'.repeat(16) }, ctx(cur)), false);
  assert.equal(parseAssign({ ...first, rung: 7 }), null);
  assert.equal(parseAssign({ ...first, epoch: 0 }), null);
  assert.equal(parseAssign({ ...first, cascade: [key(1), key(2), key(3)] }), null);
});

test('a relay passes on only its own loudest three, and a frame from a relay never goes to a relay', () => {
  const global = new ActiveSet(), local = new ActiveSet();
  const r = makeRouter(global, local);
  let t = 0;
  // five local senders, loudest first: levels 10..50 (the byte is negated dBFS: smaller is louder)
  const out: Record<number, { toClients: boolean; toRelays: boolean }> = {};
  for (let round = 0; round < 5; round++) for (let id = 1; id <= 5; id++) { t += 2; out[id] = r.local(id, id * 10, false, t); }
  assert.deepEqual([1, 2, 3, 4, 5].map(i => out[i].toRelays), [true, true, true, false, false]);
  assert.deepEqual([1, 2, 3, 4, 5].map(i => out[i].toClients), [true, true, true, false, false]);
  assert.equal(r.local(5, 50, true, t + 2).toRelays, true, 'the end of a burst always crosses, so listeners can clear it');
  // a louder speaker on another relay takes a place among the global top three, and is never sent back across
  const remote = r.remote(9, 5, false, t + 4);
  assert.equal(remote.toClients, true);
  assert.equal('toRelays' in remote, false);
});

// ─── 100 members, 3 relays ────────────────────────────────────────────────────

// A model of the media plane with no sockets: members attach to relays by the plan and slots, speak at levels, and the relays route
// by the same Router the real code uses. It checks what the spec asks of the scale test: each listener gets about 3 streams, and when
// a relay dies all of its members are recovered by the standby.
interface SimRelay { key: string; clients: Set<number>; global: ActiveSet; local: ActiveSet; got: Map<number, number>; sent: number; alive: boolean; slots: number }

test('100 members across 3 relays: every listener downloads about 3 streams, relays stay within capacity, and losing a relay recovers its members', () => {
  const N = 100;
  const up = 6000;                               // each relay: 6 Mbps = 64 listeners, 44 at 70%
  const members: Member[] = [];
  for (let i = 1; i <= N; i++) members.push(mem(i, i <= 6 ? { up_kbps: up, uptime_s: 1000 - i } : { metered: true, relay: false, up_kbps: 100 }));
  const plan = planRelays({ admin: key(1), members });
  assert.equal(plan.rung, 1);
  assert.equal(plan.relays.length, 3);
  assert.ok(plan.cap >= N, `the room takes ${plan.cap}`);
  assert.ok(plan.standby, 'there is a standby');

  const mk = (k: string): SimRelay => ({ key: k, clients: new Set(), global: new ActiveSet(), local: new ActiveSet(), got: new Map(), sent: 0, alive: true, slots: slotsOf(up) });
  const relays = new Map<string, SimRelay>([...plan.relays, plan.standby].map(k => [k, mk(k)]));
  const attachment = new Map<number, string>();
  const idOf = (k: string) => parseInt(k.slice(0, 2), 16);
  // each member attaches to the first relay of the plan with room (the order a client's attach tries)
  const attach = (id: number, order: string[]): boolean => {
    for (const k of order) { const r = relays.get(k)!; if (r.alive && r.clients.size < r.slots) { r.clients.add(id); attachment.set(id, k); return true; } }
    return false;
  };
  for (let id = 1; id <= N; id++) assert.ok(attach(id, plan.relays), `member ${id} found room`);
  const load = plan.relays.map(k => relays.get(k)!.clients.size);
  for (const k of plan.relays) assert.ok(relays.get(k)!.clients.size <= relays.get(k)!.slots, 'no relay over 70% of its capacity');
  assert.equal(load.reduce((a, b) => a + b, 0), N);

  // 8 people speak at once, at different levels; run 200 packets each (10 ms apart, 2000 ms)
  const speakers = [3, 17, 29, 41, 55, 67, 78, 91];
  let t = 0;
  const heardBy = new Map<number, Set<number>>();
  const perListenerPackets = new Map<number, number>();
  for (let tick = 0; tick < 200; tick++) {
    t += 10;
    for (const sp of speakers) {
      const home = relays.get(attachment.get(sp)!)!;
      if (!home.alive) continue;
      const level = 10 + (sp % 8) * 5;
      const r = makeRouter(home.global, home.local).local(sp, level, false, t);
      // to its own clients
      if (r.toClients) for (const c of home.clients) if (c !== sp) { perListenerPackets.set(c, (perListenerPackets.get(c) ?? 0) + 1); (heardBy.get(c) ?? heardBy.set(c, new Set()).get(c)!).add(sp); }
      // across to the other relays, which re-rank and pass to their clients only
      if (r.toRelays) for (const k of plan.relays) {
        if (k === home.key) continue;
        const peer = relays.get(k)!;
        if (!peer.alive) continue;
        home.sent++;
        const rr = makeRouter(peer.global, peer.local).remote(sp, level, false, t);
        if (rr.toClients) for (const c of peer.clients) { perListenerPackets.set(c, (perListenerPackets.get(c) ?? 0) + 1); (heardBy.get(c) ?? heardBy.set(c, new Set()).get(c)!).add(sp); }
      }
    }
  }
  // about 3 streams per listener: the distinct speakers any listener hears over the run stay near 3 (a held one may make it 4)
  const listeners = [...heardBy.entries()].filter(([c]) => !speakers.includes(c));
  assert.ok(listeners.length > 80);
  const worst = Math.max(...listeners.map(([, set]) => set.size));
  assert.ok(worst <= 4, `a listener heard ${worst} different speakers`);
  const rate = [...perListenerPackets.values()].reduce((a, b) => a + b, 0) / perListenerPackets.size / 200;
  assert.ok(rate > 2 && rate <= 3.6, `a listener gets ${rate.toFixed(2)} packets per tick`);
  // the traffic between relays is the top three of each relay, never more
  for (const k of plan.relays) assert.ok(relays.get(k)!.sent <= 4 * 200 * (plan.relays.length - 1), `${relays.get(k)!.sent} packets crossed`);

  // one relay dies: its members go to the standby (then to any relay with room) and none is left without one
  const victim = relays.get(plan.relays[1])!;
  victim.alive = false;
  const orphans = [...victim.clients];
  victim.clients.clear();
  assert.ok(orphans.length > 10);
  let recovered = 0;
  for (const id of orphans) if (attach(id, [plan.standby, ...plan.relays.filter(k => k !== victim.key)])) recovered++;
  assert.equal(recovered, orphans.length, 'every member of the lost relay found another');
  for (const r of relays.values()) assert.ok(r.clients.size <= r.slots + 0, `${r.key.slice(0, 4)} holds ${r.clients.size} of ${r.slots}`);
  // and the election, without the dead relay, still produces three relays and a standby
  const again = planRelays({ admin: key(1), members: members.filter(m => m.key !== victim.key), dead: [victim.key] });
  assert.equal(again.relays.length, 3);
  assert.ok(!again.relays.includes(victim.key));
  void createHash;
});
