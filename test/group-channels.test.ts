// Channels of a group: who may add them (the "createChannels" power), and what a message or a call carries about its channel
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { foldRoles, signEntry, parseEntry, rolesView, wouldCount, can, MAX_CHANNELS, type RoleBody, type RoleEntry } from '../src/core/group-roles.ts';
import { msgBytes, parseGroupMsg, parseCallState, parseDoorRing } from '../src/core/group-wire.ts';

const K = (c: string) => c.repeat(64);
const OWN = K('a'), ADM = K('b'), PLAIN = K('c');
const G = '1'.repeat(32);
const sig = (b: Uint8Array) => createHash('sha512').update(b).digest('hex');
let clock = 1000;
const mk = (by: string, body: RoleBody): RoleEntry => signEntry(G, body, by, ++clock, sig);
const chan = (id: string, name: string, kind: 'text' | 'voice' = 'text'): RoleBody => ({ k: 'channel', id, name, kind });
const setup = (): RoleEntry[] => [
  mk(OWN, { k: 'owner' }),
  mk(OWN, { k: 'role', role: '00000001', name: 'Builder', color: '#ff0000', perms: ['createChannels'], pos: 1 }),
  mk(OWN, { k: 'assign', who: ADM, roles: ['00000001'] })
];

test('the owner and a role with "createChannels" can add channels; others can not', () => {
  const l = setup();
  assert.equal(wouldCount(l, mk(OWN, chan('0000000a', 'Games')), OWN), true);
  assert.equal(wouldCount(l, mk(ADM, chan('0000000b', 'Music', 'voice')), OWN), true);
  assert.equal(wouldCount(l, mk(PLAIN, chan('0000000c', 'Mine')), OWN), false);
  assert.equal(can(foldRoles(l, OWN), ADM, 'createChannels'), true);
  assert.equal(can(foldRoles(l, OWN), PLAIN, 'createChannels'), false);
});

test('channels come out in the order they were made, and the same id is made once', () => {
  const l = [...setup(), mk(OWN, chan('0000000a', 'Games')), mk(ADM, chan('0000000b', 'Music', 'voice')), mk(ADM, chan('0000000a', 'Again'))];
  const v = rolesView(foldRoles(l, OWN), ADM);
  assert.deepEqual(v.channels.map(c => [c.id, c.name, c.kind]), [['0000000a', 'Games', 'text'], ['0000000b', 'Music', 'voice']]);
});

test('the group takes no more channels than the limit', () => {
  let l = setup();
  for (let i = 0; i < MAX_CHANNELS; i++) l = [...l, mk(OWN, chan(i.toString(16).padStart(8, '0'), `c${i}`))];
  assert.equal(foldRoles(l, OWN).channels.size, MAX_CHANNELS);
  assert.equal(wouldCount(l, mk(OWN, chan('ffffffff', 'one more')), OWN), false);
});

test('a channel entry with a bad id, name or kind is refused when it is read', () => {
  const good = mk(OWN, chan('0000000a', 'Games'));
  assert.ok(parseEntry(JSON.parse(JSON.stringify(good))));
  for (const bad of [{ ...good, id: 'nope' }, { ...good, name: '   ' }, { ...good, kind: 'video' }]) assert.equal(parseEntry(JSON.parse(JSON.stringify(bad))), null);
});

test('a message written in a channel signs the channel; one in the group\'s own Chat keeps its old bytes', () => {
  const base = { id: 'a'.repeat(16), author: K('a'), name: 'Kai', text: 'hi', at: 5 };
  const own = msgBytes(G, base), inCh = msgBytes(G, { ...base, ch: '0000000a' }), other = msgBytes(G, { ...base, ch: '0000000b' });
  assert.notDeepEqual(own, inCh);
  assert.notDeepEqual(inCh, other);
  assert.ok(!new TextDecoder().decode(own).includes('v6'));
  const m = parseGroupMsg({ ...base, sig: 'f'.repeat(128), ch: '0000000a' });
  assert.equal(m?.ch, '0000000a');
  assert.equal(parseGroupMsg({ ...base, sig: 'f'.repeat(128), ch: 'bad' }), null);
  assert.equal(parseGroupMsg({ ...base, sig: 'f'.repeat(128) })?.ch, undefined);
});

test('a call and a ring carry the voice channel', () => {
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  const callId = 'c'.repeat(32), relayKey = K('d');
  assert.equal(parseCallState(enc({ callId, name: 'G', relayKey, size: 2, active: true, ch: '0000000a' }))?.ch, '0000000a');
  assert.equal(parseCallState(enc({ callId, name: 'G', relayKey, size: 2, active: true }))?.ch, undefined);
  assert.equal(parseCallState(enc({ callId, name: 'G', relayKey, size: 2, active: true, ch: 'zz' }))?.ch, undefined);
  assert.equal(parseDoorRing(enc({ callId, name: 'G', relayKey, token: 'e'.repeat(64), ch: '0000000a' }))?.ch, '0000000a');
});

test('rename and delete need "editChannels"; a removed channel stays removed and its id is not made again', () => {
  const edit = { k: 'role', role: '00000002', name: 'Janitor', color: '#0000ff', perms: ['editChannels'], pos: 2 } as RoleBody;
  const JAN = K('e');
  const l = [...setup(), mk(OWN, edit), mk(OWN, { k: 'assign', who: JAN, roles: ['00000002'] }), mk(OWN, chan('0000000a', 'Games'))];
  // The builder may add but not rename or delete; the janitor may rename and delete but not add
  assert.equal(wouldCount(l, mk(ADM, { k: 'renameChannel', id: '0000000a', name: 'X' }), OWN), false);
  assert.equal(wouldCount(l, mk(ADM, { k: 'delChannel', id: '0000000a' }), OWN), false);
  assert.equal(wouldCount(l, mk(JAN, chan('0000000b', 'No')), OWN), false);
  const renamed = [...l, mk(JAN, { k: 'renameChannel', id: '0000000a', name: 'Arcade' })];
  assert.equal(foldRoles(renamed, OWN).channels.get('0000000a')?.name, 'Arcade');
  const deleted = [...renamed, mk(JAN, { k: 'delChannel', id: '0000000a' })];
  const st = foldRoles(deleted, OWN);
  assert.equal(st.channels.has('0000000a'), false);
  assert.equal(st.goneChannels.has('0000000a'), true);
  // Nobody can bring it back with the same id, or rename it
  assert.equal(wouldCount(deleted, mk(OWN, chan('0000000a', 'Back')), OWN), false);
  assert.equal(wouldCount(deleted, mk(OWN, { k: 'renameChannel', id: '0000000a', name: 'Back' }), OWN), false);
});

test('every computer ends with the same channels, whatever order the entries arrive in (late joiners, and people who were offline)', () => {
  const l = [...setup(), mk(OWN, chan('0000000a', 'Games')), mk(OWN, chan('0000000b', 'Old', 'voice')), mk(OWN, { k: 'renameChannel', id: '0000000a', name: 'Arcade' }), mk(OWN, { k: 'delChannel', id: '0000000b' }), mk(OWN, { k: 'renameChannel', id: '0000000a', name: 'Arcade 2' })];
  const shapes = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const shuffled = [...l].sort(() => Math.random() - 0.5);
    const st = foldRoles(shuffled, OWN);
    shapes.add(JSON.stringify([[...st.channels.values()].map(c => [c.id, c.name, c.kind]), [...st.goneChannels]]));
  }
  assert.equal(shapes.size, 1);
  assert.equal([...shapes][0], JSON.stringify([[['0000000a', 'Arcade 2', 'text']], ['0000000b']]));
});

test('a chat channel goes under a voice channel (one each); the voice channel going leaves it as a chat of its own', () => {
  const l = [...setup(), mk(OWN, chan('0000000a', 'Voice', 'voice')), mk(OWN, { k: 'channel', id: '0000000b', name: 'Talk', kind: 'text', parent: '0000000a' })];
  assert.equal(foldRoles(l, OWN).channels.get('0000000b')?.parent, '0000000a');
  // One chat for each voice channel, and only a chat under a voice channel
  assert.equal(wouldCount(l, mk(OWN, { k: 'channel', id: '0000000c', name: 'Talk 2', kind: 'text', parent: '0000000a' }), OWN), false);
  assert.equal(wouldCount(l, mk(OWN, { k: 'channel', id: '0000000c', name: 'V2', kind: 'voice', parent: '0000000a' }), OWN), false);
  assert.equal(wouldCount(l, mk(OWN, { k: 'channel', id: '0000000c', name: 'Orphan', kind: 'text', parent: '000000ff' }), OWN), false);
  assert.equal(wouldCount(l, mk(OWN, { k: 'channel', id: '0000000c', name: 'Under text', kind: 'text', parent: '0000000b' }), OWN), false);
  const gone = foldRoles([...l, mk(OWN, { k: 'delChannel', id: '0000000a' })], OWN);
  assert.equal(gone.channels.get('0000000b')?.parent, undefined);
  assert.equal(gone.channels.has('0000000b'), true);
});

test('the order is the last one set, and channels made after it come last; any arrival order gives the same list', () => {
  const l = [...setup(), mk(OWN, chan('0000000a', 'A')), mk(OWN, chan('0000000b', 'B')), mk(OWN, chan('0000000c', 'C')),
    mk(OWN, { k: 'orderChannels', ids: ['0000000c', '0000000a'] }), mk(OWN, chan('0000000d', 'D')), mk(OWN, { k: 'orderChannels', ids: ['0000000b', '0000000c', '0000000a'] })];
  for (let i = 0; i < 10; i++) {
    const names = rolesView(foldRoles([...l].sort(() => Math.random() - 0.5), OWN), OWN).channels.map(c => c.name).join('');
    assert.equal(names, 'BCAD');
  }
  // Only with the power; the list must be made of ids, once each
  assert.equal(wouldCount(setup(), mk(PLAIN, { k: 'orderChannels', ids: [] }), OWN), false);
  assert.equal(parseEntry(JSON.parse(JSON.stringify({ ...mk(OWN, { k: 'orderChannels', ids: ['0000000a'] }), ids: ['0000000a', '0000000a'] }))), null);
});
