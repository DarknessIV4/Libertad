import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeRoster, decodeRoster, assignRoles, rosterOf, members, b64, type Roster } from '../src/core/swarm-roster.ts';
import { encodeShare, SHARE } from '../src/core/share-signal.ts';

const base = (): Omit<Roster, 'seeds' | 'forwarders' | 'leaves'> => ({ v: 1, seq: 3, epoch: 1, stream: b64(new Uint8Array(8).fill(7)), alg: 'Ed25519', pub: b64(new Uint8Array(32).fill(9)), codec: 'av01.0.08M.08', enc: 'av1', caps: { 12: 1 } });

test('a roster survives its encoding', () => {
  const r = rosterOf(base(), new Map([[5, 'seed'], [6, 'forwarder'], [7, 'leaf']]));
  assert.deepEqual(decodeRoster(encodeRoster(r)), r);
  assert.deepEqual(members(r), [5, 6, 7]);
});

test('anything off in a roster is refused', () => {
  const good = rosterOf(base(), new Map([[5, 'seed']]));
  const bad: unknown[] = [
    { ...good, v: 2 }, { ...good, seeds: 'x' }, { ...good, seeds: [-1] }, { ...good, seeds: [1.5] }, { ...good, leaves: new Array(600).fill(1) },
    { ...good, stream: b64(new Uint8Array(4)) }, { ...good, pub: 'not base64!!' }, { ...good, alg: 'RSA' }, { ...good, enc: 'vp8' },
    { ...good, codec: 'a b; drop' }, { ...good, seq: 'x' }, { ...good, codec: 'x'.repeat(80) }
  ];
  for (const b of bad) assert.equal(decodeRoster(JSON.stringify(b)), null, JSON.stringify(b).slice(0, 60));
  assert.equal(decodeRoster('not json'), null);
  assert.equal(decodeRoster(undefined), null);
  assert.equal(decodeRoster('x'.repeat(70_000)), null);
  // a cap outside 0..3 is dropped, not trusted
  assert.deepEqual(decodeRoster(JSON.stringify({ ...good, caps: { 1: 9, 2: 2 } }))?.caps, { 2: 2 });
});

test('roles: seeds are the direct ones; weak, new or struck viewers only receive', () => {
  const now = 100_000;
  const v = (id: number, o: Partial<{ uplinkKbps: number; since: number; strikes: number; direct: boolean }> = {}) => ({ id, uplinkKbps: 8000, since: 0, strikes: 0, direct: false, ...o });
  const roles = assignRoles([v(1, { direct: true }), v(2), v(3, { uplinkKbps: 500 }), v(4, { since: now - 5000 }), v(5, { strikes: 1 }), v(6, { uplinkKbps: 1200 })], 4000, now);
  assert.deepEqual([...roles], [[1, 'seed'], [2, 'forwarder'], [3, 'leaf'], [4, 'leaf'], [5, 'leaf'], [6, 'forwarder']]);
});

// R13 [VERIFY]: the roster must fit one signaling chunk at the ceiling of 256 viewers
test('measured: a roster of 256 viewers, as plugin data packets', async () => {
  const roles = new Map<number, 'seed' | 'forwarder' | 'leaf'>();
  // session ids on a busy server are small, roughly consecutive numbers with gaps
  let id = 40;
  for (let i = 0; i < 256; i++) { id += 1 + (i % 3 === 0 ? 1 : 0); roles.set(id, i < 6 ? 'seed' : i % 3 === 0 ? 'leaf' : 'forwarder'); }
  const r = rosterOf(base(), roles);
  const text = encodeRoster(r);
  const packets = await encodeShare(SHARE.swarmRoster, text);
  console.log(`roster of 256: ${text.length} bytes of JSON, ${packets.length} packets of at most ${Math.max(...packets.map(p => p.length))} bytes`);
  assert.ok(packets.every(p => p.length <= 1000));
  assert.ok(packets.length <= 4, `${packets.length} packets`);
  assert.deepEqual(decodeRoster(text), r);
});
