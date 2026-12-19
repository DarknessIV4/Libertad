// The rules of one channel of a saved group, kept apart from the roles themselves (src/core/group-roles.ts holds them in the signed log and
// works out who may see and write in a channel).
//
//   private   the channel is for the roles in `roles` only. A member who holds none of them does not see the channel at all (nor the chat
//             under a voice channel), and what they write or call in it is not taken by an honest app.
//   deny      what is NOT allowed in the channel. Empty is how every channel starts: everything is allowed.
//               send      writing at all (off: the channel can be read, nobody but its managers writes in it)
//               images    sending a picture (a GIF sent as a picture counts as a GIF, below)
//               files     sending a file of any other kind
//               links     a link in the text
//               gifs      a GIF, sent from the GIF picker (a link to a GIF site) or as a picture
//               mentions  an "@" mention of a person or a role
//               replies   answering a message
//   slow      the least time, in seconds, between two messages of the same person in the channel. 0 is no limit.
//
// A chat channel made under a voice channel has no rules of its own: it follows its voice channel's (one set of rules for "the call and its chat").
// Nothing here reads a clock or the network.

export const DENIABLE = ['send', 'images', 'files', 'links', 'gifs', 'mentions', 'replies'] as const;
export type ChannelDeny = typeof DENIABLE[number];
// Six hours, the most a channel can ask between two messages
export const MAX_SLOW_S = 864000; // 10 days

export interface ChannelRules {
  private: boolean;
  // Role ids (a role id, or "everyone"); only read while the channel is private
  roles: string[];
  deny: ChannelDeny[];
  slow: number;
}

export const defaultRules = (): ChannelRules => ({ private: false, roles: [], deny: [], slow: 0 });

// The deny list as it is signed: only known entries, once each, in the order of DENIABLE
export const cleanDeny = (v: unknown): ChannelDeny[] => (Array.isArray(v) ? DENIABLE.filter(d => v.includes(d)) : []);
// A slow-mode time in seconds, or null when it is not one
export const cleanSlow = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_SLOW_S ? v : null);

// A channel with no rules at all is the same as one that was never set (nothing is kept for it)
export const isDefaultRules = (r: ChannelRules): boolean => !r.private && r.deny.length === 0 && r.slow === 0;
export const sameRules = (a: ChannelRules, b: ChannelRules): boolean =>
  a.private === b.private && a.slow === b.slow && a.deny.join() === b.deny.join() && [...a.roles].sort().join() === [...b.roles].sort().join();

// The words for each thing that can be refused, in the form "... is not allowed in this channel"
export const DENY_NAMES: Record<ChannelDeny, string> = {
  send: 'Sending messages',
  images: 'Sending pictures',
  files: 'Sending files',
  links: 'Links',
  gifs: 'GIFs',
  mentions: 'Mentions',
  replies: 'Replies'
};

// ─── What a message makes use of ──────────────────────────────────────────────

// A link to a GIF site (or to a .gif) is a GIF, not a link: the GIF picker sends one, and the chat shows it as the picture
const GIF_HOST = /(^|\.)(tenor\.com|giphy\.com|klipy\.com)$/;
const URL_RE = /(https?:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+)/gi;
// "@name" at the start of a word (an address like "a@b.com" is not one), outside links
// Letters and digits are written out, not as property escapes: Node on Android has no ICU and cannot parse those
const MENTION_RE = /(?<![a-zA-Z0-9\u00aa\u00b5\u00ba\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u0370-\u060b\u060d-\u061a\u0620-\u06d3\u06d5-\u1fff\u2c00-\u2dff\u3040-\ud7ff\uf900-\ufdcf\ufdf0-\ufdfb\uff10-\uff19\uff21-\uff3a\uff41-\uff5a\uff66-\uffdc_])@[a-zA-Z0-9\u00aa\u00b5\u00ba\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u0370-\u060b\u060d-\u061a\u0620-\u06d3\u06d5-\u1fff\u2c00-\u2dff\u3040-\ud7ff\uf900-\ufdcf\ufdf0-\ufdfb\uff10-\uff19\uff21-\uff3a\uff41-\uff5a\uff66-\uffdc_]/u;

function isGifUrl(raw: string): boolean {
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return GIF_HOST.test(u.hostname.toLowerCase()) || /\.gif$/i.test(u.pathname);
  } catch { return false; }
}

export interface MsgShape { text: string; img?: { mime: string }; file?: unknown; re?: string }

// Everything the message uses that a channel can refuse ("send" always: a message is one)
export function usesOf(m: MsgShape): Set<ChannelDeny> {
  const out = new Set<ChannelDeny>(['send']);
  if (m.img) out.add(/^image\/gif$/i.test(m.img.mime) ? 'gifs' : 'images');
  if (m.file) out.add('files');
  if (m.re) out.add('replies');
  const text = m.text ?? '';
  const urls = text.match(URL_RE) ?? [];
  for (const u of urls) out.add(isGifUrl(u) ? 'gifs' : 'links');
  if (text.includes('@') && MENTION_RE.test(text.replace(URL_RE, ' '))) out.add('mentions');
  return out;
}

// The first thing in `uses` that these rules refuse (null: all of it is allowed)
export function firstDenied(rules: ChannelRules, uses: ReadonlySet<ChannelDeny>): ChannelDeny | null {
  for (const d of DENIABLE) if (uses.has(d) && rules.deny.includes(d)) return d;
  return null;
}

// ─── Who may enter ────────────────────────────────────────────────────────────

// May a person with these roles (not counting "everyone", which every member holds) be in the channel? A manager of channels always may.
export function mayEnter(rules: ChannelRules, manager: boolean, held: Iterable<string>): boolean {
  if (!rules.private || manager) return true;
  if (rules.roles.includes('everyone')) return true;
  for (const id of held) if (rules.roles.includes(id)) return true;
  return false;
}

// ─── The verdict on one message ───────────────────────────────────────────────

export type Refusal = 'hidden' | 'slow' | ChannelDeny;

export interface Standing {
  rules: ChannelRules;
  // The author owns the group or may edit channels: the rules of a channel are theirs to set, and they do not bind them
  manager: boolean;
  // The roles the author holds
  held: Iterable<string>;
}

// Why a message may not be in the channel (null: it may).
//   edit: the message already stood and its words are changed (so "send", "replies" and the time between messages do not come into it)
//   prevAt: when the author last wrote in this channel before this message (null: never, or not known)
// The times are the author's own (the time on the message and on their last one), so two clocks never disagree about it.
export function refusalOf(s: Standing, m: MsgShape & { at: number }, opts: { edit?: boolean; prevAt?: number | null } = {}): Refusal | null {
  if (!mayEnter(s.rules, s.manager, s.held)) return 'hidden';
  if (s.manager) return null;
  const uses = usesOf(m);
  if (opts.edit) { uses.delete('send'); uses.delete('replies'); }
  const denied = firstDenied(s.rules, uses);
  if (denied) return denied;
  if (!opts.edit && s.rules.slow > 0 && opts.prevAt != null && m.at - opts.prevAt < s.rules.slow * 1000) return 'slow';
  return null;
}

// What to tell the person
export function refusalText(r: Refusal, rules: ChannelRules): string {
  if (r === 'hidden') return 'You do not have access to this channel.';
  if (r === 'slow') return `Slow mode is on: wait ${rules.slow >= 86400 ? `${Math.ceil(rules.slow / 86400)} d` : rules.slow >= 3600 ? `${Math.ceil(rules.slow / 3600)} h` : rules.slow >= 60 ? `${Math.ceil(rules.slow / 60)} min` : `${rules.slow} s`} between messages.`;
  if (r === 'send') return 'You are not allowed to send messages in this channel.';
  return `${DENY_NAMES[r]} ${r === 'replies' || r === 'links' || r === 'gifs' || r === 'mentions' ? 'are' : 'is'} not allowed in this channel.`;
}

// How long a person must still wait before writing again in a slow channel (ms; 0: they may write now)
export const waitLeft = (slow: number, lastAt: number | null | undefined, now: number): number =>
  slow > 0 && lastAt ? Math.max(0, lastAt + slow * 1000 - now) : 0;
