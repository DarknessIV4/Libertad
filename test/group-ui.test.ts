// Group calls, Step 5: what the windows say (src/lib/group-ui.ts) and the DHT bootstrap list (src/core/bootstrap.ts). Pure code: no
// network, no page. The windows themselves are exercised by test/e2e/group.e2e.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GROUP_NOTICE, RELAY_TIP, END_TEXT, endText, relayLabel, rungNote, inviteText, inviteLive, summary, sortedMembers, invitable, memberName } from '../src/lib/group-ui.ts';
import { parseBootstrap, cleanBootstrapEntry, MAX_BOOTSTRAP } from '../src/core/bootstrap.ts';
import type { P2pGroupCall, P2pGroupMember } from '../src/core/p2p-wire.ts';

const m = (id: number, key: string, name: string, friend?: string): P2pGroupMember => ({ id, key, name, friend, muted: false, deafened: false });
function call(over: Partial<P2pGroupCall> = {}): P2pGroupCall {
  return {
    callId: 'c', name: 'Team', role: 'admin', state: 'active', relay: 'k0', me: 0, v: 1, keyed: true, epoch: 1, warnings: [],
    members: [m(0, 'k0', 'Ann'), m(2, 'k2', 'Cy', 'f2'), m(1, 'k1', 'Bob', 'f1')], invites: [],
    relays: ['k0'], standby: '', iRelay: true, rung: 1, cap: 100, capKnown: true, adminGone: false, inviter: undefined, ...over
  } as P2pGroupCall;
}
const names = (k: string) => ({ f1: 'Robert', f2: '' } as Record<string, string>)[k] ?? '';

test('the notice and the relay hint say what is true and claim nothing more', () => {
  assert.match(GROUP_NOTICE, /relay/i);
  assert.match(GROUP_NOTICE, /IP address/);
  assert.match(GROUP_NOTICE, /who speaks and when/);
  assert.match(RELAY_TIP, /cannot hear/);
  assert.match(RELAY_TIP, /who speaks and when/);
  for (const text of [GROUP_NOTICE, RELAY_TIP, ...Object.values(END_TEXT)]) {
    assert.ok(!/anonym|untraceable|private from everyone|military|unbreakable|secure(?!d)/i.test(text), text);
    assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(text), 'no emoji');
  }
});

test('the relay line names the relay, or you', () => {
  assert.equal(relayLabel(call(), names), 'Relay: you');
  assert.equal(relayLabel(call({ iRelay: false, relay: 'k1' }), names), 'Relay: Robert');
  assert.equal(relayLabel(call({ iRelay: false, relay: 'k9' }), names), 'Relay: a member');
});

test('a friend keeps the name I gave them, anyone else the name the call has', () => {
  assert.equal(memberName(m(1, 'k1', 'Bob', 'f1'), names), 'Robert');
  assert.equal(memberName(m(2, 'k2', 'Cy', 'f2'), names), 'Cy');
  assert.equal(memberName(m(3, 'k3', ''), names), 'Member');
});

test('the rung says how the call is carried', () => {
  assert.equal(rungNote(call()), '');
  assert.match(rungNote(call({ rung: 2 })), /metered/);
  assert.equal(rungNote(call({ rung: 3, cap: 12 })), 'You are relaying this call. Up to 12 people can join.');
  assert.match(rungNote(call({ rung: 3, cap: 12, role: 'member', iRelay: false })), /Up to 12 people/);
  assert.match(rungNote(call({ rung: 3, cap: 12, capKnown: false })), /about 12/);
  assert.match(rungNote(call({ rung: 4 })), /No one else can join/);
});

test('every reason a call can end has words, and the two network ones say so plainly', () => {
  for (const k of Object.keys(END_TEXT)) assert.ok(END_TEXT[k as keyof typeof END_TEXT].length > 5, k);
  assert.equal(END_TEXT.unreachable, 'Could not connect to this call. Your network blocks direct connections.');
  assert.equal(END_TEXT.norelay, 'Nobody left can relay this call.');
  assert.equal(endText('kicked', 'Team'), 'Team: You were removed from the call');
  assert.equal(endText('ended', ''), 'The call ended');
});

test('invitations: what became of them, and which are still live', () => {
  assert.equal(inviteText('declined'), 'Declined');
  assert.equal(inviteLive({ key: 'a', name: 'A', state: 'ringing' }), true);
  assert.equal(inviteLive({ key: 'a', name: 'A', state: 'joining' }), true);
  assert.equal(inviteLive({ key: 'a', name: 'A', state: 'busy' }), false);
});

test('the people list: me first, then by name, the starter marked, relays marked', () => {
  const rows = sortedMembers(call({ me: 2, relays: ['k1'] }), names);
  assert.deepEqual(rows.map(r => r.name), ['Cy', 'Ann', 'Robert']);
  assert.equal(rows[0].self, true);
  assert.equal(rows.find(r => r.m.id === 0)!.admin, true);
  assert.deepEqual(rows.filter(r => r.relay).map(r => r.name), ['Robert']);
});

test('the summary counts people', () => {
  assert.equal(summary(call(), '1:05'), '3 people · 1:05');
  assert.equal(summary(call({ members: [m(0, 'k0', 'Ann')] })), '1 person');
});

test('Invite more offers friends who are online and neither in the call nor being rung', () => {
  const friends = [
    { key: 'f1', status: 'friend', online: true }, { key: 'f3', status: 'friend', online: true }, { key: 'f4', status: 'friend', online: false },
    { key: 'f5', status: 'pending', online: true }, { key: 'f6', status: 'friend', online: true }
  ];
  const g = call({ invites: [{ key: 'f6', name: 'Six', state: 'ringing' }, { key: 'f3', name: 'Three', state: 'declined' }] });
  assert.deepEqual(invitable(friends, g).map(f => f.key), ['f3']);
});

test('DHT bootstrap nodes: names, IPv4 and IPv6 with ports; the rest is told back', () => {
  assert.equal(cleanBootstrapEntry(' Boot.Example.com:49737 '), 'boot.example.com:49737');
  assert.equal(cleanBootstrapEntry('udp://10.0.0.5:4000'), '10.0.0.5:4000');
  assert.equal(cleanBootstrapEntry('[::1]:4000'), '[::1]:4000');
  for (const bad of ['', 'host', 'host:0', 'host:65536', 'host:abc', ':80', 'ho st:80', 'a_b.com:80']) assert.equal(cleanBootstrapEntry(bad), null, bad);
  const r = parseBootstrap('a.com:1\nb.com:2, a.com:1; nope bad:99999');
  assert.deepEqual(r.list, ['a.com:1', 'b.com:2']);
  assert.deepEqual(r.bad, ['nope', 'bad:99999']);
  assert.deepEqual(parseBootstrap(''), { list: [], bad: [] });
  const many = parseBootstrap(Array.from({ length: MAX_BOOTSTRAP + 3 }, (_, i) => `h${i}.com:1`).join('\n'));
  assert.equal(many.list.length, MAX_BOOTSTRAP);
  assert.equal(many.bad.length, 3);
});

test('the UI code keeps the house rules: no emoji, no rounded corners of its own, icons from the icon set', () => {
  for (const f of ['src/ui/GroupPanel.svelte', 'src/lib/group-ui.ts', 'src/lib/group-notice.ts']) {
    const text = readFileSync(f, 'utf8');
    assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(text), `${f} has an emoji`);
    assert.ok(!/border-radius\s*:\s*(?!0|50%|inherit)/.test(text), `${f} rounds corners`);
    assert.ok(!/<svg/.test(text), `${f} draws its own icon`);
  }
});
