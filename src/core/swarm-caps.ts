// Capability negotiation (spec R11). The viewer's SHARE.watch text is JSON. Today it is {raw:1} or empty; the swarm
// adds {enc, swarm, v}. A sharer that does not know the new fields ignores them (it only reads `raw`), and missing
// fields mean legacy, so old and new clients keep working with each other.

export const ENCODINGS = ['av1', 'h264'] as const;
export type Encoding = typeof ENCODINGS[number];

export interface WatchCaps {
  raw: boolean;          // can take the phone's H.264 as it is (the Android path, unchanged)
  enc: Encoding[];       // codecs this viewer can decode from the swarm channel, best first
  swarm: boolean;        // can take part in a swarm (decoder, signing check)
  consent: boolean;      // and accepted the notice: only then does it appear in the roster other viewers link to
  v: number;             // protocol version of the new fields; 0 = legacy
}

export const LEGACY: WatchCaps = { raw: false, enc: [], swarm: false, consent: false, v: 0 };

export function encodeCaps(c: Partial<WatchCaps>): string {
  const o: Record<string, unknown> = {};
  if (c.raw) o.raw = 1;
  if (c.enc?.length || c.swarm) { o.enc = (c.enc ?? []).filter(e => (ENCODINGS as readonly string[]).includes(e)); o.swarm = c.swarm ? 1 : 0; o.consent = c.swarm && c.consent ? 1 : 0; o.v = 1; }
  return JSON.stringify(o);
}

// Anything unexpected is legacy for that field; it never throws
export function parseCaps(text: string | undefined): WatchCaps {
  let j: unknown;
  try { j = JSON.parse(text || '{}'); } catch { return { ...LEGACY }; }
  if (!j || typeof j !== 'object') return { ...LEGACY };
  const o = j as Record<string, unknown>;
  const v = o.v === 1 ? 1 : 0;
  const enc = v && Array.isArray(o.enc) ? o.enc.filter((e): e is Encoding => (ENCODINGS as readonly string[]).includes(e as string)) : [];
  const swarm = v === 1 && o.swarm === 1;
  return { raw: o.raw === 1, enc: [...new Set(enc)], swarm, consent: swarm && o.consent === 1, v };
}

// What the sharer sends this viewer. A viewer that does not accept the swarm notice gets today's direct stream.
// 'hello': a swarm stream and a viewer that can take part but has not accepted the notice yet. It is told about the stream
// privately and is not in the roster. Until it answers, it gets nothing else.
export type Path = 'direct' | 'raw' | 'swarm' | 'hello';
export function pathFor(c: WatchCaps, sharer: { swarm: boolean; enc: Encoding | null }, capped: boolean): Path {
  // A capped viewer needs the ordinary track (it can be scaled per viewer)
  if (capped) return 'direct';
  if (sharer.swarm && c.swarm && sharer.enc && c.enc.includes(sharer.enc)) return c.consent ? 'swarm' : 'hello';
  return c.raw ? 'raw' : 'direct';
}
