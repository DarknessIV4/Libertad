// The roster: one message from the sharer to every swarm viewer. It carries the stream's public key (it arrives from the
// sharer itself, whom the transport has authenticated), who may be linked to, and the layer ceilings. Appearing in it is the
// admission: nobody replies. Pure code, no DOM (test/swarm-roster.test.ts).
import { SEATS, type SeatConfig } from './seats.ts';

export type Role = 'seed' | 'forwarder' | 'leaf';

export interface Roster {
  v: 1;
  // the sharer's counter: a newer roster replaces an older one
  seq: number;
  epoch: number;
  // 8 bytes, base64
  stream: string;
  alg: 'Ed25519' | 'ECDSA';
  // raw public key, base64
  pub: string;
  // the codec string the decoder is configured with, and its short name
  codec: string;
  enc: 'av1' | 'h264';
  // viewers the sharer feeds directly (they link to the sharer)
  seeds: number[];
  // viewers that may be asked to forward
  forwarders: number[];
  // viewers that only receive
  leaves: number[];
  // layer ceiling of a viewer, when it is not the full stream
  caps: Record<number, number>;
  // the sharer's stream bitrate setting, kbit/s: viewers that pass the stream on size what they forward by it
  rate?: number;
  // sent privately to a viewer that is not in the roster yet: it asks for the notice to be shown; the lists are empty
  hello?: boolean;
}

const MAX_IDS = 512;

export const b64 = (b: Uint8Array): string => {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
};
export const unb64 = (s: string): Uint8Array | null => {
  try { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); } catch { return null; }
};

export const encodeRoster = (r: Roster): string => JSON.stringify(r);

const ids = (x: unknown): number[] | null => {
  if (!Array.isArray(x) || x.length > MAX_IDS) return null;
  const out: number[] = [];
  for (const v of x) { if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) return null; out.push(v); }
  return out;
};

// Strict: anything off is null, nothing is trusted
export function decodeRoster(text: string | undefined): Roster | null {
  if (!text || text.length > 64 * 1024) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object' || j.v !== 1) return null;
  const seeds = ids(j.seeds), forwarders = ids(j.forwarders), leaves = ids(j.leaves);
  if (!seeds || !forwarders || !leaves) return null;
  const stream = typeof j.stream === 'string' ? unb64(j.stream) : null;
  const pub = typeof j.pub === 'string' ? unb64(j.pub) : null;
  if (!stream || stream.length !== 8 || !pub || pub.length < 32 || pub.length > 128) return null;
  if (j.alg !== 'Ed25519' && j.alg !== 'ECDSA') return null;
  if (j.enc !== 'av1' && j.enc !== 'h264') return null;
  if (typeof j.codec !== 'string' || j.codec.length > 64 || !/^[A-Za-z0-9._-]+$/.test(j.codec)) return null;
  if (!Number.isInteger(j.seq) || !Number.isInteger(j.epoch)) return null;
  const caps: Record<number, number> = {};
  if (j.caps && typeof j.caps === 'object') {
    for (const [k, v] of Object.entries(j.caps as Record<string, unknown>)) {
      const id = Number(k);
      if (Number.isInteger(id) && Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 3 && Object.keys(caps).length < MAX_IDS) caps[id] = v as number;
    }
  }
  const rate = Number.isInteger(j.rate) && (j.rate as number) > 0 && (j.rate as number) <= 1_000_000 ? (j.rate as number) : 0;
  return { v: 1, seq: j.seq as number, epoch: j.epoch as number, stream: j.stream as string, alg: j.alg, pub: j.pub as string, codec: j.codec, enc: j.enc, seeds, forwarders, leaves, caps, ...(rate ? { rate } : {}), ...(j.hello === true ? { hello: true } : {}) };
}

export interface ViewerInfo {
  id: number;
  // what it reported it can send, kbit/s
  uplinkKbps: number;
  // when it joined, ms
  since: number;
  strikes: number;
  // has a direct link to the sharer
  direct: boolean;
}

// Who is a seed, a forwarder or a leaf. A seed is whoever the sharer feeds directly. Of the rest, a viewer with enough uplink
// that is past probation and has no strikes forwards; the others only receive (spec R5, R13).
export function assignRoles(viewers: ViewerInfo[], rateKbps: number, now: number, c: SeatConfig = SEATS): Map<number, Role> {
  const out = new Map<number, Role>();
  for (const v of viewers) {
    if (v.direct) out.set(v.id, 'seed');
    else if (v.strikes === 0 && now - v.since >= c.probationMs && v.uplinkKbps >= 0.3 * rateKbps) out.set(v.id, 'forwarder');
    else out.set(v.id, 'leaf');
  }
  return out;
}

export function rosterOf(base: Omit<Roster, 'seeds' | 'forwarders' | 'leaves'>, roles: Map<number, Role>): Roster {
  const pick = (r: Role) => [...roles].filter(([, x]) => x === r).map(([id]) => id).sort((a, b) => a - b);
  return { ...base, seeds: pick('seed'), forwarders: pick('forwarder'), leaves: pick('leaf') };
}

export const members = (r: Roster): number[] => [...r.seeds, ...r.forwarders, ...r.leaves];
