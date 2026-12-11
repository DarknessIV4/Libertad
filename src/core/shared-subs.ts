import { decodeSubtitle, parseSubtitles } from './subtitles.ts';

// A subtitle file one person in a Torrent Together party adds is handed to everybody else in it, for the episode that is playing
// and no longer. The text travels as a party signal (compressed, a few packets), so it has to stay small.

export const MAX_SHARED_TEXT = 300_000; // characters of subtitle text; a whole episode is usually 40 to 90 thousand
export const MAX_SHARED = 8;            // in all, so a party cannot be flooded
export const MAX_SHARED_PER_PERSON = 3;

export interface SharedSubtitle {
  key: string;   // sender session and id, unique in the party
  idx: number;   // the queue position (the episode) it belongs to
  name: string;  // the file's name
  text: string;  // the subtitle text
  from: number;  // the sender's session
  mine: boolean;
}

// What goes over the wire
export interface SubtitlePayload { id: string; idx: number; name: string; text: string }

export const cleanName = (n: unknown): string => String(n ?? '').replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'Subtitles';

// The text of a subtitle file as the party carries it: decoded once here, so the others do not have to guess its code page
export function sharedText(bytes: Uint8Array, lang = ''): string { return decodeSubtitle(bytes, lang); }

// A payload from the network, checked: null when it is not a usable subtitle for episode `idx`
export function readSubtitlePayload(body: unknown, idx: number): SubtitlePayload | null {
  const b = body as Partial<SubtitlePayload> | null;
  if (!b || typeof b.id !== 'string' || typeof b.text !== 'string' || b.idx !== idx) return null;
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(b.id) || b.text.length < 10 || b.text.length > MAX_SHARED_TEXT) return null;
  if (!parseSubtitles(b.text).length) return null;
  return { id: b.id, idx, name: cleanName(b.name), text: b.text };
}

// The list with `item` added: the same file twice is one, and a person cannot fill the list
export function addShared(list: readonly SharedSubtitle[], item: SharedSubtitle): SharedSubtitle[] {
  if (list.some(x => x.key === item.key)) return [...list];
  const own = list.filter(x => x.from === item.from);
  let next = [...list];
  if (own.length >= MAX_SHARED_PER_PERSON) next = next.filter(x => x !== own[0]);
  if (next.length >= MAX_SHARED) return next;
  return [...next, item];
}

// Only what belongs to the episode now playing is kept
export const forEpisode = (list: readonly SharedSubtitle[], idx: number): SharedSubtitle[] => list.filter(x => x.idx === idx);
