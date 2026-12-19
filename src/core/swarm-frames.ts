// Wire format of the swarm data channel `lv-swarm` (spec section 6). No imports and no browser objects, so it can be
// tested in Node. All integers are big endian. Byte 0 is the message type, byte 1 the protocol version.
// Every parser validates before it uses a field and returns null for anything malformed; none allocates by a
// claimed length (spec R12).
//
// This is a new module on purpose: src/lib/raw-frames.ts (the Android channel) keeps its layout, which
// test/raw-frames.test.ts pins.

export const SWARM_LABEL = 'lv-swarm';
export const VERSION = 1;
// A manifest that names its own piece size is version 2 (a version 1 manifest always means PIECE_PAYLOAD). Only manifests have a
// version 2; every other message stays at VERSION. A client that only knows version 1 ignores a version 2 manifest without a
// strike (messageType gives null for it), and the sharer never sends one to a viewer that did not say it can read it
// (WatchCaps.small, core/swarm-caps.ts), so old and new clients never have to understand each other's streams.
export const VERSION_SIZED = 2;

export const T_MANIFEST = 1;
export const T_PIECE = 2;
export const T_PARITY = 3;
export const T_HAVE = 4;
export const T_REQ = 5;
export const T_KEYREQ = 6;
export const T_REPORT = 7;
export const T_BYE = 8;

// The size of a piece in a version 1 stream, and the most a piece can ever carry (every browser accepts it as one message)
export const PIECE_PAYLOAD = 16000;
// What the sharer cuts a frame into now. One piece plus its 19-byte header is one SCTP packet (about 1160 bytes of payload fit
// in a datagram on the usual 1200-byte path): the channel is unreliable (maxRetransmits 0), so a message of 16000 bytes that is
// cut into 14 packets is lost when ANY of them is, and 1% packet loss became about 13% piece loss. With one packet per piece the
// piece loss is the packet loss, and the XOR parity and the repair requests of the node can keep up with it.
export const SMALL_PIECE = 1100;
// The smallest piece size a manifest may name: below it a frame would have more pieces than the node can number
export const MIN_PIECE = 512;
export const HASH_LEN = 16;
export const SIG_LEN = 64;
// Limits that make a claimed length harmless
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_PIECES = Math.ceil(MAX_FRAME_BYTES / MIN_PIECE);
export const MAX_LAYERS = 4;
export const MAX_REQ = 64;
export const MAX_HAVE = 32;
export const PIECE_HEADER = 19;
export const PARITY_HEADER = 8;
export const MANIFEST_FIXED = 2 + 8 + 4 + 4 + 1 + 1 + 4 + 4 + 2 + 4; // 34, then hashes, then the signature
// Version 2 has the piece size (2 bytes) after the dependency
export const MANIFEST_FIXED_SIZED = MANIFEST_FIXED + 2;
// A keyframe depends on nothing
export const NO_DEP = 0xffffffff;

export const FLAG_KEY = 1;
// The frame is a pack of sound (core/swarm-audio-pack.ts): no picture dependencies, never part of a keyframe cache
export const FLAG_AUDIO = 2;

export interface Manifest {
  streamId: Uint8Array; // 8 bytes
  epoch: number;
  frameId: number;
  layer: number;
  flags: number;
  ts: number;           // encoder clock, ms
  length: number;       // bytes of the frame
  // The frame this one is predicted from (NO_DEP for a keyframe). A viewer that only takes the lower layers can tell a
  // frame that was left out for its layer from one that was lost: it needs its dependency, not every id.
  dep: number;
  // The bytes of every piece but the last (PIECE_PAYLOAD for a version 1 manifest)
  pieceSize: number;
  hashes: Uint8Array[]; // HASH_LEN bytes each, one per piece
}

export const pieceCountOf = (length: number, pieceSize: number = PIECE_PAYLOAD): number => Math.max(1, Math.ceil(length / pieceSize));

// The length of piece `index` of a frame of `length` bytes cut into `count` pieces of `pieceSize`
export const pieceLengthOf = (length: number, index: number, count: number, pieceSize: number): number => (index < count - 1 ? pieceSize : length - index * pieceSize);

export const validPieceSize = (n: number): boolean => Number.isInteger(n) && n >= MIN_PIECE && n <= PIECE_PAYLOAD;

// The bytes a signature covers (everything but the signature). The version byte is inside it, so a version 2 manifest cannot be
// passed off as version 1 (or the other way round) with the signature kept.
export function manifestBody(m: Manifest): Uint8Array {
  const sized = m.pieceSize !== PIECE_PAYLOAD;
  const fixed = sized ? MANIFEST_FIXED_SIZED : MANIFEST_FIXED;
  const out = new Uint8Array(fixed + m.hashes.length * HASH_LEN);
  const v = new DataView(out.buffer);
  v.setUint8(0, T_MANIFEST); v.setUint8(1, sized ? VERSION_SIZED : VERSION);
  out.set(m.streamId, 2);
  v.setUint32(10, m.epoch >>> 0); v.setUint32(14, m.frameId >>> 0);
  v.setUint8(18, m.layer); v.setUint8(19, m.flags);
  v.setUint32(20, m.ts >>> 0); v.setUint32(24, m.length >>> 0);
  v.setUint16(28, m.hashes.length);
  v.setUint32(30, m.dep >>> 0);
  if (sized) v.setUint16(34, m.pieceSize);
  m.hashes.forEach((h, i) => out.set(h, fixed + i * HASH_LEN));
  return out;
}

export function encodeManifest(m: Manifest, signature: Uint8Array): Uint8Array {
  const body = manifestBody(m);
  const out = new Uint8Array(body.length + SIG_LEN);
  out.set(body, 0);
  out.set(signature.subarray(0, SIG_LEN), body.length);
  return out;
}

export function parseManifest(b: Uint8Array): { manifest: Manifest; body: Uint8Array; signature: Uint8Array } | null {
  if (b.length < MANIFEST_FIXED + SIG_LEN || b[0] !== T_MANIFEST || (b[1] !== VERSION && b[1] !== VERSION_SIZED)) return null;
  const sized = b[1] === VERSION_SIZED;
  const fixed = sized ? MANIFEST_FIXED_SIZED : MANIFEST_FIXED;
  if (b.length < fixed + SIG_LEN) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  const length = v.getUint32(24);
  const count = v.getUint16(28);
  const layer = v.getUint8(18);
  const pieceSize = sized ? v.getUint16(34) : PIECE_PAYLOAD;
  if (!validPieceSize(pieceSize)) return null;
  // The piece count must match the length, and both must be inside the caps, before anything is sliced
  if (length > MAX_FRAME_BYTES || count < 1 || count > MAX_PIECES || count !== pieceCountOf(length, pieceSize) || layer >= MAX_LAYERS) return null;
  const bodyLen = fixed + count * HASH_LEN;
  if (b.length !== bodyLen + SIG_LEN) return null;
  const hashes: Uint8Array[] = [];
  for (let i = 0; i < count; i++) hashes.push(b.slice(fixed + i * HASH_LEN, fixed + (i + 1) * HASH_LEN));
  return {
    manifest: { streamId: b.slice(2, 10), epoch: v.getUint32(10), frameId: v.getUint32(14), layer, flags: v.getUint8(19), ts: v.getUint32(20), length, dep: v.getUint32(30), pieceSize, hashes },
    body: b.slice(0, bodyLen),
    signature: b.slice(bodyLen)
  };
}

export interface Piece { streamId: Uint8Array; frameId: number; index: number; count: number; layer: number; data: Uint8Array }

export function encodePiece(p: Piece): Uint8Array {
  const out = new Uint8Array(PIECE_HEADER + p.data.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, T_PIECE); v.setUint8(1, VERSION);
  out.set(p.streamId, 2);
  v.setUint32(10, p.frameId >>> 0); v.setUint16(14, p.index); v.setUint16(16, p.count); v.setUint8(18, p.layer);
  out.set(p.data, PIECE_HEADER);
  return out;
}

export function parsePiece(b: Uint8Array): Piece | null {
  if (b.length < PIECE_HEADER || b.length > PIECE_HEADER + PIECE_PAYLOAD || b[0] !== T_PIECE || b[1] !== VERSION) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  const index = v.getUint16(14), count = v.getUint16(16), layer = v.getUint8(18);
  if (count < 1 || count > MAX_PIECES || index >= count || layer >= MAX_LAYERS) return null;
  // That every piece but the last is exactly the manifest's piece size is checked against the manifest (it is not known here);
  // a piece that is not the last cannot be smaller than the smallest size a manifest may name
  if (index < count - 1 && b.length - PIECE_HEADER < MIN_PIECE) return null;
  return { streamId: b.slice(2, 10), frameId: v.getUint32(10), index, count, layer, data: b.slice(PIECE_HEADER) };
}

export interface Parity { frameId: number; group: number; data: Uint8Array }
export function encodeParity(p: Parity): Uint8Array {
  const out = new Uint8Array(PARITY_HEADER + p.data.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, T_PARITY); v.setUint8(1, VERSION); v.setUint32(2, p.frameId >>> 0); v.setUint16(6, p.group);
  out.set(p.data, PARITY_HEADER);
  return out;
}
export function parseParity(b: Uint8Array): Parity | null {
  if (b.length < PARITY_HEADER || b.length > PARITY_HEADER + PIECE_PAYLOAD || b[0] !== T_PARITY || b[1] !== VERSION) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  return { frameId: v.getUint32(2), group: v.getUint16(6), data: b.slice(PARITY_HEADER) };
}

// XOR parity: one piece per group of `group` pieces. A single lost piece in a group is rebuilt from the rest.
export const PARITY_GROUP = 8;
// How many pieces one parity piece covers. The parity piece is as big as a piece, so a group of 8 pieces of 1100 bytes would cost
// 12.5% of the stream for losses that a request also repairs; 16 costs 6%, and one lost piece in 16 is still the likely case.
// It follows from the piece size, so a manifest needs nothing more (and a version 1 stream keeps 8).
export const parityGroupOf = (pieceSize: number): number => (pieceSize >= PIECE_PAYLOAD ? PARITY_GROUP : PARITY_GROUP * 2);
export function xorParity(pieces: Uint8Array[]): Uint8Array {
  const n = pieces.reduce((m, p) => Math.max(m, p.length), 0);
  const out = new Uint8Array(n);
  for (const p of pieces) for (let i = 0; i < p.length; i++) out[i] ^= p[i];
  return out;
}
// `have` has one entry per piece of the group, undefined for the one that is missing; `size` is that piece's length
export function repairOne(have: (Uint8Array | undefined)[], parity: Uint8Array, size: number): { index: number; data: Uint8Array } | null {
  const missing = have.map((p, i) => (p ? -1 : i)).filter(i => i >= 0);
  if (missing.length !== 1 || size > parity.length) return null;
  const rest = xorParity(have.filter((p): p is Uint8Array => !!p).concat([parity]));
  return { index: missing[0], data: rest.slice(0, size) };
}

export interface Have { newest: number; bitmap: Uint8Array }
export function encodeHave(h: Have): Uint8Array {
  const bm = h.bitmap.subarray(0, MAX_HAVE);
  const out = new Uint8Array(7 + bm.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, T_HAVE); v.setUint8(1, VERSION); v.setUint32(2, h.newest >>> 0); v.setUint8(6, bm.length);
  out.set(bm, 7);
  return out;
}
export function parseHave(b: Uint8Array): Have | null {
  if (b.length < 7 || b[0] !== T_HAVE || b[1] !== VERSION) return null;
  const n = b[6];
  if (n > MAX_HAVE || b.length !== 7 + n) return null;
  return { newest: new DataView(b.buffer, b.byteOffset, b.length).getUint32(2), bitmap: b.slice(7) };
}

// REQ: the pieces wanted of one frame (an empty list means all of them), and how long the answer is still useful
export interface Req { frameId: number; pieces: number[]; deadlineMs: number }
export function encodeReq(r: Req): Uint8Array {
  const list = r.pieces.slice(0, MAX_REQ);
  const out = new Uint8Array(10 + list.length * 2);
  const v = new DataView(out.buffer);
  v.setUint8(0, T_REQ); v.setUint8(1, VERSION); v.setUint32(2, r.frameId >>> 0);
  v.setUint16(6, Math.min(65535, r.deadlineMs)); v.setUint16(8, list.length);
  list.forEach((p, i) => v.setUint16(10 + i * 2, p));
  return out;
}
export function parseReq(b: Uint8Array): Req | null {
  if (b.length < 10 || b[0] !== T_REQ || b[1] !== VERSION) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  const n = v.getUint16(8);
  if (n > MAX_REQ || b.length !== 10 + n * 2) return null;
  const pieces: number[] = [];
  for (let i = 0; i < n; i++) { const p = v.getUint16(10 + i * 2); if (p >= MAX_PIECES) return null; pieces.push(p); }
  return { frameId: v.getUint32(2), deadlineMs: v.getUint16(6), pieces };
}

export const keyRequest = (): Uint8Array => new Uint8Array([T_KEYREQ, VERSION]);
export const bye = (): Uint8Array => new Uint8Array([T_BYE, VERSION]);

// REPORT: viewer to neighbor and sharer; the layer ceiling it wants, an uplink estimate (kbit/s) and p95 hop delay (ms)
export interface Report { lost: number; got: number; layer: number; uplinkKbps: number; hopMs: number }
export function encodeReport(r: Report): Uint8Array {
  const out = new Uint8Array(16);
  const v = new DataView(out.buffer);
  v.setUint8(0, T_REPORT); v.setUint8(1, VERSION);
  v.setUint16(2, Math.min(65535, r.lost)); v.setUint16(4, Math.min(65535, r.got));
  v.setUint8(6, Math.min(MAX_LAYERS - 1, r.layer)); v.setUint32(7, Math.min(0xffffffff, Math.round(r.uplinkKbps)));
  v.setUint16(11, Math.min(65535, Math.round(r.hopMs)));
  return out.subarray(0, 13);
}
export function parseReport(b: Uint8Array): Report | null {
  if (b.length !== 13 || b[0] !== T_REPORT || b[1] !== VERSION) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  const layer = v.getUint8(6);
  if (layer >= MAX_LAYERS) return null;
  return { lost: v.getUint16(2), got: v.getUint16(4), layer, uplinkKbps: v.getUint32(7), hopMs: v.getUint16(11) };
}

export function messageType(b: Uint8Array): number | null {
  if (b.length < 2) return null;
  return b[1] === VERSION || (b[0] === T_MANIFEST && b[1] === VERSION_SIZED) ? b[0] : null;
}
