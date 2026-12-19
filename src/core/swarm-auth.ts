// Authenticity for the swarm (spec R1): the sharer signs a manifest for every frame, and a viewer forwards or decodes a
// piece only after it matches that manifest. Uses WebCrypto only (Node and browsers), no other imports.
import { encodeManifest, manifestBody, parseManifest, pieceCountOf, pieceLengthOf, validPieceSize, HASH_LEN, PIECE_PAYLOAD, type Manifest } from './swarm-frames.ts';

// Ed25519 where the runtime has it, ECDSA P-256 otherwise (both give 64-byte signatures here)
export type Alg = 'Ed25519' | 'ECDSA';
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const algOf = (a: Alg) => (a === 'Ed25519' ? { name: 'Ed25519' } : ECDSA);
const signAlg = (a: Alg) => (a === 'Ed25519' ? { name: 'Ed25519' } : { name: 'ECDSA', hash: 'SHA-256' });

export interface StreamKey { alg: Alg; publicKey: Uint8Array; sign(data: Uint8Array): Promise<Uint8Array> }

// Ephemeral per-stream key. These live in the page by design and are unrelated to identity keys or call keys.
export async function newStreamKey(prefer: Alg = 'Ed25519'): Promise<StreamKey> {
  const subtle = globalThis.crypto.subtle;
  let alg: Alg = prefer;
  let pair: CryptoKeyPair;
  try {
    pair = await subtle.generateKey(algOf(alg), false, ['sign', 'verify']) as CryptoKeyPair;
  } catch {
    alg = 'ECDSA';
    pair = await subtle.generateKey(algOf(alg), false, ['sign', 'verify']) as CryptoKeyPair;
  }
  const publicKey = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  return { alg, publicKey, sign: async data => new Uint8Array(await subtle.sign(signAlg(alg), pair.privateKey, data as Uint8Array<ArrayBuffer>)) };
}

export const randomStreamId = (): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(8));

export async function pieceHash(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>)).slice(0, HASH_LEN);
}

// What a frame is signed with: everything of the manifest but what the frame itself gives. `pieceSize` is the size of the pieces
// (PIECE_PAYLOAD when it is left out, which makes a version 1 manifest that every client reads).
export type ManifestBase = Omit<Manifest, 'length' | 'hashes' | 'pieceSize'> & { pieceSize?: number };

// Cuts a frame into pieces and builds its signed manifest. The sender sends the manifest and the pieces.
export async function signFrame(key: StreamKey, base: ManifestBase, frame: Uint8Array): Promise<{ manifest: Uint8Array; pieces: Uint8Array[] }> {
  const pieceSize = base.pieceSize ?? PIECE_PAYLOAD;
  if (!validPieceSize(pieceSize)) throw new RangeError(`piece size ${pieceSize}`);
  const count = pieceCountOf(frame.length, pieceSize);
  const pieces: Uint8Array[] = [];
  for (let i = 0; i < count; i++) pieces.push(frame.subarray(i * pieceSize, (i + 1) * pieceSize));
  const hashes = await Promise.all(pieces.map(pieceHash));
  const m: Manifest = { ...base, pieceSize, length: frame.length, hashes };
  return { manifest: encodeManifest(m, await key.sign(manifestBody(m))), pieces };
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export type Reject = 'malformed' | 'stream' | 'signature' | 'replay' | 'old';

// How many frames behind the newest a manifest may be. Pieces and manifests reach a viewer by different neighbors, so
// they arrive out of order; strictly increasing arrival would reject honest ones.
export const REPLAY_WINDOW = 256;

// What one viewer knows about one stream: the key the sharer's own signaling gave it (never a key from a neighbor)
export class StreamVerifier {
  private streamId: Uint8Array;
  private alg: Alg;
  private raw: Uint8Array;
  private key: Promise<CryptoKey> | null = null;
  private epoch = -1;
  private newest = -1;
  private seen = new Set<number>();

  constructor(streamId: Uint8Array, alg: Alg, publicKey: Uint8Array) {
    this.streamId = streamId; this.alg = alg; this.raw = publicKey;
  }

  private importKey(): Promise<CryptoKey> {
    return this.key ??= globalThis.crypto.subtle.importKey('raw', this.raw as Uint8Array<ArrayBuffer>, algOf(this.alg), false, ['verify']);
  }

  async verify(bytes: Uint8Array): Promise<{ manifest: Manifest } | { reject: Reject }> {
    const parsed = parseManifest(bytes);
    if (!parsed) return { reject: 'malformed' };
    const { manifest: m, body, signature } = parsed;
    if (!same(m.streamId, this.streamId)) return { reject: 'stream' };
    let ok = false;
    try { ok = await globalThis.crypto.subtle.verify(signAlg(this.alg), await this.importKey(), signature as Uint8Array<ArrayBuffer>, body as Uint8Array<ArrayBuffer>); } catch { ok = false; }
    if (!ok) return { reject: 'signature' };
    // A new epoch (the encoder restarted) resets the order; an older one is a replay
    if (m.epoch < this.epoch) return { reject: 'replay' };
    if (m.epoch > this.epoch) { this.epoch = m.epoch; this.newest = -1; this.seen.clear(); }
    if (this.seen.has(m.frameId)) return { reject: 'replay' };
    if (this.newest >= 0 && m.frameId + REPLAY_WINDOW <= this.newest) return { reject: 'old' };
    this.seen.add(m.frameId);
    if (m.frameId > this.newest) this.newest = m.frameId;
    // keep the memory of seen ids bounded
    for (const id of this.seen) if (id + REPLAY_WINDOW <= this.newest) this.seen.delete(id);
    return { manifest: m };
  }
}

// A piece is forwarded only after it matches its manifest. Cut-through forwarding is not allowed.
export async function pieceMatches(m: Manifest, index: number, data: Uint8Array): Promise<boolean> {
  const want = m.hashes[index];
  if (!want || index >= m.hashes.length) return false;
  if (data.length !== (m.length === 0 ? 0 : pieceLengthOf(m.length, index, m.hashes.length, m.pieceSize))) return false;
  return same(await pieceHash(data), want);
}

// Pieces that arrive before their manifest wait briefly, bounded by bytes and by age
export class PieceBuffer {
  private items: { frameId: number; index: number; data: Uint8Array; from: number; at: number }[] = [];
  private bytes = 0;
  private maxBytes: number;
  private maxAgeMs: number;
  constructor(maxBytes = 2 * 1024 * 1024, maxAgeMs = 200) { this.maxBytes = maxBytes; this.maxAgeMs = maxAgeMs; }
  private expire(now: number): void {
    while (this.items.length && (now - this.items[0].at > this.maxAgeMs || this.bytes > this.maxBytes)) this.bytes -= this.items.shift()!.data.length;
  }
  add(frameId: number, index: number, data: Uint8Array, from: number, now: number): void {
    this.expire(now);
    this.items.push({ frameId, index, data, from, at: now });
    this.bytes += data.length;
    this.expire(now);
  }
  take(frameId: number, now: number): { index: number; data: Uint8Array; from: number }[] {
    this.expire(now);
    const mine = this.items.filter(i => i.frameId === frameId);
    this.items = this.items.filter(i => i.frameId !== frameId);
    for (const i of mine) this.bytes -= i.data.length;
    return mine;
  }
  get size(): number { return this.bytes; }
  // The frames that have pieces waiting, with when the first came and a neighbor that sent one (to ask for the manifest)
  waiting(now: number): { frameId: number; since: number; from: number }[] {
    this.expire(now);
    const seen = new Map<number, { frameId: number; since: number; from: number }>();
    for (const i of this.items) if (!seen.has(i.frameId)) seen.set(i.frameId, { frameId: i.frameId, since: i.at, from: i.from });
    return [...seen.values()];
  }
}

// Three strikes within 10 seconds drop the link; the neighbor is remembered for the rest of the stream
export class Strikes {
  private marks = new Map<number, number[]>();
  private banned = new Set<number>();
  private limit: number;
  private windowMs: number;
  constructor(limit = 3, windowMs = 10_000) { this.limit = limit; this.windowMs = windowMs; }
  // Returns true when this strike ends the link
  add(neighbor: number, now: number): boolean {
    const list = (this.marks.get(neighbor) ?? []).filter(t => now - t <= this.windowMs);
    list.push(now);
    this.marks.set(neighbor, list);
    if (list.length >= this.limit) { this.banned.add(neighbor); return true; }
    return false;
  }
  isBanned(neighbor: number): boolean { return this.banned.has(neighbor); }
  count(neighbor: number, now: number): number { return (this.marks.get(neighbor) ?? []).filter(t => now - t <= this.windowMs).length; }
}
