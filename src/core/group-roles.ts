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
//
// Every entry is signed with its author's call key. What the group's rules are now is not stored: it is worked out from the entries in
// order of time (foldRoles), and an entry counts only when its author was allowed to make it at that point. Every computer that holds the same
// entries therefore reaches the same rules, in whatever order the entries arrived. Nothing here reads a clock or the network.
//
// A role is above another when its pos is lower. Nobody may act on a person whose highest role is as high as theirs or higher, nor change a role
// that is as high as their own, nor give a power they do not have themselves; the owner is above all of it. Everybody also has the role
// "everyone" (id below), which holds what every member may do, and sits under all others.
//
// A group that has no owner (made before roles) works as it always did: any member can invite; nobody can mute, deafen, kick or ban.
import { cleanCallKey, cleanMemberName, decodeJson } from './group-wire.ts';

export const PERMS = ['invite', 'muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles'] as const;
export type GroupPerm = typeof PERMS[number];
export const EVERYONE = 'everyone';
export const MAX_ROLES = 24;
export const MAX_ROLE_ENTRIES = 1500;
export const MAX_ROLE_NAME = 24;
// A moderation command (mute, deafen, remove from the call) is only taken while it is this fresh
export const MOD_WINDOW_MS = 5 * 60 * 1000;

export interface GroupRole { id: string; name: string; color: string; perms: GroupPerm[]; pos: number }

export type RoleBody =
  | { k: 'owner' }
  | { k: 'role'; role: string; name: string; color: string; perms: GroupPerm[]; pos: number }
  | { k: 'delRole'; role: string }
  | { k: 'assign'; who: string; roles: string[] }
  | { k: 'kick'; who: string }
  | { k: 'ban'; who: string; name: string }
  | { k: 'unban'; who: string };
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
export const cleanRoleId = (v: unknown): string => typeof v === 'string' && (ROLE_ID.test(v) || v === EVERYONE) ? v : '';
export const cleanPerms = (v: unknown): GroupPerm[] => Array.isArray(v) ? PERMS.filter(p => v.includes(p)) : [];
const cleanAt = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 8.64e15 ? Math.floor(v) : 0;
const cleanPos = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e9 ? v : null;

// What the author signs: a fixed layout, so every computer checks the same bytes
export function entryBytes(groupId: string, e: RoleUnsigned): Uint8Array {
  let rest: unknown[];
  switch (e.k) {
    case 'owner': rest = []; break;
    case 'role': rest = [e.role, e.name, e.color, e.perms, e.pos]; break;
    case 'delRole': rest = [e.role]; break;
    case 'assign': rest = [e.who, e.roles]; break;
    case 'kick': case 'unban': rest = [e.who]; break;
    case 'ban': rest = [e.who, e.name]; break;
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
      if (!Array.isArray(r.perms) || r.perms.length > PERMS.length || r.perms.some(p => !(PERMS as readonly unknown[]).includes(p))) return null;
      return { k: 'role', role, name: role === EVERYONE ? '' : name, color: r.color.toLowerCase(), perms: cleanPerms(r.perms), pos, ...head };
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
  // The entries that counted
  ok: Set<string>;
}

const everyoneRole = (): GroupRole => ({ id: EVERYONE, name: 'everyone', color: '#99aab5', perms: [], pos: Infinity });
export const emptyRoles = (): RolesState => ({ owner: '', roles: new Map([[EVERYONE, everyoneRole()]]), assign: new Map(), banned: new Map(), kicked: new Map(), ok: new Set() });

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
      st.roles.set(e.role, { id: e.role, name: e.name, color: e.color, perms: e.perms, pos: e.pos });
      return true;
    }
    case 'delRole': {
      const old = st.roles.get(e.role);
      if (!old || !me.has('editRoles') || !below(old.pos)) return false;
      st.roles.delete(e.role);
      for (const [k, list] of st.assign) { const rest = list.filter(x => x !== e.role); if (rest.length) st.assign.set(k, rest); else st.assign.delete(k); }
      return true;
    }
    case 'assign': {
      if (!me.has('editRoles') || e.who === st.owner || !isOwner && !(rankOf(st, e.who) > rank)) return false;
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
    case 'unban': {
      if (!me.has('ban') || !st.banned.has(e.who) || e.who === e.by) return false;
      st.banned.delete(e.who);
      return true;
    }
  }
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
}
const rankOut = (r: number): number | null => r === Infinity ? null : r === -Infinity ? -1e9 : r;

export function rolesView(st: RolesState, self: string): GroupRolesView {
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
    ranks
  };
}
