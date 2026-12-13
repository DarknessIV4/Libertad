// The group's own Call and Chat are channels like the others: they have ids (HOME_VOICE, HOME_TEXT), and renaming, removing and rearranging them
// goes through the same signed entries and the same power ("editChannels"). A group always keeps one voice channel and one chat channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  foldRoles, signEntry, parseEntry, rolesView, wouldCount, viewRows, viewAllRows, viewFallback, viewChatUnder, viewChannel, wireChannel, channelKey,
  HOME_VOICE, HOME_TEXT, MAX_CHANNELS, type RoleBody, type RoleEntry
} from '../src/core/group-roles.ts';

const K = (c: string) => c.repeat(64);
const OWN = K('a'), ED = K('b'), PLAIN = K('c');
const G = '1'.repeat(32);
const sig = (b: Uint8Array) => createHash('sha512').update(b).digest('hex');
let clock = 1000;
const mk = (by: string, body: RoleBody): RoleEntry => signEntry(G, body, by, ++clock, sig);
const chan = (id: string, name: string, kind: 'text' | 'voice' = 'text', parent?: string): RoleBody => ({ k: 'channel', id, name, kind, ...(parent && { parent }) });
const setup = (): RoleEntry[] => [
  mk(OWN, { k: 'owner' }),
  mk(OWN, { k: 'role', role: '00000001', name: 'Editor', color: '#ff0000', perms: ['editChannels'], pos: 1 }),
  mk(OWN, { k: 'assign', who: ED, roles: ['00000001'] })
];

test('the group\'s own Call and Chat are listed first, with the names they have by default', () => {
  const v = rolesView(foldRoles(setup(), OWN), OWN);
  assert.deepEqual(viewRows(v, 'voice').map(c => [c.id, c.name, !!c.home]), [[HOME_VOICE, 'Call', true]]);
  assert.deepEqual(viewRows(v, 'text').map(c => [c.id, c.name, !!c.home]), [[HOME_TEXT, 'Chat', true]]);
  // A group without any rules yet shows them too
  assert.deepEqual(viewRows(undefined, 'voice').map(c => c.name), ['Call']);
  assert.equal(viewFallback(v, 'voice'), '');
  assert.equal(viewFallback(undefined, 'text'), '');
});

test('the Call and the Chat are renamed by whoever may edit channels, and by nobody else', () => {
  const l = setup();
  assert.equal(wouldCount(l, mk(OWN, { k: 'renameChannel', id: HOME_TEXT, name: 'General' }), OWN), true);
  assert.equal(wouldCount(l, mk(ED, { k: 'renameChannel', id: HOME_VOICE, name: 'Lounge' }), OWN), true);
  assert.equal(wouldCount(l, mk(PLAIN, { k: 'renameChannel', id: HOME_VOICE, name: 'Mine' }), OWN), false);
  const v = rolesView(foldRoles([...l, mk(ED, { k: 'renameChannel', id: HOME_VOICE, name: 'Lounge' }), mk(OWN, { k: 'renameChannel', id: HOME_TEXT, name: 'General' })], OWN), OWN);
  assert.equal(viewRows(v, 'voice')[0].name, 'Lounge');
  assert.equal(viewRows(v, 'text')[0].name, 'General');
  // Still the group's own: a call or a message in it carries no channel
  assert.equal(wireChannel(viewRows(v, 'voice')[0].id), '');
  assert.equal(viewChannel(v, '', 'text')?.name, 'General');
});

test('the Call and the Chat can be removed once another channel of their kind is there; the last of a kind stays', () => {
  const l = setup();
  assert.equal(wouldCount(l, mk(OWN, { k: 'delChannel', id: HOME_VOICE }), OWN), false);
  assert.equal(wouldCount(l, mk(OWN, { k: 'delChannel', id: HOME_TEXT }), OWN), false);
  const more = [...l, mk(OWN, chan('0000000a', 'Games')), mk(OWN, chan('0000000b', 'Music', 'voice'))];
  assert.equal(wouldCount(more, mk(PLAIN, { k: 'delChannel', id: HOME_TEXT }), OWN), false);
  const gone = [...more, mk(ED, { k: 'delChannel', id: HOME_TEXT }), mk(OWN, { k: 'delChannel', id: HOME_VOICE })];
  const st = foldRoles(gone, OWN);
  const v = rolesView(st, OWN);
  assert.ok(st.goneChannels.has(HOME_TEXT) && st.goneChannels.has(HOME_VOICE));
  assert.deepEqual(viewRows(v, 'text').map(c => c.name), ['Games']);
  assert.deepEqual(viewRows(v, 'voice').map(c => c.name), ['Music']);
  assert.equal(viewFallback(v, 'text'), '0000000a');
  assert.equal(viewFallback(v, 'voice'), '0000000b');
  // The last one of each kind can not go now, and a removed one is not made again
  assert.equal(wouldCount(gone, mk(OWN, { k: 'delChannel', id: '0000000a' }), OWN), false);
  assert.equal(wouldCount(gone, mk(OWN, { k: 'delChannel', id: '0000000b' }), OWN), false);
  assert.equal(wouldCount(gone, mk(OWN, { k: 'renameChannel', id: HOME_TEXT, name: 'Back' }), OWN), false);
  assert.equal(wouldCount(gone, mk(OWN, { k: 'delChannel', id: HOME_TEXT }), OWN), false);
});

test('two removals that would leave a kind empty: only the first counts, on every computer', () => {
  const l = [...setup(), mk(OWN, chan('0000000a', 'Games'))];
  const a = mk(OWN, { k: 'delChannel', id: HOME_TEXT });
  const b = mk(OWN, { k: 'delChannel', id: '0000000a' });
  for (const order of [[a, b], [b, a]]) {
    const st = foldRoles([...l, ...order], OWN);
    assert.equal(st.goneChannels.size, 1);
    assert.equal([...st.channels.keys()].length + (st.goneChannels.has(HOME_TEXT) ? 0 : 1), 1);
  }
});

test('a chat made for a voice channel counts as a chat channel of the group', () => {
  const l = [...setup(), mk(OWN, chan('0000000b', 'Music', 'voice')), mk(OWN, chan('0000000c', 'music-chat', 'text', '0000000b'))];
  const v = rolesView(foldRoles(l, OWN), OWN);
  assert.deepEqual(viewRows(v, 'text').map(c => c.name), ['Chat']);
  assert.equal(viewChatUnder(v, '0000000b')?.name, 'music-chat');
  // So the Chat can go while it is there, and the chat under the voice channel is what is left to write in
  const gone = [...l, mk(OWN, { k: 'delChannel', id: HOME_TEXT })];
  assert.equal(wouldCount(l, mk(OWN, { k: 'delChannel', id: HOME_TEXT }), OWN), true);
  assert.equal(viewFallback(rolesView(foldRoles(gone, OWN), OWN), 'text'), '0000000c');
  // The last one of the kind stays, wherever it is
  assert.equal(wouldCount(gone, mk(OWN, { k: 'delChannel', id: '0000000c' }), OWN), false);
  // Another chat channel there: the one under the voice channel can be removed
  const more = [...gone, mk(OWN, chan('0000000a', 'Games'))];
  assert.equal(wouldCount(more, mk(OWN, { k: 'delChannel', id: '0000000c' }), OWN), true);
});

test('the Call can have a chat of its own, like any voice channel', () => {
  const l = [...setup(), mk(OWN, chan('0000000c', 'call-chat', 'text', HOME_VOICE))];
  const st = foldRoles(l, OWN);
  assert.equal(st.channels.get('0000000c')?.parent, HOME_VOICE);
  const v = rolesView(st, OWN);
  // A call with no channel is the group's own Call
  assert.equal(viewChatUnder(v, '')?.name, 'call-chat');
  assert.equal(channelKey('', 'voice'), HOME_VOICE);
  // Only one chat for each voice channel
  assert.equal(wouldCount(l, mk(OWN, chan('0000000d', 'second', 'text', HOME_VOICE)), OWN), false);
  // The Call removed (another voice channel is there): its chat stays, on its own
  const more = [...l, mk(OWN, chan('0000000b', 'Music', 'voice')), mk(OWN, { k: 'delChannel', id: HOME_VOICE })];
  const after = rolesView(foldRoles(more, OWN), OWN);
  assert.deepEqual(viewRows(after, 'text').map(c => c.name), ['Chat', 'call-chat']);
});

test('nobody makes a channel with the id of the Call or the Chat', () => {
  assert.equal(wouldCount(setup(), mk(OWN, chan(HOME_TEXT, 'Fake')), OWN), false);
  assert.equal(parseEntry(JSON.parse(JSON.stringify(mk(OWN, chan(HOME_VOICE, 'Fake', 'voice'))))), null);
});

test('the order covers the Call and the Chat: they go where they are dragged', () => {
  const base = [...setup(), mk(OWN, chan('0000000a', 'Games')), mk(OWN, chan('0000000b', 'Music', 'voice')), mk(OWN, chan('0000000c', 'Memes'))];
  // Before any order is set: the voice channels, then the chat channels (the group's own first in each), the others in the order they were made
  assert.deepEqual(rolesView(foldRoles(base, OWN), OWN).order, [HOME_VOICE, '0000000b', HOME_TEXT, '0000000a', '0000000c']);
  const moved = [...base, mk(ED, { k: 'orderChannels', ids: ['0000000b', '0000000a', HOME_TEXT, '0000000c', HOME_VOICE] })];
  const v = rolesView(foldRoles(moved, OWN), OWN);
  assert.deepEqual(v.order, ['0000000b', '0000000a', HOME_TEXT, '0000000c', HOME_VOICE]);
  assert.deepEqual(viewRows(v, 'text').map(c => c.name), ['Games', 'Chat', 'Memes']);
  assert.deepEqual(viewRows(v, 'voice').map(c => c.name), ['Music', 'Call']);
  // Without the power it does nothing
  assert.equal(wouldCount(base, mk(PLAIN, { k: 'orderChannels', ids: [HOME_TEXT, HOME_VOICE] }), OWN), false);
  // A removed channel drops out of the order
  const less = [...moved, mk(OWN, { k: 'delChannel', id: '0000000a' })];
  assert.deepEqual(rolesView(foldRoles(less, OWN), OWN).order, ['0000000b', HOME_TEXT, '0000000c', HOME_VOICE]);
});

test('the limits count only the channels people made; the order may hold the group\'s own two as well', () => {
  let l = setup();
  for (let i = 0; i < MAX_CHANNELS; i++) l = [...l, mk(OWN, chan((i + 16).toString(16).padStart(8, '0'), `c${i}`))];
  assert.equal(foldRoles(l, OWN).channels.size, MAX_CHANNELS);
  const all = rolesView(foldRoles(l, OWN), OWN).order;
  assert.equal(all.length, MAX_CHANNELS + 2);
  const entry = mk(OWN, { k: 'orderChannels', ids: all });
  assert.ok(parseEntry(JSON.parse(JSON.stringify(entry))));
  assert.equal(wouldCount(l, entry, OWN), true);
});

test('the same entries give the same rules whatever order they arrive in', () => {
  const l = [...setup(), mk(OWN, chan('0000000a', 'Games')), mk(ED, { k: 'renameChannel', id: HOME_TEXT, name: 'General' }), mk(OWN, { k: 'delChannel', id: HOME_VOICE })];
  const fwd = rolesView(foldRoles(l, OWN), OWN), back = rolesView(foldRoles([...l].reverse(), OWN), OWN);
  assert.deepEqual(fwd, back);
});

test('voice and chat channels can be put in any order among each other, and a channel made later comes at the end', () => {
  const base = [...setup(), mk(OWN, chan('0000000a', 'Games')), mk(OWN, chan('0000000b', 'Music', 'voice'))];
  const mixed = [...base, mk(OWN, { k: 'orderChannels', ids: [HOME_TEXT, HOME_VOICE, '0000000a', '0000000b'] })];
  assert.deepEqual(viewAllRows(rolesView(foldRoles(mixed, OWN), OWN)).map(c => c.name), ['Chat', 'Call', 'Games', 'Music']);
  const later = [...mixed, mk(OWN, chan('0000000d', 'Extra', 'voice'))];
  assert.deepEqual(viewAllRows(rolesView(foldRoles(later, OWN), OWN)).map(c => c.name), ['Chat', 'Call', 'Games', 'Music', 'Extra']);
  // Never ordered: voice first, then chat
  assert.deepEqual(viewAllRows(rolesView(foldRoles(base, OWN), OWN)).map(c => c.name), ['Call', 'Music', 'Chat', 'Games']);
});
