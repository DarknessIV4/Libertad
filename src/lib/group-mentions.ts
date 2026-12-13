// Mentions in a saved group's chat. Like on a server they are plain text in the message, so nothing travels but the text itself:
//   @Name                 one person (the name they have in the group, or the name the writer gave them)
//   @everyone, @all       everybody (the role every member has)
//   @Role                 everybody who has that role
// Whether a mention of a role counts is decided by the group's rules, from the point of view of whoever wrote it (see mayMentionRoleView in
// src/core/group-roles.ts): a mention the writer was not allowed to make is shown as plain text and calls nobody. Every app reaches the same
// answer, because every app holds the same rules. A mention of a person needs no permission.
import { EVERYONE, mayMentionRoleView, type GroupRolesView } from '../core/group-roles.ts';

export const MENTION_ALL = ['all', 'everyone'];

export interface MentionPerson { key: string; names: string[] }
export interface MentionContext {
  // The members, with every name they are called by (their own name, and the name I gave them)
  people: MentionPerson[];
  roles: GroupRolesView | undefined;
}

export type MentionSeg =
  | { t: 'text'; s: string }
  | { t: 'link'; s: string }
  | { t: 'person'; s: string; keys: string[] }
  | { t: 'role'; s: string; role: string; color: string };

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lower = (s: string) => s.trim().toLowerCase();

// The custom roles (everyone is called by @everyone and @all, never by its own name)
const customRoles = (ctx: MentionContext) => (ctx.roles?.roles ?? []).filter(r => r.id !== EVERYONE && r.name.trim());

interface Scan { segs: MentionSeg[]; denied: string[] }

// The message split into text, links and mentions, for the one who wrote it; and the roles they mentioned without being allowed
function scan(text: string, author: string, ctx: MentionContext): Scan {
  const out: Scan = { segs: [], denied: [] };
  const parts = text.split(URL_RE);
  const roles = customRoles(ctx);
  const names = [...new Set([...MENTION_ALL, ...roles.map(r => lower(r.name)), ...ctx.people.flatMap(p => p.names.map(lower)).filter(Boolean)])]
    .sort((a, b) => b.length - a.length);
  const re = names.length ? new RegExp(`(?<![\\p{L}\\p{N}_])@(${names.map(escapeRe).join('|')})(?![\\p{L}\\p{N}_])`, 'giu') : null;
  const everyoneColor = ctx.roles?.roles.find(r => r.id === EVERYONE)?.color ?? '#99aab5';
  parts.forEach((piece, i) => {
    if (!piece) return;
    if (i % 2 === 1) { out.segs.push({ t: 'link', s: piece }); return; }
    if (!re || !piece.includes('@')) { out.segs.push({ t: 'text', s: piece }); return; }
    let last = 0;
    re.lastIndex = 0;
    for (let m = re.exec(piece); m; m = re.exec(piece)) {
      const name = lower(m[1]);
      let seg: MentionSeg | null = null;
      if (MENTION_ALL.includes(name)) {
        if (mayMentionRoleView(ctx.roles, author, EVERYONE)) seg = { t: 'role', s: m[0], role: EVERYONE, color: everyoneColor };
        else out.denied.push(m[0]);
      } else {
        const role = roles.find(r => lower(r.name) === name);
        if (role && mayMentionRoleView(ctx.roles, author, role.id)) seg = { t: 'role', s: m[0], role: role.id, color: role.color };
        const keys = ctx.people.filter(p => p.names.some(n => lower(n) === name)).map(p => p.key);
        if (!seg && keys.length) seg = { t: 'person', s: m[0], keys };
        else if (!seg && role) out.denied.push(m[0]);
      }
      if (!seg) continue;
      if (m.index > last) out.segs.push({ t: 'text', s: piece.slice(last, m.index) });
      out.segs.push(seg);
      last = m.index + m[0].length;
    }
    if (last < piece.length) out.segs.push({ t: 'text', s: piece.slice(last) });
  });
  return out;
}

export const segments = (text: string, author: string, ctx: MentionContext): MentionSeg[] => scan(text, author, ctx).segs;

// The mentions in this text that its writer was not allowed to make (what the writer is told before sending)
export const deniedMentions = (text: string, author: string, ctx: MentionContext): string[] => scan(text, author, ctx).denied;

// Does a message written by `author` call me: by my name, by a role I have, or by everyone?
export function mentionsMe(text: string, author: string, ctx: MentionContext, me: string): boolean {
  if (!text.includes('@') || author === me) return false;
  const mine = new Set(ctx.roles?.assign[me] ?? []);
  return scan(text, author, ctx).segs.some(s => s.t === 'person' ? s.keys.includes(me) : s.t === 'role' && (s.role === EVERYONE || mine.has(s.role)));
}

// The light a message that calls me gets. null: it does not call me. '' : it calls me by my name (the usual light). A colour: it calls me only
// through a role (or everyone), and that role's colour is the light; when several roles call me, the highest one's colour.
export function mentionColor(text: string, author: string, ctx: MentionContext, me: string): string | null {
  if (!text.includes('@') || author === me) return null;
  const mine = new Set(ctx.roles?.assign[me] ?? []);
  let direct = false;
  let best: { pos: number; color: string } | null = null;
  for (const s of scan(text, author, ctx).segs) {
    if (s.t === 'person') { if (s.keys.includes(me)) direct = true; continue; }
    if (s.t !== 'role' || !(s.role === EVERYONE || mine.has(s.role))) continue;
    const pos = s.role === EVERYONE ? Infinity : ctx.roles?.roles.find(r => r.id === s.role)?.pos ?? Infinity;
    if (!best || pos < best.pos) best = { pos, color: s.color };
  }
  return direct ? '' : best ? best.color || '' : null;
}

export interface MentionOption {
  kind: 'all' | 'role' | 'person';
  // What goes into the box, after the @
  insert: string;
  sub?: string;
  color?: string;
}

// What the "@word" being typed can become, for the person typing it: everybody, the roles they may call, and the members (not themselves)
export function mentionOptions(query: string, me: string, ctx: MentionContext, limit = 8): MentionOption[] {
  const q = lower(query);
  const hit = (name: string) => !q || lower(name).startsWith(q) || (q.length > 1 && lower(name).includes(q));
  const out: MentionOption[] = [];
  if (mayMentionRoleView(ctx.roles, me, EVERYONE)) {
    const alias = MENTION_ALL.find(a => q && a.startsWith(q)) ?? 'everyone';
    if (!q || MENTION_ALL.some(a => a.startsWith(q))) out.push({ kind: 'all', insert: alias, sub: 'Everybody in the group', color: ctx.roles?.roles.find(r => r.id === EVERYONE)?.color });
  }
  for (const r of customRoles(ctx)) if (hit(r.name) && mayMentionRoleView(ctx.roles, me, r.id)) out.push({ kind: 'role', insert: r.name, sub: 'Role', color: r.color });
  const seen = new Set<string>();
  for (const p of ctx.people) {
    if (p.key === me) continue;
    const name = p.names.find(n => n.trim() && hit(n));
    if (!name || seen.has(lower(name))) continue;
    seen.add(lower(name));
    out.push({ kind: 'person', insert: name.trim() });
  }
  // Names that start with what was typed come before the ones that only contain it
  const rank = (o: MentionOption) => (!q || lower(o.insert).startsWith(q) ? 0 : 1);
  return out.map((o, i) => ({ o, i })).sort((a, b) => rank(a.o) - rank(b.o) || a.i - b.i).map(x => x.o).slice(0, limit);
}
