// What the group call windows say, in one place so the desktop and the phone interface say the same, and so it can be tested
// (test/group-ui.test.ts). Nothing here claims more than the group call code does: the relay can not hear the call (every frame is
// end-to-end encrypted, tested in test/group.test.ts), and it does see who speaks and when and every member's IP address.
import type { P2pGroupCall, P2pGroupEndReason, P2pGroupInvite, P2pGroupMember } from '../core/p2p-wire.ts';

// Shown once before a group call is started or accepted (setting groupNoticeSeen); offers "Join" and "Cancel"
export const GROUP_NOTICE = 'In a group call, one member\'s device carries everyone\'s voice. It stays encrypted, so the relay cannot hear it, but the relay sees your IP address and who speaks and when. Members who can relay may also connect to you to test the connection, so members can see each other\'s IP addresses.';

// The hint on the relay line
export const RELAY_TIP = 'The relay passes the call on but cannot hear it. It can see who speaks and when.';

// Who the members are, by the name the call has for them (a friend of mine keeps the name I gave them)
export const memberName = (m: P2pGroupMember, friendName: (key: string) => string): string => (m.friend ? friendName(m.friend) : '') || m.name || 'Member';

// "Relay: you", "Relay: Bob", or "Relay: a member" when the relay is not in the list I hold
export function relayLabel(g: P2pGroupCall, friendName: (key: string) => string): string {
  if (g.iRelay) return 'Relay: you';
  const r = g.members.find(m => m.key === g.relay);
  return r ? `Relay: ${memberName(r, friendName)}` : 'Relay: a member';
}

// How far down the relay ladder the call is, in words (empty at the first rung, which is the normal case). N is the room's limit.
export function rungNote(g: P2pGroupCall): string {
  const n = `${g.capKnown ? '' : 'about '}${g.cap}`;
  switch (g.rung) {
    case 2: return 'A member on a metered connection is relaying this call.';
    case 3: return g.role === 'admin' && g.iRelay
      ? `You are relaying this call. Up to ${n} people can join.`
      : `The call is relayed by one member's device. Up to ${n} people can join.`;
    case 4: return 'Nobody can carry more people. No one else can join.';
    default: return '';
  }
}

export const END_TEXT: Record<P2pGroupEndReason, string> = {
  left: 'You left the call',
  ended: 'The call ended',
  kicked: 'You were removed from the call',
  lost: 'The connection to the call was lost',
  declined: 'You declined the call',
  unanswered: 'The call was not answered',
  unreachable: 'Could not connect to this call. Your network blocks direct connections.',
  keys: 'Could not set up the keys of this call',
  full: 'This call is full',
  norelay: 'Nobody left can relay this call.'
};
export const endText = (reason: P2pGroupEndReason, name: string): string => (name ? `${name}: ` : '') + END_TEXT[reason];

const INVITE_TEXT: Record<P2pGroupInvite['state'], string> = {
  ringing: 'Ringing', joining: 'Joining', declined: 'Declined', busy: 'Busy in another call', unanswered: 'No answer', offline: 'Not online', failed: 'Could not connect'
};
export const inviteText = (state: P2pGroupInvite['state']): string => INVITE_TEXT[state];
// Invitations that ended without the person joining are kept in the list so the admin can see why; ringing and joining ones are live
export const inviteLive = (i: P2pGroupInvite): boolean => i.state === 'ringing' || i.state === 'joining';

// A line for the folded bar and the tooltip: who is in the call
export function summary(g: P2pGroupCall, clock = ''): string {
  const n = g.members.length;
  return [`${n} ${n === 1 ? 'person' : 'people'}`, clock].filter(Boolean).join(' · ');
}

// The members as a list for the window: me first, then the rest by name; each with what to show
export function sortedMembers(g: P2pGroupCall, friendName: (key: string) => string): { m: P2pGroupMember; name: string; self: boolean; relay: boolean; admin: boolean }[] {
  // The admin is the member who started the call: number 0 in its roster
  return g.members
    .map(m => ({ m, name: memberName(m, friendName), self: m.id === g.me, relay: g.relays.includes(m.key), admin: m.id === 0 }))
    .sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
}

// The friends who can be invited into a running call: friends, online, and not in the call or being rung already
export function invitable<F extends { key: string; status: string; online: boolean }>(friends: F[], g: P2pGroupCall): F[] {
  const inCall = new Set(g.members.map(m => m.friend).filter(Boolean));
  const busy = new Set(g.invites.filter(inviteLive).map(i => i.key));
  return friends.filter(f => f.status === 'friend' && f.online && !inCall.has(f.key) && !busy.has(f.key));
}
