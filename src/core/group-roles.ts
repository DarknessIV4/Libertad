// Roles in a saved group: who may invite people, mute and deafen people in the call, kick, ban, make roles and change them.
//
// A group has no server and everybody in it holds its secret, so the rules can not be kept anywhere but on the members' own computers.
// They are kept as a log of signed entries that every member holds and passes on to every other (DOOR.roles in electron/group-hub.ts):
//
//   owner   the group's owner: whoever signed the earliest claim (the person who made the group does it when they make it; in a group that
//           was made before roles existed, the first person to open Roles does it). The owner may do everything and can not be touched.
//   role    makes or changes a role: its name, colour, what it may do, and its place in the order (pos: the lower, the higher the role)
//   delRole removes a role
//   assign  gives a person a set of roles
//   kick    removes a person from the group (they can be invited again)
//   ban     removes a person for good: nobody's computer lets them back in until an unban
//   unban   takes a ban back
//   orderChannels  puts the channels in an order (the whole list of their ids); it needs the power "editChannels" too
//   A chat channel can be made under a voice channel (parent): it is the chat shown in the middle while in that call
//   renameChannel / delChannel  change or remove a channel; they need the power "editChannels". A removed channel stays removed (its id is not made again)
//   channel adds a channel (a chat or a voice one) to the group; it needs the power "createChannels".
//   channelRules sets the rules of one channel (src/core/channel-rules.ts): private to some roles, what is allowed in it, the time between messages.
//   It needs the power "editChannels". The owner, and everyone who may edit channels, always see every channel and are not bound by its rules.
//   A chat made under a voice channel follows the rules of its voice channel (it has none of its own).
//   The group's own Call and Chat are channels like the others: they have ids of their own (HOME_VOICE, HOME_TEXT) that renameChannel, delChannel,
//   orderChannels and a chat's parent can name, and they need the same powers. On the wire and on disk their messages and calls still carry no
//   channel ('' as it always was), so nothing made before this changes. A group always keeps at least one voice channel and one chat channel.
//
// Every entry is signed with its author's call key. What the group's rules are now is not stored: it is worked out from the entries in
// order of time (foldRoles), and an entry counts only when its author was allowed to make it at that point. Every computer that holds the same
// entries therefore reaches the same rules, in whatever order the entries arrived. Nothing here reads a clock or the network.
//
// A role is above another when its pos is lower. Nobody may act on a person whose highest role is as high as theirs or higher, nor change a role
// that is as high as their own, nor give a power they do not have themselves; the owner is above all of it. Everybody also has the role
// "everyone" (id below), which holds what every member may do, and sits under all others.
//
// Mentions of roles: "@Role" (or "@everyone" / "@all", the role everybody has) in a message calls everybody who has the role. Whoever has the power
// "mentionRoles" may do it, and a role can also be set so that people standing below it may not (mentionable: off) or may (on) mention it; the ones
// who stand as high as the role, or higher, and the owner, always may. A mention of a person ("@Name") needs nothing.
//
// A group that has no owner (made before roles) works as it always did: any member can invite; nobody can mute, deafen, kick or ban.
import { cleanCallKey, cleanMemberName, decodeJson } from './group-wire.ts';
import { cleanDeny, cleanSlow, defaultRules, isDefaultRules, mayEnter, refusalOf, type ChannelRules, type MsgShape, type Refusal, type Standing } from './channel-rules.ts';
export type { ChannelRules } from './channel-rules.ts';

export const PERMS = ['invite', 'muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles', 'mentionRoles', 'createChannels', 'editChannels'] as const;
export type GroupPerm = typeof PERMS[number];
export const EVERYONE = 'everyone';
export const MAX_ROLES = 24;
export const MAX_ROLE_ENTRIES = 1500;
export const MAX_ROLE_NAME = 24;
export const MAX_CHANNELS = 32;
// The group's own Call and Chat: the ids they go by in the entries above (a message or a call in them carries no channel at all, '')
export const HOME_VOICE = '0000ca11';
export const HOME_TEXT = '0000c4a7';
export const HOME_NAMES = { voice: 'Call', text: 'Chat' } as const;
export const isHome = (id: string): boolean => id === HOME_VOICE || id === HOME_TEXT;
export const homeId = (kind: 'text' | 'voice'): string => (kind === 'voice' ? HOME_VOICE : HOME_TEXT);
// The channel a message or a call names ('' is the group's own), as the id the rules know it by
export const channelKey = (ch: string | undefined, kind: 'text' | 'voice'): string => ch || homeId(kind);
// The other way: the id the rules know a channel by, as a message or a call carries it
export const wireChannel = (id: string): string => (isHome(id) ? '' : id);
export const MAX_CHANNEL_NAME = 24;
// A moderation command (mute, deafen, remove from the call) is only taken while it is this fresh
export const MOD_WINDOW_MS = 5 * 60 * 1000;

// mentionable: people who stand below this role may mention it too (off: only the ones as high as it, or higher, may). Never set on "everyone".
export interface GroupRole { id: string; name: string; color: string; perms: GroupPerm[]; pos: number; mentionable: boolean }

export type RoleBody =
  | { k: 'owner' }
  | { k: 'role'; role: string; name: string; color: string; perms: GroupPerm[]; pos: number; mentionable?: boolean }
  | { k: 'delRole'; role: string }
  | { k: 'assign'; who: string; roles: string[] }
  | { k: 'kick'; who: string }
  | { k: 'ban'; who: string; name: string }
  | { k: 'unban'; who: string }
  | { k: 'channel'; id: string; name: string; kind: ChannelKind; parent?: string }
  | { k: 'orderChannels'; ids: string[] }
  | { k: 'renameChannel'; id: string; name: string }
  | { k: 'delChannel'; id: string }
  | { k: 'channelRules'; id: string; priv: boolean; roles: string[]; deny: ChannelRules['deny']; slow: number };
export type ChannelKind = 'text' | 'voice';
export const CHANNEL_KINDS: readonly ChannelKind[] = ['text', 'voice'];
// A channel of the group, apart from the always-there Call and Chat (whose id is '')
// parent: for a chat channel, the voice channel it belongs to (its chat, shown in the middle while in that call)
// home: the group's own Call or Chat (only in what the page is shown)
export interface GroupChannel { id: string; name: string; kind: ChannelKind; at: number; parent?: string; home?: true }
export type RoleUnsigned = RoleBody & { by: string; at: number };
export type RoleEntry = RoleUnsigned & { sig: string };
export type RoleKind = RoleBody['k'];

// The id of an entry: the start of its signature (a signature is made over the author, the time and the content, so it is unique)
export const entryId = (e: { sig: string }): string => e.sig.slice(0, 32);

const ROLE_ID = /^[0-9a-f]{8}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const SIG = /^[0-9a-f]{128}$/;
// eslint-disable-next-line no-control-regex
export const cleanRoleName = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_ROLE_NAME) : '';
// eslint-disable-next-line no-control-regex
export const cleanChannelName = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_CHANNEL_NAME) : '';
// A channel id is 8 hex characters, like a role's. '' is the group's own Call or Chat.
export const cleanChannelId = (v: unknown): string => typeof v === 'string' && ROLE_ID.test(v) ? v : '';
export const cleanRoleId = (v: unknown): string => typeof v === 'string' && (ROLE_ID.test(v) || v === EVERYONE) ? v : '';
export const cleanPerms = (v: unknown): GroupPerm[] => Array.isArray(v) ? PERMS.filter(p => v.includes(p)) : [];
const cleanAt = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 8.64e15 ? Math.floor(v) : 0;
// 1e9 included: the role everybody has is signed with it (a position nobody reads), and an entry with it was being refused when it came in off the wire or off the disk
const cleanPos = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e9 ? v : null;

// What the author signs: a fixed layout, so every computer checks the same bytes
export function entryBytes(groupId: string, e: RoleUnsigned): Uint8Array {
  let rest: unknown[];
  switch (e.k) {
    case 'owner': rest = []; break;
    // mentionable is part of what is signed only when it is on: the entries made before it existed (and the ones with it off) keep the bytes they were signed over
    case 'role': rest = [e.role, e.name, e.color, e.perms, e.pos, ...(e.mentionable ? [true] : [])]; break;
    case 'delRole': rest = [e.role]; break;
    case 'assign': rest = [e.who, e.roles]; break;
    case 'kick': case 'unban': rest = [e.who]; break;
    case 'ban': rest = [e.who, e.name]; break;
    case 'channel': rest = e.parent ? [e.id, e.name, e.kind, e.parent] : [e.id, e.name, e.kind]; break;
    case 'orderChannels': rest = [e.ids]; break;
    case 'renameChannel': rest = [e.id, e.name]; break;
    case 'delChannel': rest = [e.id]; break;
    case 'channelRules': rest = [e.id, e.priv, e.roles, e.deny, e.slow]; break;
  }
  return new TextEncoder().encode(`libertad/group/roles/v1\n${JSON.stringify([groupId, e.k, e.by, e.at, ...rest])}`);
}

// An entry from the wire or from disk, exactly as allowed: anything else is refused (null). The signature is not checked here (see verifyEntry).
export function parseEntry(o: unknown): RoleEntry | null {
  const r = o as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return null;
  const by = cleanCallKey(r.by), at = cleanAt(r.at);
  const sig = typeof r.sig === 'string' && SIG.test(r.sig) ? r.sig : '';
  if (!by || !at || !sig) return null;
  const head = { by, at, sig };
  switch (r.k) {
    case 'owner': return { k: 'owner', ...head };
    case 'role': {
      const role = cleanRoleId(r.role), name = cleanRoleName(r.name), pos = cleanPos(r.pos);
      if (!role || pos === null || typeof r.color !== 'string' || !COLOR.test(r.color)) return null;
      if (role !== EVERYONE && !name) return null;
      if (r.mentionable !== undefined && typeof r.mentionable !== 'boolean') return null;
      if (!Array.isArray(r.perms) || r.perms.length > PERMS.length || r.perms.some(p => !(PERMS as readonly unknown[]).includes(p))) return null;
      return { k: 'role', role, name: role === EVERYONE ? '' : name, color: r.color.toLowerCase(), perms: cleanPerms(r.perms), pos, ...(role !== EVERYONE && r.mentionable === true ? { mentionable: true } : {}), ...head };
    }
    case 'delRole': { const role = cleanRoleId(r.role); return role && role !== EVERYONE ? { k: 'delRole', role, ...head } : null; }
    case 'assign': {
      const who = cleanCallKey(r.who);
      if (!who || !Array.isArray(r.roles) || r.roles.length > MAX_ROLES) return null;
      const roles = [...new Set(r.roles.map(cleanRoleId))];
      if (roles.some(x => !x || x === EVERYONE)) return null;
      return { k: 'assign', who, roles, ...head };
    }
    case 'kick': case 'unban': { const who = cleanCallKey(r.who); return who ? { k: r.k, who, ...head } : null; }
    case 'ban': { const who = cleanCallKey(r.who); return who ? { k: 'ban', who, name: cleanMemberName(r.name), ...head } : null; }
    case 'orderChannels': {
      if (!Array.isArray(r.ids) || r.ids.length > MAX_CHANNELS + 2) return null;
      const ids = r.ids.map(cleanChannelId);
      return ids.every(Boolean) && new Set(ids).size === ids.length ? { k: 'orderChannels', ids, ...head } : null;
    }
    case 'renameChannel': { const id = cleanChannelId(r.id), name = cleanChannelName(r.name); return id && name ? { k: 'renameChannel', id, name, ...head } : null; }
    case 'delChannel': { const id = cleanChannelId(r.id); return id ? { k: 'delChannel', id, ...head } : null; }
    case 'channelRules': {
      const id = cleanChannelId(r.id), slow = cleanSlow(r.slow);
      if (!id || slow === null || typeof r.priv !== 'boolean') return null;
      if (!Array.isArray(r.roles) || r.roles.length > MAX_ROLES + 1) return null;
      const roles = r.roles.map(cleanRoleId);
      if (!roles.every(Boolean) || new Set(roles).size !== roles.length) return null;
      if (!Array.isArray(r.deny)) return null;
      const deny = cleanDeny(r.deny);
      // Only what is known, each once: anything else is refused, not tidied up behind the signature
      if (deny.length !== r.deny.length) return null;
      return { k: 'channelRules', id, priv: r.priv, roles, deny, slow, ...head };
    }
    case 'channel': {
      const id = cleanChannelId(r.id), name = cleanChannelName(r.name);
      const parent = r.parent === undefined ? '' : cleanChannelId(r.parent);
      if (r.parent !== undefined && !parent) return null;
      // The group's own Call and Chat are there from the start: nobody makes a channel with their ids
      if (isHome(id)) return null;
      return id && name && (CHANNEL_KINDS as readonly unknown[]).includes(r.kind) ? { k: 'channel', id, name, kind: r.kind as ChannelKind, ...(parent && { parent }), ...head } : null;
    }
  }
  return null;
}

export const verifyEntry = (groupId: string, e: RoleEntry, verify: (key: string, bytes: Uint8Array, sig: string) => boolean): boolean => {
  const { sig, ...rest } = e;
  return verify(e.by, entryBytes(groupId, rest as RoleUnsigned), sig);
};

export function signEntry(groupId: string, body: RoleBody, by: string, at: number, sign: (bytes: Uint8Array) => string): RoleEntry {
  const base: RoleUnsigned = { ...body, by, at };
  return { ...base, sig: sign(entryBytes(groupId, base)) };
}

// ─── What the entries add up to ───────────────────────────────────────────────

export interface RolesState {
  // Call key of the owner; '' when the group has none
  owner: string;
  // The roles by id (the "everyone" role always exists)
  roles: Map<string, GroupRole>;
  assign: Map<string, string[]>;
  banned: Map<string, { at: number; name: string }>;
  // When each person was last kicked (a ban counts as a kick)
  kicked: Map<string, number>;
  // The channels made, by id
  channels: Map<string, GroupChannel>;
  // The channels that were removed (their messages are not taken any more, and the id is not used again)
  goneChannels: Set<string>;
  // The order the channels were last put in (ids, the group's own Call and Chat among them; channels not in it come after, in the order they were made)
  order: string[];
  // The names the group's own Call and Chat were given (by their ids); one that was never renamed is not in it. A removed one is in goneChannels.
  homeNames: Map<string, string>;
  // The rules of the channels that have any (a channel with none is not in it), by the id of the channel they belong to (a voice channel's cover its chat too: see rulesKey)
  rules: Map<string, ChannelRules>;
  // The entries that counted
  ok: Set<string>;
}

const everyoneRole = (): GroupRole => ({ id: EVERYONE, name: 'everyone', color: '#99aab5', perms: [], pos: Infinity, mentionable: false });
export const emptyRoles = (): RolesState => ({ owner: '', roles: new Map([[EVERYONE, everyoneRole()]]), assign: new Map(), banned: new Map(), kicked: new Map(), channels: new Map(), goneChannels: new Set(), order: [], homeNames: new Map(), rules: new Map(), ok: new Set() });

// The group's own Call or Chat, while it is there
export const homeAlive = (st: RolesState, id: string): boolean => isHome(id) && !st.goneChannels.has(id);
// A channel that is there (the group's own Call and Chat included): its kind
export function kindOf(st: RolesState, id: string): ChannelKind | null {
  if (isHome(id)) return homeAlive(st, id) ? (id === HOME_VOICE ? 'voice' : 'text') : null;
  return st.channels.get(id)?.kind ?? null;
}
// How many channels of this kind are there, the group's own included (a chat made for a voice channel counts: it can be written in as well)
export const standing = (st: RolesState, kind: ChannelKind): number =>
  (homeAlive(st, homeId(kind)) ? 1 : 0) + [...st.channels.values()].filter(c => c.kind === kind).length;

// ─── The rules of a channel (src/core/channel-rules.ts) ───────────────────────

// The voice channel a chat channel hangs under, while that channel is there ('' for any other channel)
export const parentOf = (st: RolesState, id: string): string => {
  const p = st.channels.get(id)?.parent;
  return p && kindOf(st, p) === 'voice' ? p : '';
};
// The channel whose rules govern this one: a chat under a voice channel follows it, any other channel stands on its own
export const rulesKey = (st: RolesState, id: string): string => parentOf(st, id) || id;
export const rulesOf = (st: RolesState, id: string): ChannelRules => st.rules.get(rulesKey(st, id)) ?? defaultRules();

// The owner, and whoever may edit channels: they see every channel and the rules of a channel do not bind them (a group with no owner has no rules at all)
export const managesChannels = (st: RolesState, key: string): boolean => !!st.owner && (key === st.owner || can(st, key, 'editChannels'));

// Where this person stands in this channel (the rules that govern it, whether they manage channels, the roles they hold)
export const standingIn = (st: RolesState, key: string, id: string): Standing => ({ rules: rulesOf(st, id), manager: managesChannels(st, key), held: st.assign.get(key) ?? [] });
// May this person see this channel (and, for a voice channel, join its call)?
export const mayEnterChannel = (st: RolesState, key: string, id: string): boolean => { const s = standingIn(st, key, id); return mayEnter(s.rules, s.manager, s.held); };

// Why a message of this person may not be in its channel (null: it may). The channel is the one the message names ('' is the group's own Chat).
// prevAt: when this person last wrote in this channel before it (for slow mode)
export function messageRefusal(st: RolesState, m: MsgShape & { author: string; at: number; ch?: string }, opts: { edit?: boolean; prevAt?: number | null } = {}): Refusal | null {
  if (!st.owner) return null;
  const id = channelKey(m.ch, 'text');
  if (kindOf(st, id) === null) return null;
  return refusalOf(standingIn(st, m.author, id), m, opts);
}

// What a person may do. The owner may do everything; in a group with no owner only the old rule stands (any member can invite).
export function permsOf(st: RolesState, key: string): Set<GroupPerm> {
  if (!st.owner) return new Set<GroupPerm>(['invite']);
  if (key === st.owner) return new Set(PERMS);
  const out = new Set<GroupPerm>(st.roles.get(EVERYONE)?.perms ?? []);
  for (const id of st.assign.get(key) ?? []) for (const p of st.roles.get(id)?.perms ?? []) out.add(p);
  return out;
}
export const can = (st: RolesState, key: string, perm: GroupPerm): boolean => permsOf(st, key).has(perm);

// How high a person stands: the owner above everything, then the position of their highest role; people with no role at all are the lowest (Infinity)
export function rankOf(st: RolesState, key: string): number {
  if (st.owner && key === st.owner) return -Infinity;
  let best = Infinity;
  for (const id of st.assign.get(key) ?? []) { const r = st.roles.get(id); if (r && r.pos < best) best = r.pos; }
  return best;
}
// A is above B: A may act on B
export const outranks = (st: RolesState, a: string, b: string): boolean => !!st.owner && a !== b && b !== st.owner && rankOf(st, a) < rankOf(st, b);

const subset = (a: Iterable<GroupPerm>, of: Set<GroupPerm>): boolean => { for (const p of a) if (!of.has(p)) return false; return true; };

const byOrder = (a: RoleEntry, b: RoleEntry): number => a.at - b.at || (entryId(a) < entryId(b) ? -1 : entryId(a) > entryId(b) ? 1 : 0);

// Who the owner is can not be worked out from the entries: a claim is only a signed word, and anybody who holds the group's secret can sign one with any
// time on it. Each computer pins the owner when it learns it from a source it has reason to trust (it made the group; the member who let it in said
// so; or, in a group that has none, the first claim it saw) and only a pinned owner counts. A claim that comes later changes nothing.
export function pickOwner(entries: readonly RoleEntry[]): string {
  let first: RoleEntry | null = null;
  for (const e of entries) if (e.k === 'owner' && (!first || e.at < first.at || (e.at === first.at && e.by < first.by))) first = e;
  return first?.by ?? '';
}

// The rules the entries add up to, with this owner. Entries must have been checked (signature) before: this decides only whether the author
// was allowed to make each one when it was made.
export function foldRoles(entries: readonly RoleEntry[], owner: string): RolesState {
  const st = emptyRoles();
  if (!owner) return st;
  st.owner = owner;
  for (const e of [...entries].sort(byOrder)) {
    if (st.ok.has(entryId(e))) continue;
    if (e.k === 'owner') { if (e.by === owner) st.ok.add(entryId(e)); continue; }
    if (apply(st, e)) st.ok.add(entryId(e));
  }
  return st;
}

function apply(st: RolesState, e: RoleEntry): boolean {
  const me = permsOf(st, e.by);
  const rank = rankOf(st, e.by);
  const isOwner = e.by === st.owner;
  const below = (pos: number): boolean => isOwner || pos > rank;
  switch (e.k) {
    case 'owner': return false;
    case 'role': {
      const old = st.roles.get(e.role);
      if (e.role === EVERYONE) {
        if (!me.has('editRoles')) return false;
        if (!subset(e.perms.filter(p => !old!.perms.includes(p)), me)) return false;
        st.roles.set(EVERYONE, { ...old!, perms: e.perms });
        return true;
      }
      if (!old) {
        if (!me.has('createRoles') || st.roles.size - 1 >= MAX_ROLES || !below(e.pos) || !subset(e.perms, me)) return false;
      } else if (!me.has('editRoles') || !below(old.pos) || !below(e.pos) || !subset(e.perms.filter(p => !old.perms.includes(p)), me)) return false;
      st.roles.set(e.role, { id: e.role, name: e.name, color: e.color, perms: e.perms, pos: e.pos, mentionable: e.mentionable === true });
      return true;
    }
    case 'delRole': {
      const old = st.roles.get(e.role);
      if (!old || !me.has('editRoles') || !below(old.pos)) return false;
      st.roles.delete(e.role);
      for (const [k, list] of st.assign) { const rest = list.filter(x => x !== e.role); if (rest.length) st.assign.set(k, rest); else st.assign.delete(k); }
      // A channel that was for this role among others is for the rest; one that was for it alone stays private, for the people who manage channels
      for (const [k, r] of st.rules) if (r.roles.includes(e.role)) st.rules.set(k, { ...r, roles: r.roles.filter(x => x !== e.role) });
      return true;
    }
    case 'assign': {
      // Nobody touches the owner's roles but the owner: giving themselves a role changes none of their powers (they have them all and stand above everyone)
      if (!me.has('editRoles') || (e.who === st.owner && !isOwner) || !isOwner && !(rankOf(st, e.who) > rank)) return false;
      const was = st.assign.get(e.who) ?? [];
      // Every role that is given or taken has to be one the author is above, and has to exist
      for (const id of e.roles) if (!st.roles.has(id)) return false;
      const changed = [...e.roles.filter(x => !was.includes(x)), ...was.filter(x => !e.roles.includes(x))];
      for (const id of changed) { const r = st.roles.get(id); if (r && !below(r.pos)) return false; }
      if (e.roles.length) st.assign.set(e.who, e.roles); else st.assign.delete(e.who);
      return true;
    }
    case 'kick': case 'ban': {
      if (!me.has(e.k) || !outranks(st, e.by, e.who)) return false;
      st.kicked.set(e.who, e.at);
      if (e.k === 'ban') st.banned.set(e.who, { at: e.at, name: e.name });
      return true;
    }
    case 'channel': {
      if (!me.has('createChannels') || st.channels.has(e.id) || st.goneChannels.has(e.id) || st.channels.size >= MAX_CHANNELS) return false;
      // Under a voice channel: only a chat channel, only one for each voice channel
      if (isHome(e.id)) return false;
      if (e.parent && (e.kind !== 'text' || kindOf(st, e.parent) !== 'voice' || [...st.channels.values()].some(c => c.parent === e.parent))) return false;
      st.channels.set(e.id, { id: e.id, name: e.name, kind: e.kind, at: e.at, ...(e.parent && { parent: e.parent }) });
      return true;
    }
    case 'orderChannels': {
      if (!me.has('editChannels')) return false;
      // Only channels that are there count (ids of removed ones, or unknown, are left out), each once
      st.order = [...new Set(e.ids)].filter(id => kindOf(st, id) !== null);
      return true;
    }
    case 'renameChannel': {
      if (isHome(e.id)) {
        if (!homeAlive(st, e.id) || !me.has('editChannels')) return false;
        st.homeNames.set(e.id, e.name);
        return true;
      }
      const old = st.channels.get(e.id);
      if (!old || !me.has('editChannels')) return false;
      st.channels.set(e.id, { ...old, name: e.name });
      return true;
    }
    case 'delChannel': {
      const kind = kindOf(st, e.id);
      if (!kind || !me.has('editChannels')) return false;
      // The last channel of a kind stays
      if (standing(st, kind) < 2) return false;
      // A chat under a voice channel that goes stays, as a chat channel of its own, and keeps the rules it had (a private call's chat does not open up to everybody)
      const orphan = (k: string, c: GroupChannel) => {
        st.channels.set(k, { id: c.id, name: c.name, kind: c.kind, at: c.at });
        const had = st.rules.get(e.id);
        if (had) st.rules.set(k, { ...had, roles: [...had.roles], deny: [...had.deny] });
      };
      if (isHome(e.id)) {
        st.homeNames.delete(e.id);
        st.goneChannels.add(e.id);
        st.order = st.order.filter(x => x !== e.id);
        for (const [k, c] of [...st.channels]) if (c.parent === e.id) orphan(k, c);
        st.rules.delete(e.id);
        return true;
      }
      st.channels.delete(e.id);
      st.goneChannels.add(e.id);
      for (const [k, c] of [...st.channels]) if (c.parent === e.id) orphan(k, c);
      st.rules.delete(e.id);
      return true;
    }
    case 'channelRules': {
      // A channel that is there, and not a chat that follows its voice channel; and only roles that exist
      if (!me.has('editChannels') || kindOf(st, e.id) === null || parentOf(st, e.id)) return false;
      if (e.roles.some(r => !st.roles.has(r))) return false;
      const next: ChannelRules = { private: e.priv, roles: [...e.roles], deny: [...e.deny], slow: e.slow };
      if (isDefaultRules(next)) st.rules.delete(e.id); else st.rules.set(e.id, next);
      return true;
    }
    case 'unban': {
      if (!me.has('ban') || !st.banned.has(e.who) || e.who === e.by) return false;
      st.banned.delete(e.who);
      return true;
    }
  }
}

// ─── The channel list, for the page ───────────────────────────────────────────

// The same list the page draws, with the group's own Call and Chat among the others. Pure (no imports of the page), so the stores can use it.
// The channels that stand on their own, of one kind, in the order shown; a chat under a voice channel is not among them (see chatOf).
export function viewRows(v: GroupRolesView | undefined, kind: ChannelKind): GroupChannel[] {
  const home = v ? v.home[kind] : { name: HOME_NAMES[kind], gone: false, hidden: false };
  const own: GroupChannel[] = home.gone || home.hidden ? [] : [{ id: homeId(kind), name: home.name, kind, at: 0, home: true }];
  const rows = [...own, ...(v?.channels ?? []).filter(c => c.kind === kind && !c.parent)];
  const at = (id: string): number => { const i = v?.order.indexOf(id) ?? -1; return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  return rows.sort((a, b) => at(a.id) - at(b.id));
}
// All the channels that stand on their own, voice and chat together, in the order they are shown (they can be put in any order among each other)
export function viewAllRows(v: GroupRolesView | undefined): GroupChannel[] {
  const at = (id: string): number => { const i = v?.order.indexOf(id) ?? -1; return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  return [...viewRows(v, 'voice'), ...viewRows(v, 'text')].sort((a, b) => at(a.id) - at(b.id));
}
// A channel by the id the page holds it by: how a message or a call names it ('' is the group's own Call or Chat)
export const viewChannel = (v: GroupRolesView | undefined, wire: string, kind: ChannelKind): GroupChannel | undefined =>
  wire ? v?.channels.find(c => c.id === wire && c.kind === kind) : viewRows(v, kind).find(c => c.home);
// The channel to take when the one asked for is gone: '' (the group's own) while it is there, else the first one shown
// (a chat made for a voice channel is taken when nothing else of the kind is left)
export const viewFallback = (v: GroupRolesView | undefined, kind: ChannelKind): string => {
  const rows = viewRows(v, kind);
  if (rows.some(c => c.home)) return '';
  return wireChannel(rows[0]?.id ?? v?.channels.find(c => c.kind === kind)?.id ?? '');
};
// The chat that belongs to a voice channel (the voice channel as a message or a call names it)
export const viewChatUnder = (v: GroupRolesView | undefined, voiceWire: string): GroupChannel | undefined =>
  v?.channels.find(c => c.kind === 'text' && c.parent === channelKey(voiceWire, 'voice'));

// ─── The rules of a channel, as the page holds them ───────────────────────────

// The id of the channel whose rules govern this one (a chat under a voice channel follows the voice channel)
export function viewRulesKey(v: GroupRolesView | undefined, id: string): string {
  const parent = v?.channels.find(c => c.id === id)?.parent;
  return parent && (isHome(parent) ? !v!.home.voice.gone : v!.channels.some(c => c.id === parent && c.kind === 'voice')) ? parent : id;
}
export const viewRules = (v: GroupRolesView | undefined, id: string): ChannelRules => v?.rules[viewRulesKey(v, id)] ?? defaultRules();
// Does this person own the group or may edit channels (the rules of a channel do not bind them)?
export const viewManages = (v: GroupRolesView | undefined, key: string): boolean => !!v?.owner && (key === v.owner || viewPerms(v, key).has('editChannels'));
// Why a message of this person may not go into its channel (null: it may). The channel is as a message names it ('' is the group's own Chat).
export function viewRefusal(v: GroupRolesView | undefined, key: string, m: MsgShape & { at: number; ch?: string }, opts: { edit?: boolean; prevAt?: number | null } = {}): Refusal | null {
  if (!v?.owner) return null;
  const rules = viewRules(v, channelKey(m.ch, 'text'));
  return refusalOf({ rules, manager: viewManages(v, key), held: v.assign[key] ?? [] }, m, opts);
}

// ─── Mentions ─────────────────────────────────────────────────────────────────

// May this person mention this role in a message (the role "everyone" is what "@everyone" and "@all" call)? A group with no owner has no roles:
// there everybody may call everybody, as on a server. Otherwise the power "mentionRoles" is needed, and for a role other than "everyone" either
// the role is mentionable, or the person stands as high as the role (holds it, or a higher one) or is the owner.
export function mayMentionRole(st: RolesState, by: string, role: string): boolean {
  if (!st.owner) return role === EVERYONE;
  if (by === st.owner) return st.roles.has(role);
  const r = st.roles.get(role);
  if (!r || !can(st, by, 'mentionRoles')) return false;
  return role === EVERYONE || r.mentionable || rankOf(st, by) <= r.pos;
}

// The same, from what the page holds (GroupRolesView)
export function viewPerms(v: GroupRolesView, key: string): Set<GroupPerm> {
  if (!v.owner) return new Set<GroupPerm>(['invite']);
  if (key === v.owner) return new Set(PERMS);
  const out = new Set<GroupPerm>(v.roles.find(r => r.id === EVERYONE)?.perms ?? []);
  for (const id of v.assign[key] ?? []) for (const p of v.roles.find(r => r.id === id)?.perms ?? []) out.add(p);
  return out;
}
export function viewRank(v: GroupRolesView, key: string): number {
  if (v.owner && key === v.owner) return -Infinity;
  let best = Infinity;
  for (const id of v.assign[key] ?? []) { const r = v.roles.find(x => x.id === id); if (r && r.pos < best) best = r.pos; }
  return best;
}
export function mayMentionRoleView(v: GroupRolesView | undefined, by: string, role: string): boolean {
  if (!v || !v.owner) return role === EVERYONE;
  if (by === v.owner) return v.roles.some(r => r.id === role);
  const r = v.roles.find(x => x.id === role);
  if (!r || !viewPerms(v, by).has('mentionRoles')) return false;
  return role === EVERYONE || r.mentionable || viewRank(v, by) <= r.pos;
}

// ─── Entries held, and what a new one would do ────────────────────────────────

// Adds entries (already checked) to the held ones; the entries that were not held yet, and whether anything was added
export function addEntries(held: RoleEntry[], incoming: readonly RoleEntry[]): { list: RoleEntry[]; fresh: RoleEntry[] } {
  const have = new Set(held.map(entryId));
  const fresh: RoleEntry[] = [];
  for (const e of incoming) {
    if (have.has(entryId(e)) || held.length + fresh.length >= MAX_ROLE_ENTRIES) continue;
    have.add(entryId(e));
    fresh.push(e);
  }
  return { list: fresh.length ? [...held, ...fresh] : held, fresh };
}

// Would this entry count, added to what is held?
export const wouldCount = (held: readonly RoleEntry[], e: RoleEntry, owner: string): boolean => foldRoles([...held, e], owner).ok.has(entryId(e));

// An entry that is old by the time it reaches a computer that holds newer ones (it was made before something this computer already knows) is only
// taken when its author could make it NOW (the owner always can). Otherwise somebody who lost a power could sign new entries dated from before they
// lost it. A computer that holds nothing yet takes the history as it comes.
export const STALE_MS = 10 * 60 * 1000;
export function lateOk(held: readonly RoleEntry[], e: RoleEntry, owner: string): boolean {
  const head = held.reduce((m, x) => Math.max(m, x.at), 0);
  if (e.k === 'owner' || e.by === owner || e.at >= head - STALE_MS) return true;
  return foldRoles([...held, { ...e, at: head + 1 }], owner).ok.has(entryId(e));
}

// A new role goes under all the others
export const nextPos = (st: RolesState): number => { let m = 0; for (const r of st.roles.values()) if (r.id !== EVERYONE && r.pos > m) m = r.pos; return m + 1; };

// ─── Moderation commands in a call ────────────────────────────────────────────

export type ModOp = 'mute' | 'unmute' | 'deafen' | 'undeafen' | 'kickCall';
export const MOD_OPS: readonly ModOp[] = ['mute', 'unmute', 'deafen', 'undeafen', 'kickCall'];
export interface ModCmd { op: ModOp; by: string; target: string; at: number; sig: string }
export const modBytes = (groupId: string, c: Omit<ModCmd, 'sig'>): Uint8Array =>
  new TextEncoder().encode(`libertad/group/mod/v1\n${JSON.stringify([groupId, c.op, c.by, c.target, c.at])}`);
export function parseMod(payload: Uint8Array): ModCmd | null {
  const o = decodeJson(payload);
  const by = cleanCallKey(o?.by), target = cleanCallKey(o?.target), at = cleanAt(o?.at);
  const sig = typeof o?.sig === 'string' && SIG.test(o.sig) ? o.sig : '';
  const op = (MOD_OPS as readonly unknown[]).includes(o?.op) ? (o!.op as ModOp) : null;
  return op && by && target && at && sig ? { op, by, target, at, sig } : null;
}
// May this person do this to that one, going by the rules held
export const modAllowed = (st: RolesState, by: string, target: string, op: ModOp): boolean =>
  can(st, by, op === 'kickCall' ? 'kick' : 'muteDeafen') && outranks(st, by, target);

// ─── For the page ─────────────────────────────────────────────────────────────

export interface GroupRolesView {
  owner: string;
  // The roles from the highest to the lowest, "everyone" last
  roles: GroupRole[];
  assign: Record<string, string[]>;
  banned: { key: string; name: string; at: number }[];
  // What I may do, and how high I stand (null: no role at all; the owner is -1e9)
  me: { owner: boolean; perms: GroupPerm[]; rank: number | null };
  // How high each person stands (null: no role at all), for the people whose rank is not null
  ranks: Record<string, number>;
  // The channels made, in the order they were made (not the group's own Call and Chat: see home)
  channels: GroupChannel[];
  // The group's own Call and Chat: the name each goes by now, whether it was removed, and whether it is private to roles I do not hold (then it is left out of every list)
  home: { voice: { name: string; gone: boolean; hidden: boolean }; text: { name: string; gone: boolean; hidden: boolean } };
  // The rules of the channels I can see that have any (a voice channel's cover its chat too: see viewRules)
  rules: Record<string, ChannelRules>;
  // Every channel that is there, the group's own Call and Chat among them, in the order they are shown (ids)
  order: string[];
}
const rankOut = (r: number): number | null => r === Infinity ? null : r === -Infinity ? -1e9 : r;

// Where a channel stands in the last order that was set (channels that are not in it come after)
const rankCh = (st: RolesState, c: GroupChannel): number => { const i = st.order.indexOf(c.id); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };

// Where the group's own Call and Chat stand when no order was ever set: before the channels people made (a Call, then a Chat)
// Never put in an order: the voice channels, then the chat channels (the group's own first in each); once an order was set, the channels made
// after it come at the end in the order they were made
const rankAny = (st: RolesState, id: string): number => {
  const i = st.order.indexOf(id);
  if (i >= 0) return i;
  const text = id === HOME_TEXT || st.channels.get(id)?.kind === 'text';
  if (!st.order.length) return (text ? 2e6 : 1e6) + (isHome(id) ? -1 : 0);
  return isHome(id) ? -2 + (id === HOME_TEXT ? 1 : 0) : Number.MAX_SAFE_INTEGER;
};

export function rolesView(st: RolesState, self: string): GroupRolesView {
  // A channel private to roles I do not hold is not in what the page gets at all
  const seen = (id: string): boolean => mayEnterChannel(st, self, id);
  const custom = [...st.roles.values()].filter(r => r.id !== EVERYONE).sort((a, b) => a.pos - b.pos);
  const ranks: Record<string, number> = {};
  for (const key of st.assign.keys()) { const r = rankOf(st, key); if (r !== Infinity) ranks[key] = r; }
  if (st.owner) ranks[st.owner] = -1e9;
  return {
    owner: st.owner,
    roles: [...custom, { ...st.roles.get(EVERYONE)!, pos: 1e9 }],
    assign: Object.fromEntries(st.assign),
    banned: [...st.banned].map(([key, b]) => ({ key, ...b })).sort((a, b) => b.at - a.at),
    me: { owner: !!st.owner && st.owner === self, perms: [...permsOf(st, self)], rank: rankOut(rankOf(st, self)) },
    ranks,
    channels: [...st.channels.values()].filter(c => seen(c.id)).sort((a, b) => rankCh(st, a) - rankCh(st, b) || a.at - b.at || (a.id < b.id ? -1 : 1)),
    home: {
      voice: { name: st.homeNames.get(HOME_VOICE) || HOME_NAMES.voice, gone: st.goneChannels.has(HOME_VOICE), hidden: homeAlive(st, HOME_VOICE) && !seen(HOME_VOICE) },
      text: { name: st.homeNames.get(HOME_TEXT) || HOME_NAMES.text, gone: st.goneChannels.has(HOME_TEXT), hidden: homeAlive(st, HOME_TEXT) && !seen(HOME_TEXT) }
    },
    rules: Object.fromEntries([...st.rules].filter(([id]) => seen(id)).map(([id, r]) => [id, { private: r.private, roles: [...r.roles], deny: [...r.deny], slow: r.slow }])),
    order: [...[HOME_VOICE, HOME_TEXT].filter(id => homeAlive(st, id)), ...st.channels.keys()].filter(seen)
      .sort((a, b) => rankAny(st, a) - rankAny(st, b) || ((st.channels.get(a)?.at ?? 0) - (st.channels.get(b)?.at ?? 0)) || (a < b ? -1 : 1))
  };
}
