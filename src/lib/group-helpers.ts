// What the group windows show of people, in one place (the standard interface and Rooms use the same words)
import { p2p } from './p2p.svelte.ts';
import { offlineAvatar } from './offline-self.ts';
import type { P2pSavedGroup, P2pSavedGroupMember } from '../core/p2p-wire.ts';
import type { GroupPerm, GroupRole } from '../core/group-roles.ts';

export const groupInitials = (label: string): string => label.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';

// A member by the name I know them by: my name for a friend, else the name they gave
export const memberLabel = (m: P2pSavedGroupMember): string => (m.friend ? p2p.nameOf(m.friend) : '') || m.name || `${m.key.slice(0, 8)}…`;
// My own picture comes from this device (nobody sends it back to me); a friend's from what they sent me
export const memberPicture = (m: P2pSavedGroupMember): string | null => (m.self ? offlineAvatar() : m.friend ? p2p.avatarOf(m.friend) : null);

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
// The colour of a person's highest role
export const memberColor = (g: P2pSavedGroup, key: string): string | undefined => rolesOfMember(g, key)[0]?.color;
// Whether the Roles window has anything for me: I can make or change roles, or the group has no owner yet (and I can take it)
export const canOpenRoles = (g: P2pSavedGroup): boolean => !!g.roles && (!g.roles.owner || g.roles.me.perms.includes('createRoles') || g.roles.me.perms.includes('editRoles'));
