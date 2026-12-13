// What the group windows show of people, in one place (the standard interface and Rooms use the same words)
import { p2p } from './p2p.svelte.ts';
import { offlineAvatar } from './offline-self.ts';
import type { P2pSavedGroup, P2pSavedGroupMember } from '../core/p2p-wire.ts';
import type { BannerView } from '../core/banner.ts';
import { viewRows, viewAllRows, viewChannel, viewChatUnder, viewFallback, HOME_NAMES, type GroupPerm, type GroupRole, type GroupChannel } from '../core/group-roles.ts';

export const groupInitials = (label: string): string => label.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';

// A member by the name I know them by: my name for a friend, else the name they gave
export const memberLabel = (m: P2pSavedGroupMember): string => (m.friend ? p2p.nameOf(m.friend) : '') || m.name || `${m.key.slice(0, 8)}…`;
// My own picture comes from this device (nobody sends it back to me); a friend's from what they sent me
export const memberPicture = (m: P2pSavedGroupMember): string | null => (m.self ? offlineAvatar() : m.friend ? p2p.avatarOf(m.friend) : null);

// What a card in a call shows behind a friend: their card background, else their banner (as on a server). Nothing of the kind is
// sent by someone who is not a friend (a profile is shared between friends), so theirs shows no background.
export const friendCardBackground = (friend: string | undefined): BannerView | null => {
  const p = friend ? p2p.profileOf(friend) : null;
  return p?.card ?? p?.banner ?? null;
};

// The call I am in (joining or active) when it belongs to this group
export const myCallIn = (g: P2pSavedGroup) => (p2p.state.group && p2p.state.group.groupId === g.id && p2p.state.group.state !== 'ringing' ? p2p.state.group : null);

export const onlineCount = (g: P2pSavedGroup): number => g.members.filter(m => m.online || m.self).length;

export function groupLine(g: P2pSavedGroup): string {
  const n = g.members.length;
  const people = `${n} ${n === 1 ? 'member' : 'members'}, ${onlineCount(g)} online`;
  return g.call ? `Call in progress, ${g.call.size} ${g.call.size === 1 ? 'person' : 'people'}` : people;
}

// ─── Roles (src/core/group-roles.ts) ──────────────────────────────────────────

// Whether I may do this in the group. Until the group has an owner only the old rule stands: any member can invite.
// The call of the group that is on in a voice channel ('' is the group's own Call)
export const callInChannel = (g: P2pSavedGroup, ch: string) => (g.calls ?? []).find(c => (c.ch ?? '') === ch);
// Every channel that stands on its own, voice and chat mixed, in the order they are shown (the list in the sidebar)
export const rowsOf = (g: P2pSavedGroup | null | undefined): GroupChannel[] => viewAllRows(g?.roles);
// The channels of one kind in the order they are shown: the group's own Call or Chat (while it is there) and the ones the members made.
// Each has the id the group's rules know it by (the group's own: GroupChannel.home); a call or a message names it with wireOf(id).
// A chat channel made under a voice channel is not listed with the others: it hangs under its voice channel (see chatUnder)
export const channelsOf = (g: P2pSavedGroup | null | undefined, kind: 'text' | 'voice'): GroupChannel[] => viewRows(g?.roles, kind);
// The channels the group's members made, all kinds, in the order they were put in
export const allChannels = (g: P2pSavedGroup | null | undefined) => g?.roles?.channels ?? [];
// The chat channel that belongs to a voice channel (as a call names it: '' is the group's own Call): the chat shown in the middle while in that call
export const chatUnder = (g: P2pSavedGroup | null | undefined, voice: string) => viewChatUnder(g?.roles, voice);
// The name of a channel as a call or a message names it ('' is the group's own Call or Chat); '' when it is gone
export const channelName = (g: P2pSavedGroup | null | undefined, kind: 'text' | 'voice', wire: string): string => viewChannel(g?.roles, wire, kind)?.name ?? '';
// What the chat on screen is called in its header: a channel's name; the group's own Chat has none until it is given one (then the group's name stands)
export const chatTitle = (g: P2pSavedGroup | null | undefined, wire: string): string => {
  const name = channelName(g, 'text', wire);
  return wire || name !== HOME_NAMES.text ? name : '';
};
// The voice channel a call goes to when none is named: the group's own Call while it is there, else the first voice channel that is left
export const mainVoice = (g: P2pSavedGroup | null | undefined): string => viewFallback(g?.roles, 'voice');
export const mayDo = (g: P2pSavedGroup, perm: GroupPerm): boolean => (g.roles ? g.roles.me.perms.includes(perm) : perm === 'invite');
// Whether I stand above this person (so I may act on them): the owner above all, then the highest role; nobody acts on the owner
export function above(g: P2pSavedGroup, key: string): boolean {
  const r = g.roles;
  if (!r?.owner || key === r.owner || r.me.rank === null) return false;
  const theirs = r.ranks[key];
  return theirs === undefined || r.me.rank < theirs;
}
// The roles a person holds, from the highest down (not the one everybody has)
export const rolesOfMember = (g: P2pSavedGroup, key: string): GroupRole[] =>
  (g.roles?.assign[key] ?? []).flatMap(id => g.roles!.roles.find(r => r.id === id) ?? []).sort((a, b) => a.pos - b.pos);
// What is shown under a person's name in this group: Owner (when they are), then their roles from the highest down
export const memberRoleChips = (g: P2pSavedGroup, key: string): { name: string; color?: string }[] => [
  ...(g.roles?.owner === key ? [{ name: 'Owner' }] : []),
  ...rolesOfMember(g, key).map(r => ({ name: r.name, color: r.color || undefined }))
];
// The colour of a person's highest role
export const memberColor = (g: P2pSavedGroup, key: string): string | undefined => rolesOfMember(g, key)[0]?.color;
// Whether the Roles window has anything for me: I can make or change roles, or the group has no owner yet (and I can take it)
export const canOpenRoles = (g: P2pSavedGroup): boolean => !!g.roles && (!g.roles.owner || g.roles.me.perms.includes('createRoles') || g.roles.me.perms.includes('editRoles'));
