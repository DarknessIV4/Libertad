// A poll in a server chat. The poll is an ordinary message: the question and the answers are readable text, so other Mumble
// clients see what is asked, and a hidden mark tells Libertad to draw it as a poll. Nothing is written twice, because a server
// takes only so long a message. Votes are not messages; they travel as plugin data (see core/text-signal.ts).
// The limits and the counting are those of a saved group's poll (group-wire.ts), so both behave the same.
import { parsePoll, parseVote, MAX_POLL_OPTS, type GroupPoll } from './group-wire.ts';

export const MAX_QUESTION = 300;
export interface ServerPoll extends GroupPoll { question: string }
// One person's vote in one poll. k: certificate hash (or name), n: account name, t: time, v: answers picked (none: taken back)
export interface ServerVote { k: string; n: string; t: number; v: number[] }
// Polls kept with votes in memory, so somebody sending votes for made-up polls can not fill it
export const MAX_VOTED_POLLS = 1000;
export const MAX_VOTERS = 500;

const esc = (t: string) => t.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const unesc = (t: string) => t.replace(/&(amp|lt|gt|quot);/g, (_, n: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"' }[n]!));
// The whole message and nothing else: a poll quoted inside another message is only text
const BLOCK = /^\s*<!--libertad:poll=([01])([01]),(\d{1,16})--><b>([^<>]*)<\/b>((?:<br\/>- [^<>]*)+)<!--\/libertad:poll-->\s*$/;

export function wrapPoll(p: ServerPoll): string {
  return `<!--libertad:poll=${p.multi ? 1 : 0}${p.hide ? 1 : 0},${p.end ?? 0}--><b>${esc(p.question)}</b>${p.opts.map(o => `<br/>- ${esc(o)}`).join('')}<!--/libertad:poll-->`;
}

// One line, no control characters
export const cleanQuestion = (v: string): string => v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_QUESTION);

export function splitPoll(html: string): ServerPoll | null {
  const m = BLOCK.exec(html);
  if (!m) return null;
  const question = unesc(m[4]);
  const opts = m[5].split('<br/>- ').slice(1, MAX_POLL_OPTS + 2).map(unesc);
  const end = Number(m[3]);
  const poll = parsePoll({ opts, multi: m[1] === '1', hide: m[2] === '1', ...(end ? { end } : {}) });
  return poll && question.trim() && question.length <= MAX_QUESTION ? { question, ...poll } : null;
}

// A vote from the wire or from storage; times from the future are pulled back to now
export function cleanServerVote(o: unknown, now = Date.now()): ServerVote | null {
  const m = o as Record<string, unknown> | null;
  if (!m || typeof m !== 'object') return null;
  const v = parseVote(m.v);
  if (!v || typeof m.k !== 'string' || !m.k || m.k.length > 200 || typeof m.n !== 'string' || m.n.length > 200) return null;
  if (typeof m.t !== 'number' || !Number.isFinite(m.t) || m.t <= 0) return null;
  return { k: m.k, n: m.n, t: Math.min(m.t, now), v };
}

// One vote per person: the newer one stands. A vote made after the poll ended changes nothing.
// Returns the new list, or null when nothing changed.
export function mergeVote(have: readonly ServerVote[], vote: ServerVote, end?: number): ServerVote[] | null {
  if (end && vote.t > end) return null;
  const at = have.findIndex(x => x.k === vote.k);
  if (at < 0) return have.length < MAX_VOTERS ? [...have, vote] : null;
  if (have[at].t > vote.t) return null;
  const old = have[at];
  if (old.t === vote.t && old.v.join() === vote.v.join()) return null;
  return have.map((x, i) => (i === at ? vote : x));
}
