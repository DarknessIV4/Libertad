// The rules of a channel: private to some roles, what is allowed in it, the time between messages (src/core/channel-rules.ts, "channelRules" in group-roles.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  foldRoles, signEntry, parseEntry, rolesView, wouldCount, mayEnterChannel, messageRefusal, rulesOf, viewRefusal, viewRules, viewRows, viewAllRows, viewFallback,
  HOME_VOICE, HOME_TEXT, EVERYONE, type RoleBody, type RoleEntry
} from '../src/core/group-roles.ts';
import { usesOf, firstDenied, refusalText, waitLeft, defaultRules, MAX_SLOW_S } from '../src/core/channel-rules.ts';

const K = (c: string) => c.repeat(64);
const OWN = K('a'), MOD = K('b'), VIP = K('c'), PLAIN = K('d');
const G = '1'.repeat(32);
const sig = (b: Uint8Array) => createHash('sha512').update(b).digest('hex');
let clock = 1000;
const mk = (by: string, body: RoleBody): RoleEntry => signEntry(G, body, by, ++clock, sig);
const rules = (id: string, o: Partial<{ priv: boolean; roles: string[]; deny: string[]; slow: number }> = {}): RoleBody =>
  ({ k: 'channelRules', id, priv: o.priv ?? false, roles: o.roles ?? [], deny: (o.deny ?? []) as never, slow: o.slow ?? 0 });
const chan = (id: string, name: string, kind: 'text' | 'voice' = 'text', parent?: string): RoleBody => ({ k: 'channel', id, name, kind, ...(parent && { parent }) });

// OWN owns the group. MOD may edit channels. VIP holds the role "vip". PLAIN holds nothing.
const setup = (): RoleEntry[] => [
  mk(OWN, { k: 'owner' }),
  mk(OWN, { k: 'role', role: '00000001', name: 'Mods', color: '#ff0000', perms: ['editChannels', 'createChannels'], pos: 1 }),
  mk(OWN, { k: 'role', role: '00000002', name: 'VIP', color: '#00ff00', perms: [], pos: 2 }),
  mk(OWN, { k: 'assign', who: MOD, roles: ['00000001'] }),
  mk(OWN, { k: 'assign', who: VIP, roles: ['00000002'] }),
  mk(OWN, chan('0000000a', 'Games')),
  mk(OWN, chan('0000000b', 'Lounge', 'voice')),
  mk(OWN, chan('0000000c', 'Lounge chat', 'text', '0000000b'))
];
const st = (l: RoleEntry[]) => foldRoles(l, OWN);

test('only the owner and those who may edit channels set the rules of a channel', () => {
  const l = setup();
  assert.equal(wouldCount(l, mk(OWN, rules('0000000a', { priv: true, roles: ['00000002'] })), OWN), true);
  assert.equal(wouldCount(l, mk(MOD, rules('0000000a', { slow: 10 })), OWN), true);
  assert.equal(wouldCount(l, mk(VIP, rules('0000000a', { slow: 10 })), OWN), false);
  assert.equal(wouldCount(l, mk(PLAIN, rules('0000000a', { deny: ['links'] })), OWN), false);
});

test('the group\'s own Call and Chat can be given rules, a channel that is not there or a role that does not exist can not', () => {
  const l = setup();
  assert.equal(wouldCount(l, mk(OWN, rules(HOME_VOICE, { priv: true, roles: ['00000002'] })), OWN), true);
  assert.equal(wouldCount(l, mk(OWN, rules(HOME_TEXT, { deny: ['send'] })), OWN), true);
  assert.equal(wouldCount(l, mk(OWN, rules('0000dead', { slow: 5 })), OWN), false);
  assert.equal(wouldCount(l, mk(OWN, rules('0000000a', { priv: true, roles: ['00000099'] })), OWN), false);
  // "everyone" is a role that exists
  assert.equal(wouldCount(l, mk(OWN, rules('0000000a', { priv: true, roles: [EVERYONE] })), OWN), true);
});

test('a private channel is seen by its roles, by the owner and by those who edit channels, and by nobody else', () => {
  const s = st([...setup(), mk(OWN, rules('0000000a', { priv: true, roles: ['00000002'] }))]);
  assert.equal(mayEnterChannel(s, VIP, '0000000a'), true);
  assert.equal(mayEnterChannel(s, OWN, '0000000a'), true);
  assert.equal(mayEnterChannel(s, MOD, '0000000a'), true);
  assert.equal(mayEnterChannel(s, PLAIN, '0000000a'), false);
  // Another channel is untouched
  assert.equal(mayEnterChannel(s, PLAIN, '0000000b'), true);
});

test('the page of someone outside the roles has no trace of a private channel: not in the list, not in the order', () => {
  const l = [...setup(), mk(OWN, rules('0000000a', { priv: true, roles: ['00000002'] }))];
  const plain = rolesView(st(l), PLAIN), vip = rolesView(st(l), VIP);
  assert.equal(plain.channels.some(c => c.id === '0000000a'), false);
  assert.equal(plain.order.includes('0000000a'), false);
  assert.equal(viewAllRows(plain).some(c => c.id === '0000000a'), false);
  assert.equal(vip.channels.some(c => c.id === '0000000a'), true);
  assert.equal(viewAllRows(vip).some(c => c.id === '0000000a'), true);
  assert.equal('0000000a' in plain.rules, false);
  assert.equal(vip.rules['0000000a'].private, true);
});

test('the group\'s own Call can be private: it leaves the list, and the first one that is left is where a call goes', () => {
  const l = [...setup(), mk(OWN, rules(HOME_VOICE, { priv: true, roles: ['00000002'] }))];
  const plain = rolesView(st(l), PLAIN), vip = rolesView(st(l), VIP);
  assert.equal(plain.home.voice.hidden, true);
  assert.equal(plain.home.voice.gone, false);
  assert.equal(viewRows(plain, 'voice').some(c => c.home), false);
  assert.equal(viewFallback(plain, 'voice'), '0000000b');
  assert.equal(vip.home.voice.hidden, false);
  assert.equal(viewRows(vip, 'voice').some(c => c.home), true);
  assert.equal(viewFallback(vip, 'voice'), '');
});

test('a chat under a voice channel follows the rules of its voice channel, and has none of its own', () => {
  const l = [...setup(), mk(OWN, rules('0000000b', { priv: true, roles: ['00000002'], deny: ['links'] }))];
  const s = st(l);
  assert.equal(mayEnterChannel(s, PLAIN, '0000000c'), false);
  assert.equal(mayEnterChannel(s, VIP, '0000000c'), true);
  assert.deepEqual(rulesOf(s, '0000000c').deny, ['links']);
  // Its own rules can not be set: they are the voice channel's
  assert.equal(wouldCount(l, mk(OWN, rules('0000000c', { slow: 5 })), OWN), false);
  // The page of the outsider has neither the voice channel nor its chat
  const plain = rolesView(s, PLAIN);
  assert.equal(plain.channels.some(c => c.id === '0000000b' || c.id === '0000000c'), false);
  const vip = rolesView(s, VIP);
  assert.deepEqual(viewRules(vip, '0000000c').deny, ['links']);
  assert.equal(viewRules(vip, '0000000c').private, true);
});

test('a chat that is left alone when its voice channel goes keeps the rules, so a private call\'s chat does not open to everyone', () => {
  const l = [...setup(), mk(OWN, rules('0000000b', { priv: true, roles: ['00000002'] })), mk(OWN, { k: 'channel', id: '0000000d', name: 'Other', kind: 'voice' }), mk(OWN, { k: 'delChannel', id: '0000000b' })];
  const s = st(l);
  assert.equal(s.channels.get('0000000c')?.parent, undefined);
  assert.equal(mayEnterChannel(s, PLAIN, '0000000c'), false);
  assert.equal(mayEnterChannel(s, VIP, '0000000c'), true);
  // And now it has rules of its own, which can be changed
  assert.equal(wouldCount(l, mk(OWN, rules('0000000c', { priv: false })), OWN), true);
});

test('deleting a channel drops its rules; deleting a role takes it off the lists, and a channel that was only for it stays closed', () => {
  const only = [...setup(), mk(OWN, rules('0000000a', { priv: true, roles: ['00000002'] })), mk(OWN, { k: 'delRole', role: '00000002' })];
  const s = st(only);
  assert.deepEqual(s.rules.get('0000000a')?.roles, []);
  assert.equal(mayEnterChannel(s, VIP, '0000000a'), false);
  assert.equal(mayEnterChannel(s, MOD, '0000000a'), true);
  const gone = st([...setup(), mk(OWN, rules('0000000a', { slow: 9 })), mk(OWN, { k: 'delChannel', id: '0000000a' })]);
  assert.equal(gone.rules.has('0000000a'), false);
});

test('rules that say nothing are not kept; the latest entry wins', () => {
  const s = st([...setup(), mk(OWN, rules('0000000a', { slow: 9 })), mk(OWN, rules('0000000a', { deny: ['gifs'] }))]);
  assert.deepEqual(s.rules.get('0000000a'), { private: false, roles: [], deny: ['gifs'], slow: 0 });
  const back = st([...setup(), mk(OWN, rules('0000000a', { slow: 9 })), mk(OWN, rules('0000000a'))]);
  assert.equal(back.rules.has('0000000a'), false);
});

test('what a message makes use of: links, GIFs, mentions, pictures, files, replies', () => {
  const has = (m: Parameters<typeof usesOf>[0], ...d: string[]) => assert.deepEqual([...usesOf(m)].filter(x => x !== 'send').sort(), d.sort(), JSON.stringify(m));
  has({ text: 'hello there' });
  has({ text: 'look https://example.com/a?b=1' }, 'links');
  has({ text: 'see www.example.com' }, 'links');
  has({ text: 'https://media.giphy.com/media/abc123/giphy.gif' }, 'gifs');
  has({ text: 'https://tenor.com/view/cat-gif-1234' }, 'gifs');
  has({ text: 'https://example.com/funny.gif' }, 'gifs');
  has({ text: 'hi @Anna' }, 'mentions');
  has({ text: '@everyone' }, 'mentions');
  has({ text: 'mail me at anna@example.com' });
  has({ text: 'meet @ 5' });
  has({ text: 'https://example.com/@user/page' }, 'links');
  has({ text: '', img: { mime: 'image/png' } }, 'images');
  has({ text: '', img: { mime: 'image/gif' } }, 'gifs');
  has({ text: 'cv', file: { h: 'x' } }, 'files');
  has({ text: 'yes', re: 'abcdef01' }, 'replies');
  has({ text: 'a https://x.com @Bo', re: 'abcdef01' }, 'links', 'mentions', 'replies');
});

test('a message is refused for what a channel does not allow, by the first thing in it', () => {
  const s = st([...setup(), mk(OWN, rules('0000000a', { deny: ['links', 'gifs', 'mentions', 'replies', 'images', 'files'] }))]);
  const m = (o: object) => ({ author: PLAIN, at: 5000, ch: '0000000a', text: 'x', ...o });
  assert.equal(messageRefusal(s, m({})), null);
  assert.equal(messageRefusal(s, m({ text: 'go https://a.com' })), 'links');
  assert.equal(messageRefusal(s, m({ text: 'https://media.giphy.com/media/abc/giphy.gif' })), 'gifs');
  assert.equal(messageRefusal(s, m({ text: 'hi @Bo' })), 'mentions');
  assert.equal(messageRefusal(s, m({ re: 'abcdef01' })), 'replies');
  assert.equal(messageRefusal(s, m({ img: { mime: 'image/png' } })), 'images');
  assert.equal(messageRefusal(s, m({ file: { h: 'x' } })), 'files');
  // The same message in another channel is fine
  assert.equal(messageRefusal(s, m({ ch: '0000000b', text: 'go https://a.com' })), null);
});

test('"send" off makes a channel read-only; the owner and those who edit channels still write in it', () => {
  const s = st([...setup(), mk(OWN, rules('0000000a', { deny: ['send'] }))]);
  const m = (author: string) => ({ author, at: 5000, ch: '0000000a', text: 'news' });
  assert.equal(messageRefusal(s, m(PLAIN)), 'send');
  assert.equal(messageRefusal(s, m(VIP)), 'send');
  assert.equal(messageRefusal(s, m(OWN)), null);
  assert.equal(messageRefusal(s, m(MOD)), null);
});

test('a message from someone who may not enter a private channel is refused as hidden', () => {
  const s = st([...setup(), mk(OWN, rules('0000000a', { priv: true, roles: ['00000002'] }))]);
  const m = (author: string) => ({ author, at: 5000, ch: '0000000a', text: 'hello' });
  assert.equal(messageRefusal(s, m(PLAIN)), 'hidden');
  assert.equal(messageRefusal(s, m(VIP)), null);
  // The group's own Chat is the channel '' names
  const home = st([...setup(), mk(OWN, rules(HOME_TEXT, { priv: true, roles: ['00000002'] }))]);
  assert.equal(messageRefusal(home, { author: PLAIN, at: 5000, text: 'hello' }), 'hidden');
  assert.equal(messageRefusal(home, { author: VIP, at: 5000, text: 'hello' }), null);
});

test('slow mode counts from the author\'s own last message, edits are not slowed, managers are not bound', () => {
  const s = st([...setup(), mk(OWN, rules('0000000a', { slow: 10 }))]);
  const m = (author: string, at: number) => ({ author, at, ch: '0000000a', text: 'x' });
  assert.equal(messageRefusal(s, m(PLAIN, 20000), { prevAt: 15000 }), 'slow');
  assert.equal(messageRefusal(s, m(PLAIN, 25000), { prevAt: 15000 }), null);
  assert.equal(messageRefusal(s, m(PLAIN, 20000), { prevAt: null }), null);
  assert.equal(messageRefusal(s, m(PLAIN, 20000), { prevAt: 15000, edit: true }), null);
  assert.equal(messageRefusal(s, m(MOD, 20000), { prevAt: 19999 }), null);
  assert.equal(waitLeft(10, 15000, 20000), 5000);
  assert.equal(waitLeft(10, 15000, 30000), 0);
  assert.equal(waitLeft(0, 15000, 15001), 0);
  assert.equal(waitLeft(10, null, 15001), 0);
});

test('an edit may not bring in what the channel refuses, but is not stopped by "send" or by replies being off', () => {
  const s = st([...setup(), mk(OWN, rules('0000000a', { deny: ['send', 'replies', 'links'] }))]);
  const m = (text: string) => ({ author: PLAIN, at: 5000, ch: '0000000a', text, re: 'abcdef01' });
  assert.equal(messageRefusal(s, m('fixed'), { edit: true }), null);
  assert.equal(messageRefusal(s, m('fixed https://a.com'), { edit: true }), 'links');
});

test('the page works out the same verdict from what it holds as the group does from the log', () => {
  const l = [...setup(), mk(OWN, rules('0000000a', { deny: ['links'], slow: 30, priv: true, roles: ['00000002'] })), mk(OWN, rules('0000000b', { deny: ['gifs'] }))];
  const s = st(l);
  const m = { at: 100000, ch: '0000000a', text: 'see https://a.com' };
  const v = rolesView(s, VIP);
  assert.equal(viewRefusal(v, VIP, m), 'links');
  assert.equal(viewRefusal(v, VIP, { ...m, text: 'ok' }, { prevAt: 90000 }), 'slow');
  assert.equal(viewRefusal(v, VIP, { ...m, text: 'ok' }, { prevAt: 60000 }), null);
  // The chat of the voice channel follows it
  assert.equal(viewRefusal(rolesView(s, VIP), VIP, { at: 1, ch: '0000000c', text: 'https://media.giphy.com/media/q/giphy.gif' }), 'gifs');
  assert.equal(messageRefusal(s, { author: VIP, at: 1, ch: '0000000c', text: 'https://media.giphy.com/media/q/giphy.gif' }), 'gifs');
  // The owner's page: nothing binds them
  assert.equal(viewRefusal(rolesView(s, OWN), OWN, m), null);
  // A group with no owner has no rules
  assert.equal(viewRefusal(undefined, VIP, m), null);
});

test('an entry for rules is parsed strictly: known things only, once each, slow in range', () => {
  const good = mk(OWN, rules('0000000a', { priv: true, roles: ['00000002'], deny: ['links', 'gifs'], slow: 30 }));
  const round = (o: object) => parseEntry(JSON.parse(JSON.stringify({ ...good, ...o })));
  assert.ok(round({}));
  assert.equal(round({ deny: ['links', 'links'] }), null);
  assert.equal(round({ deny: ['teleport'] }), null);
  assert.equal(round({ slow: -1 }), null);
  assert.equal(round({ slow: 1.5 }), null);
  assert.equal(round({ slow: MAX_SLOW_S + 1 }), null);
  assert.equal(round({ priv: 'yes' }), null);
  assert.equal(round({ roles: ['00000002', '00000002'] }), null);
  assert.equal(round({ roles: ['not-a-role'] }), null);
  assert.equal(round({ id: 'zz' }), null);
  assert.equal(round({ slow: MAX_SLOW_S })?.k, 'channelRules');
});

test('the reasons read plainly', () => {
  const r = { ...defaultRules(), slow: 90 };
  assert.equal(refusalText('send', r), 'You are not allowed to send messages in this channel.');
  assert.equal(refusalText('links', r), 'Links are not allowed in this channel.');
  assert.equal(refusalText('images', r), 'Sending pictures is not allowed in this channel.');
  assert.equal(refusalText('slow', r), 'Slow mode is on: wait 2 min between messages.');
  assert.equal(refusalText('slow', { ...r, slow: 5 }), 'Slow mode is on: wait 5 s between messages.');
  assert.equal(refusalText('hidden', r), 'You do not have access to this channel.');
  assert.equal(firstDenied({ ...r, deny: ['links'] }, new Set(['send', 'links'] as const)), 'links');
});
