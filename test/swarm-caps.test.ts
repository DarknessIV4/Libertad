import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { encodeCaps, parseCaps, pathFor, LEGACY } from '../src/core/swarm-caps.ts';
import { eligible, swarmShare, forwardLimitKbps, defaultRelaySettings, UplinkEstimate } from '../src/lib/relay-budget.ts';
import { SHARE } from '../src/core/share-signal.ts';

test('old viewers and old sharers read each other: missing fields mean legacy', () => {
  assert.deepEqual(parseCaps(undefined), LEGACY);
  assert.deepEqual(parseCaps(''), LEGACY);
  assert.deepEqual(parseCaps('not json'), LEGACY);
  assert.deepEqual(parseCaps('{"raw":1}'), { raw: true, enc: [], swarm: false, consent: false, v: 0, small: false, dec: [], point: false });
  // what an old sharer does with the new text: it only reads raw
  assert.equal(JSON.parse(encodeCaps({ raw: true, enc: ['av1'], swarm: true }))?.raw === 1, true);
});

test('capabilities round trip, and junk inside them is dropped', () => {
  const c = parseCaps(encodeCaps({ enc: ['av1', 'h264'], swarm: true, consent: true }));
  assert.deepEqual(c, { raw: false, enc: ['av1', 'h264'], swarm: true, consent: true, v: 1, small: false, dec: [], point: false });
  // consent without being able to take part means nothing
  assert.equal(parseCaps('{"v":1,"enc":[],"swarm":0,"consent":1}').consent, false);
  assert.deepEqual(parseCaps('{"v":1,"enc":["av1","evil",7,"av1"],"swarm":1}').enc, ['av1']);
  // new fields without the version are ignored
  assert.deepEqual(parseCaps('{"enc":["av1"],"swarm":1}'), LEGACY);
  assert.deepEqual(parseCaps('[1,2]'), LEGACY);
  assert.deepEqual(parseCaps('null'), LEGACY);
});

test('the path a viewer gets: matrix of old and new', () => {
  const newV = parseCaps(encodeCaps({ enc: ['av1'], swarm: true, consent: true }));
  const asked = parseCaps(encodeCaps({ enc: ['av1'], swarm: true }));
  const direct = parseCaps(encodeCaps({ enc: ['av1'], swarm: false }));
  const android = parseCaps('{"raw":1}');
  const on = { swarm: true, enc: 'av1' as const }, off = { swarm: false, enc: null };
  assert.equal(pathFor(newV, on, false), 'swarm');
  assert.equal(pathFor(asked, on, false), 'hello');       // capable, has not accepted the notice: told privately, not in the roster
  assert.equal(pathFor(newV, off, false), 'direct');       // new viewer, old sharer
  assert.equal(pathFor(LEGACY, on, false), 'direct');      // old viewer, new sharer
  assert.equal(pathFor(direct, on, false), 'direct');      // "Watch directly": never the swarm
  assert.equal(pathFor(android, on, false), 'raw');        // Android keeps its path
  assert.equal(pathFor(newV, on, true), 'direct');         // capped viewers get the ordinary track
  assert.equal(pathFor(parseCaps(encodeCaps({ enc: ['h264'], swarm: true, consent: true })), on, false), 'direct'); // cannot decode AV1
});

test('small pieces: only viewers that say they read them are put on a stream that uses them', () => {
  const v2 = parseCaps(encodeCaps({ enc: ['av1'], swarm: true, consent: true, small: true }));
  const v1 = parseCaps(encodeCaps({ enc: ['av1'], swarm: true, consent: true }));
  assert.equal(v2.small, true);
  assert.equal(v1.small, false);
  const small = { swarm: true, enc: 'av1' as const, small: true }, big = { swarm: true, enc: 'av1' as const };
  assert.equal(pathFor(v2, small, false), 'swarm');
  assert.equal(pathFor(v1, small, false), 'direct');   // a viewer from before the change gets the direct stream
  assert.equal(pathFor(v1, big, false), 'swarm');      // and still takes a stream that is not cut into small pieces
  assert.equal(pathFor(v2, big, false), 'swarm');
  // the flag means nothing without the swarm fields (it is a swarm flag)
  assert.equal(parseCaps('{"ps":1}').small, false);
  // an old sharer reads only raw from the text
  assert.equal(JSON.parse(encodeCaps({ enc: ['av1'], swarm: true, small: true, dec: ['vp9'] })).raw, undefined);
});

test('decoders a viewer reports are read from any viewer, and junk in them is dropped', () => {
  const c = parseCaps(encodeCaps({ dec: ['vp9', 'av1', 'vp9'] }));
  assert.deepEqual(c.dec, ['vp9', 'av1']);
  assert.equal(c.v, 0);
  assert.deepEqual(parseCaps('{"dec":["av1","evil",3]}').dec, ['av1']);
  assert.deepEqual(parseCaps('{"dec":"av1"}').dec, []);
  assert.equal(encodeCaps({ dec: [] }), '{}');
  // the Android raw request keeps working next to it
  const a = parseCaps(encodeCaps({ raw: true, dec: ['h264'] }));
  assert.equal(a.raw, true);
  assert.equal(pathFor(a, { swarm: true, enc: 'av1' }, false), 'raw');
});

test('the new SHARE types do not collide with the old ones', () => {
  const v = Object.values(SHARE);
  assert.equal(new Set(v).size, v.length);
  assert.deepEqual([SHARE.swarmOffer, SHARE.swarmAnswer, SHARE.swarmRoster, SHARE.swarmReport], [10, 11, 12, 13]);
  assert.equal(SHARE.viewers, 9);
});

test('relay eligibility: off by default on Android, never on a metered link or a low battery', () => {
  const desk = defaultRelaySettings(false), phone = defaultRelaySettings(true);
  const ok = { metered: false, batteryLevel: null, charging: null };
  assert.equal(eligible(desk, ok), true);
  assert.equal(eligible(phone, ok), false);
  assert.equal(eligible(desk, { ...ok, metered: true }), false);
  assert.equal(eligible(desk, { ...ok, batteryLevel: 0.1, charging: false }), false);
  assert.equal(eligible(desk, { ...ok, batteryLevel: 0.1, charging: true }), true);
});

test('the swarm yields to group relay duty and becomes a leaf when too little is left', () => {
  const s = { relayForOthers: true, relayMaxUploadKbps: 4000 };
  const d = { metered: false, batteryLevel: null, charging: null };
  assert.equal(swarmShare(s, d, 0), 4000);
  assert.equal(swarmShare(s, d, 1500), 2500);
  assert.equal(swarmShare(s, d, 9000), 0);
  // stream 4000 kbit/s, base layer 1000: room 2500 -> forwards min(2500, 6000)
  assert.equal(forwardLimitKbps(s, d, 1500, 4000, 1000), 2500);
  assert.equal(forwardLimitKbps(s, d, 3000, 4000, 1000), 0, 'under 1.1 times the base layer: a leaf');
  assert.equal(forwardLimitKbps({ ...s, relayMaxUploadKbps: 100000 }, d, 0, 4000, 1000), 6000, 'never over 1.5 times the stream');
});

test('one uplink estimate is shared and a group probe never runs during a share', () => {
  const u = new UplinkEstimate();
  assert.equal(u.get(0), null);
  u.set(20000, 'swarm', 0);
  assert.equal(u.get(30_000), 20000);
  assert.equal(u.get(61_000), null);
  assert.equal(u.canProbeForGroup(true, false), false);
  assert.equal(u.canProbeForGroup(false, true), false);
  assert.equal(u.canProbeForGroup(false, false), true);
});

test('the swarm core imports no Mumble types and no browser or Svelte modules', () => {
  const core = ['seats', 'swarm', 'swarm-transport', 'swarm-setup', 'swarm-frames', 'swarm-auth', 'swarm-caps', 'codec-ladder', 'ice-filter'];
  const present = new Set(readdirSync(new URL('../src/core/', import.meta.url)));
  for (const f of core) {
    assert.ok(present.has(`${f}.ts`), f);
    const src = readFileSync(new URL(`../src/core/${f}.ts`, import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^\s*import[^;]*from\s+'([^']+)'/gm)].map(m => m[1]);
    for (const i of imports) assert.ok(/^\.\/(seats|swarm|swarm-[a-z]+|codec-ladder|ice-filter)\.ts$/.test(i), `${f} imports ${i}`);
    assert.ok(!/mumble|client\.ts|session\.svelte/i.test(imports.join(' ')), f);
  }
});
