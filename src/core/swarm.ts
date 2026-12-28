// The swarm node: one per device and stream. It verifies every frame against the sharer's signed manifest, passes verified
// pieces on to neighbors that lack them, repairs losses (XOR parity first, then a request to a neighbor), keeps a cache of
// the last keyframe and what followed it so late joiners start from a neighbor, and hands finished frames to the decoder in
// an order it can decode. No DOM and no WebRTC: links are an interface, so the whole thing runs in Node against a simulated
// network (test/swarm-node.test.ts).
//
// Scheduling follows the research the spec cites: each peer sends the newest piece a random neighbor lacks, up to what its
// budget allows (random-useful, latest-useful). The sharer sends each piece to about `rho` of its links (its seeds).
import {
  T_MANIFEST, T_PIECE, T_PARITY, T_HAVE, T_REQ, T_KEYREQ, T_REPORT, T_BYE, FLAG_KEY, FLAG_AUDIO, NO_DEP, MAX_LAYERS, parityGroupOf, PIECE_PAYLOAD, pieceLengthOf,
  messageType, parseManifest, parsePiece, parseParity, parseHave, parseReq, parseReport,
  encodePiece, encodeParity, encodeHave, encodeReq, encodeReport, keyRequest, bye, xorParity, repairOne, type Manifest
} from './swarm-frames.ts';
import { StreamVerifier, PieceBuffer, Strikes, pieceMatches, signFrame, type StreamKey } from './swarm-auth.ts';

export interface Link {
  id: number;
  send(bytes: Uint8Array): void;
  // bytes waiting to be sent on this link
  buffered(): number;
  // optional: the transport calls back when what waits on this link has gone down (an RTCDataChannel's bufferedamountlow); the node
  // then sends what it held back for this link. Without it the held pieces go out on the next tick.
  onLow?(cb: () => void): void;
}

export interface Frame { id: number; key: boolean; layer: number; ts: number; dep: number; data: Uint8Array; audio?: boolean }

export interface NodeOptions {
  now: () => number;
  streamId: Uint8Array;
  // viewers: the verifier made from the key the sharer's own signaling gave us
  verifier?: StreamVerifier;
  // the sharer: signs what it publishes
  key?: StreamKey;
  epoch?: number;
  // frames in the order the decoder needs them
  onFrame?: (f: Frame) => void;
  // a link has to be closed (strikes, bad behavior, a bye)
  onDrop?: (linkId: number, why: string) => void;
  // a strike was counted against a neighbor (the sharer is told by the glue)
  onStrike?: (linkId: number) => void;
  // the sharer's encoder should make a keyframe (already rate limited here)
  requestEncoderKey?: () => void;
  // a neighbor's report arrived
  onReport?: (linkId: number, r: { lost: number; got: number; layer: number; uplinkKbps: number; hopMs: number }) => void;
  // what this device forwards for others, bytes per second; 0 makes it a leaf
  forwardBps?: number;
  // copies of each piece the sharer sends (1 to 1.5)
  rho?: number;
  rand?: () => number;
  // a cached GOP older than this is not served to a newcomer (a fresh keyframe is asked for instead)
  maxGopMs?: number;
  // The sharer: the bytes of a piece (core/swarm-frames.ts SMALL_PIECE). Left out it is PIECE_PAYLOAD, the size version 1 streams have.
  // Viewers do not need it: every manifest names the size of its frame's pieces.
  pieceSize?: number;
  // limits
  maxCacheBytes?: number;
  maxCacheMs?: number;
  maxFrames?: number;
  inboundPiecesPerSec?: number;
  inboundBytesPerSec?: number;
  // a frame that cannot be decoded after this long is dropped
  deadlineMs?: number;
  // how long a frame may stay incomplete before it is given up
  repairMs?: number;
}

interface LinkState {
  link: Link;
  // the most layers the neighbor asked for (its own REPORT), and the most we let it have (the sharer's roster, the weakest link)
  ceiling: number;
  cap: number;
  has: Set<number>;
  sentManifest: Set<number>;
  // the frame a late joiner on this link is being brought up from; null once it has caught up
  gopFrom: number | null;
  gopTo: number;
  lastGopAt: number;
  inbound: { at: number; pieces: number; bytes: number; struck: boolean };
  completeIds: Set<number>;
  lastHave: string;
  receivedAt: number;
  // bytes received on this link, for the stats
  inTotal: number;
  // The sharer's pieces that did not fit into the link's buffer: sent as it empties, base layer and keyframes first (pushFromSharer)
  hold: { hi: Held[]; lo: Held[]; bytes: number };
  // when each piece was put on this link (the sharer's pushes), to tell a lost piece from one still in the link's buffer
  sentAt: Map<number, number>;
  // What schedule() has finished with, so that a frame of a thousand small pieces is not looked through again for every piece that
  // arrives: per frame the first piece that was not yet sent to this link (all before it are sent or the neighbor has them), and
  // the frames that are sent whole, parity included
  cursor: Map<number, number>;
  done: Set<number>;
}

interface Held { bytes: Uint8Array; at: number; frameId: number; idx: number }

// A link that is full is not skipped (that loses the rest of a keyframe, which the viewers then have to ask for piece by piece):
// the pieces wait for it, up to this much, and for this long. Past that long the frame is given up by the viewers anyway.
const HOLD_MAX_BYTES = 2 * 1024 * 1024;
const HOLD_AGE_HI_MS = 1000;
const HOLD_AGE_LO_MS = 400;
// Sound is still put on a link that is too full for more picture, up to this much waiting on it
const SOUND_HIGH = 1_000_000;

interface FrameState {
  manifest: Manifest;
  manifestBytes: Uint8Array;
  pieces: (Uint8Array | undefined)[];
  parity: Map<number, Uint8Array>;
  got: number;
  complete: boolean;
  at: number;
  bytes: number;
  asks: number;
  lastAsk: number;
  // when a piece of it last arrived: a frame whose pieces are still coming is not asked about
  lastPiece: number;
}

// A frame of 8 MB in pieces of 512 bytes has 16384 of them, and the parity pieces are numbered from PARITY_BASE
const UNIT = 65536;
const unit = (frameId: number, index: number) => frameId * UNIT + index;
const frameOfUnit = (u: number) => Math.floor(u / UNIT);
const PARITY_BASE = 32768;
// A manifest longer than one packet is sent twice (a lost packet loses the manifest, and without it the frame is lost)
const MANIFEST_TWICE = 1100;
// What one neighbor may send in a second: the byte budget is the real limit (16 MB/s is 14000 pieces of 1100 bytes)
const INBOUND_PIECES = 16_000;
export const PARITY_MIN = 4;

export class SwarmNode {
  private o: Required<Pick<NodeOptions, 'now' | 'streamId' | 'rand'>> & NodeOptions;
  private links = new Map<number, LinkState>();
  private frames = new Map<number, FrameState>();
  // The ids of the frames that have a piece (or are whole), oldest first: what schedule() works through
  private live: number[] = [];
  private liveSet = new Set<number>();
  // Manifests asked for after their pieces came without one
  private manifestAsks = new Map<number, { n: number; at: number }>();
  private bytes = 0;
  private buf = new PieceBuffer(2 * 1024 * 1024, 300);
  private strikes = new Strikes();
  private banned = new Set<number>();
  private forwardTokens = 0;
  private tokenAt: number;
  private lastKeyId = -1;
  private newestId = -1;
  // sequencer
  private pending = new Map<number, { f: Frame; at: number }>();
  private delivered = new Set<number>();
  private lastDelivered = -1;
  private broken = true;
  private lastDeliveryAt = 0;
  private lastKeyAsk = -1e9;
  private lastEncoderKey = -1e9;
  private lastTick = 0;
  private lastReport = 0;
  private wantLayer = MAX_LAYERS - 1;
  private closed = false;
  readonly stats = { bytesIn: 0, bytesOut: 0, dupPieces: 0, badPieces: 0, badManifests: 0, repaired: 0, requested: 0, keyAsks: 0, encoderKeys: 0, delivered: 0, dropped: 0, gopServed: 0, held: 0, heldDropped: 0 };
  // per second, for the report
  private mark = { lost: 0, got: 0 };

  constructor(o: NodeOptions) {
    this.o = { rand: Math.random, ...o };
    this.tokenAt = o.now();
    this.forwardTokens = this.burst();
    this.lastDeliveryAt = o.now();
  }

  private get now(): number { return this.o.now(); }
  private get isSharer(): boolean { return !!this.o.key; }
  private burst(): number { return (this.o.forwardBps ?? 0) * 0.25; }
  setForwardBps(bps: number): void { this.o.forwardBps = bps; }
  setWantLayer(l: number): void { this.wantLayer = Math.max(0, Math.min(MAX_LAYERS - 1, l)); }
  get linkCount(): number { return this.links.size; }
  get cacheBytes(): number { return this.bytes; }
  hasLink(id: number): boolean { return this.links.has(id); }
  // bytes received from each neighbor so far
  receivedFrom(): [number, number][] { return [...this.links.entries()].map(([id, st]) => [id, st.inTotal] as [number, number]); }

  // ─── Links ────────────────────────────────────────────────────────────────

  // cap: the highest layer this neighbor may have
  addLink(link: Link, cap = MAX_LAYERS - 1): boolean {
    if (this.closed || this.banned.has(link.id)) return false;
    this.links.set(link.id, {
      link, ceiling: MAX_LAYERS - 1, cap, has: new Set(), sentManifest: new Set(), gopFrom: null, gopTo: -1, lastGopAt: -1e9,
      inbound: { at: this.now, pieces: 0, bytes: 0, struck: false }, completeIds: new Set(), lastHave: '', receivedAt: -1e9, inTotal: 0,
      hold: { hi: [], lo: [], bytes: 0 }, sentAt: new Map(), cursor: new Map(), done: new Set()
    });
    link.onLow?.(() => this.sendHeld(link.id));
    // A link set up while we hold frames: the neighbor is brought up from our last keyframe when it asks, or by the schedule
    return true;
  }

  removeLink(id: number): void {
    this.links.delete(id);
  }

  setCeiling(id: number, layer: number): void {
    const st = this.links.get(id);
    if (st) st.cap = Math.max(0, Math.min(MAX_LAYERS - 1, layer));
  }

  private eff(st: LinkState): number { return Math.min(st.ceiling, st.cap); }

  isBanned(id: number): boolean { return this.banned.has(id); }

  private strike(linkId: number, why: string): void {
    this.o.onStrike?.(linkId);
    if (this.strikes.add(linkId, this.now)) {
      this.banned.add(linkId);
      this.links.delete(linkId);
      this.o.onDrop?.(linkId, why);
    }
  }

  private send(st: LinkState, bytes: Uint8Array): void {
    try { st.link.send(bytes); this.stats.bytesOut += bytes.length; } catch { /* the link is closing */ }
  }

  // ─── Publishing (the sharer) ──────────────────────────────────────────────

  async publish(f: Frame): Promise<void> {
    const key = this.o.key;
    if (!key || this.closed) return;
    const flags = (f.key ? FLAG_KEY : 0) | (f.audio ? FLAG_AUDIO : 0);
    const { manifest, pieces } = await signFrame(key, { streamId: this.o.streamId, epoch: this.o.epoch ?? 1, frameId: f.id, layer: f.layer, flags, ts: f.ts, dep: f.dep, pieceSize: this.o.pieceSize ?? PIECE_PAYLOAD }, f.data);
    const parsed = parseManifestBytes(manifest);
    if (!parsed) return;
    const fs: FrameState = { manifest: parsed, manifestBytes: manifest, pieces: pieces.map(p => p.slice()), parity: new Map(), got: pieces.length, complete: true, at: this.now, bytes: f.data.length, asks: 0, lastAsk: 0, lastPiece: this.now };
    // A parity piece is as big as the biggest piece of its group, so for a frame of one or two pieces it would cost as much as
    // the frame. Small frames are repaired by asking a neighbor; parity is for frames of PARITY_MIN pieces and more.
    const pg = parityGroupOf(parsed.pieceSize);
    if (pieces.length >= PARITY_MIN) for (let g = 0; g * pg < pieces.length; g++) fs.parity.set(g, xorParity(fs.pieces.slice(g * pg, (g + 1) * pg) as Uint8Array[]));
    this.store(f.id, fs, f.key);
    this.pushFromSharer(f.id, fs);
  }

  private pushFromSharer(id: number, fs: FrameState): void {
    const layer = fs.manifest.layer;
    const key = (fs.manifest.flags & FLAG_KEY) !== 0;
    // Sound is a few kB a second and a gap is heard at once: it gets the second copy a keyframe gets, and it is not held back
    // behind the picture
    const audio = (fs.manifest.flags & FLAG_AUDIO) !== 0;
    const room = audio ? SOUND_HIGH : this.high();
    const eligible = [...this.links.values()].filter(st => this.eff(st) >= layer);
    for (const st of eligible) { this.send(st, fs.manifestBytes); st.sentManifest.add(id); }
    // A keyframe that is lost breaks the chain of every viewer and costs another keyframe, so it gets a second copy where there is a
    // second link; the base layer and keyframes also go out first when a link is full
    const base = this.o.rho ?? 1.25;
    const rho = key || audio ? Math.max(base, 2) : base;
    const hi = key || layer === 0;
    const units: { idx: number; bytes: Uint8Array }[] = [];
    fs.pieces.forEach((p, i) => units.push({ idx: i, bytes: encodePiece({ streamId: this.o.streamId, frameId: id, index: i, count: fs.pieces.length, layer, data: p! }) }));
    for (const [g, p] of fs.parity) units.push({ idx: PARITY_BASE + g, bytes: encodeParity({ frameId: id, group: g, data: p }) });
    for (const u of units) {
      const copies = Math.floor(rho) + (this.o.rand() < rho - Math.floor(rho) ? 1 : 0);
      // links with the least waiting first (what is held back counts as waiting)
      const order = shuffle(eligible, this.o.rand).sort((a, b) => a.link.buffered() + a.hold.bytes - (b.link.buffered() + b.hold.bytes));
      const used = new Set<LinkState>();
      for (const st of order) {
        if (used.size >= copies) break;
        // Not while something is held back: it would go past what is waiting
        if ((audio || st.hold.bytes === 0) && st.link.buffered() <= room) { this.send(st, u.bytes); st.has.add(unit(id, u.idx)); st.sentAt.set(unit(id, u.idx), this.now); used.add(st); }
      }
      // Every piece has to go somewhere: no link had room, so it waits for the emptiest one. (Extra copies are not held: they are
      // only worth sending where there is room.)
      if (!used.size) for (const st of order) if (this.hold(st, u, id, hi)) { st.has.add(unit(id, u.idx)); break; }
    }
    // A manifest of more than one packet (a keyframe: a hash for each of hundreds of pieces) is lost with any of its packets, so
    // it follows the pieces once more; the neighbor takes the second as a repeat of the first
    if (fs.manifestBytes.length > MANIFEST_TWICE) for (const st of eligible) this.send(st, fs.manifestBytes);
  }

  private hold(st: LinkState, u: { idx: number; bytes: Uint8Array }, frameId: number, hi: boolean): boolean {
    const h = st.hold;
    if (h.bytes + u.bytes.length > HOLD_MAX_BYTES) { this.stats.heldDropped++; return false; }
    (hi ? h.hi : h.lo).push({ bytes: u.bytes, at: this.now, frameId, idx: u.idx });
    h.bytes += u.bytes.length;
    this.stats.held++;
    return true;
  }

  // Sends what was held back for this link, while it has room: the base layer and keyframes first. What waited so long that its frame
  // is given up anyway is let go.
  sendHeld(id: number): void {
    const st = this.links.get(id);
    if (st && !this.closed) this.drainLink(st);
  }

  private drainLink(st: LinkState): void {
    const h = st.hold;
    if (!h.bytes) return;
    const now = this.now;
    for (const q of [h.hi, h.lo]) {
      const limit = q === h.hi ? HOLD_AGE_HI_MS : HOLD_AGE_LO_MS;
      while (q.length) {
        if (st.link.buffered() > this.high()) return;
        const u = q.shift()!;
        h.bytes -= u.bytes.length;
        if (now - u.at > limit) { this.stats.heldDropped++; st.has.delete(unit(u.frameId, u.idx)); st.cursor.delete(u.frameId); st.done.delete(u.frameId); continue; }
        this.send(st, u.bytes);
        st.sentAt.set(unit(u.frameId, u.idx), now);
      }
    }
  }

  private high(): number { return 400_000; }

  // ─── Receiving ────────────────────────────────────────────────────────────

  async receive(linkId: number, bytes: Uint8Array): Promise<void> {
    const st = this.links.get(linkId);
    if (!st || this.closed) return;
    this.stats.bytesIn += bytes.length;
    st.inTotal += bytes.length;
    st.receivedAt = this.now;
    // R12: per-neighbor budget, one-second window
    const w = st.inbound;
    if (this.now - w.at >= 1000) { w.at = this.now; w.pieces = 0; w.bytes = 0; w.struck = false; }
    w.pieces++; w.bytes += bytes.length;
    if (w.pieces > (this.o.inboundPiecesPerSec ?? INBOUND_PIECES) || w.bytes > (this.o.inboundBytesPerSec ?? 16_000_000)) {
      if (!w.struck) { w.struck = true; this.strike(linkId, 'flood'); }
      return;
    }
    const type = messageType(bytes);
    if (type == null) return;
    switch (type) {
      case T_MANIFEST: return this.onManifest(st, bytes);
      case T_PIECE: return this.onPiece(st, bytes);
      case T_PARITY: return this.onParity(st, bytes);
      case T_HAVE: return this.onHave(st, bytes);
      case T_REQ: return this.onReq(st, bytes);
      case T_KEYREQ: return this.onKeyReq(st);
      case T_REPORT: {
        const r = parseReport(bytes);
        if (r) { st.ceiling = r.layer; this.o.onReport?.(linkId, r); }
        return;
      }
      case T_BYE: this.links.delete(linkId); this.o.onDrop?.(linkId, 'bye'); return;
    }
  }

  private async onManifest(st: LinkState, bytes: Uint8Array): Promise<void> {
    const v = this.o.verifier;
    if (!v) return; // the sharer takes nothing from viewers
    const peek = parseManifest(bytes);
    if (!peek) { this.stats.badManifests++; this.strike(st.link.id, 'malformed manifest'); return; }
    const id = peek.manifest.frameId;
    const known = this.frames.get(id);
    if (known) { st.sentManifest.add(id); return; }
    const r = await v.verify(bytes);
    if (this.closed) return;
    if (!('manifest' in r)) {
      // An old or repeated manifest is the network's doing; a bad signature or another stream is the neighbor's
      if (r.reject === 'signature' || r.reject === 'stream' || r.reject === 'malformed') { this.stats.badManifests++; this.strike(st.link.id, `manifest ${r.reject}`); }
      return;
    }
    if (this.frames.has(id)) { st.sentManifest.add(id); return; }
    const m = r.manifest;
    const fs: FrameState = { manifest: m, manifestBytes: bytes.slice(), pieces: new Array(m.hashes.length), parity: new Map(), got: 0, complete: false, at: this.now, bytes: 0, asks: 0, lastAsk: 0, lastPiece: this.now };
    this.store(id, fs, !!(m.flags & FLAG_KEY));
    st.sentManifest.add(id);
    // The pieces that came first are checked together (a keyframe of small pieces can have hundreds waiting)
    this.manifestAsks.delete(id);
    await Promise.all(this.buf.take(id, this.now).map(p => this.acceptPiece(fs, p.index, p.data, p.from)));
    this.schedule();
  }

  private async onPiece(st: LinkState, bytes: Uint8Array): Promise<void> {
    if (!this.o.verifier) return;
    const p = parsePiece(bytes);
    if (!p) { this.stats.badPieces++; this.strike(st.link.id, 'malformed piece'); return; }
    if (!same(p.streamId, this.o.streamId)) { this.strike(st.link.id, 'wrong stream'); return; }
    st.has.add(unit(p.frameId, p.index));
    const fs = this.frames.get(p.frameId);
    if (!fs) { this.buf.add(p.frameId, p.index, p.data, st.link.id, this.now); return; }
    if (p.count !== fs.manifest.hashes.length || p.layer !== fs.manifest.layer) { this.strike(st.link.id, 'piece disagrees with manifest'); return; }
    await this.acceptPiece(fs, p.index, p.data, st.link.id);
  }

  private async acceptPiece(fs: FrameState, index: number, data: Uint8Array, from: number): Promise<void> {
    if (fs.pieces[index]) {
      this.stats.dupPieces++;
      // A duplicate is harmless, but a neighbor that always sends the altered copy second would never be caught: some are checked
      if (from >= 0 && this.o.rand() < 0.25 && !(await pieceMatches(fs.manifest, index, data)) && !this.closed) { this.stats.badPieces++; this.strike(from, 'piece does not match its manifest'); }
      return;
    }
    const ok = await pieceMatches(fs.manifest, index, data);
    if (this.closed) return;
    if (!ok) { this.stats.badPieces++; if (from >= 0) this.strike(from, 'piece does not match its manifest'); return; }
    if (fs.pieces[index]) { this.stats.dupPieces++; return; }
    fs.pieces[index] = data;
    fs.got++;
    fs.bytes += data.length;
    this.bytes += data.length;
    fs.lastPiece = this.now;
    this.markLive(fs.manifest.frameId);
    const g = Math.floor(index / parityGroupOf(fs.manifest.pieceSize));
    if (fs.parity.has(g)) await this.repairGroup(fs, g);
    if (!fs.complete && fs.got === fs.pieces.length) this.complete(fs);
    this.schedule();
  }

  private async onParity(st: LinkState, bytes: Uint8Array): Promise<void> {
    const p = parseParity(bytes);
    if (!p) return;
    st.has.add(unit(p.frameId, PARITY_BASE + p.group));
    const fs = this.frames.get(p.frameId);
    if (!fs || fs.complete || fs.parity.has(p.group)) return;
    fs.parity.set(p.group, p.data);
    await this.repairGroup(fs, p.group);
    if (!fs.complete && fs.got === fs.pieces.length) this.complete(fs);
    this.schedule();
  }

  // One piece of a group missing and the parity present: rebuild it. The rebuilt piece is checked against the manifest like
  // any other, so a forged parity piece cannot put a wrong piece in.
  private async repairGroup(fs: FrameState, g: number): Promise<void> {
    const parity = fs.parity.get(g);
    if (!parity) return;
    const pg = parityGroupOf(fs.manifest.pieceSize);
    const from = g * pg, to = Math.min(fs.pieces.length, from + pg);
    const have = fs.pieces.slice(from, to);
    const missing = have.map((p, i) => (p ? -1 : i)).filter(i => i >= 0);
    if (missing.length !== 1) return;
    const idx = from + missing[0];
    const size = pieceLengthOf(fs.manifest.length, idx, fs.pieces.length, fs.manifest.pieceSize);
    const r = repairOne(have, parity, size);
    if (!r) return;
    if (!(await pieceMatches(fs.manifest, idx, r.data))) return;
    if (fs.pieces[idx]) return;
    fs.pieces[idx] = r.data;
    fs.got++;
    fs.bytes += r.data.length;
    this.bytes += r.data.length;
    this.markLive(fs.manifest.frameId);
    this.stats.repaired++;
  }

  private onHave(st: LinkState, bytes: Uint8Array): void {
    const h = parseHave(bytes);
    if (!h) return;
    for (let i = 0; i < h.bitmap.length * 8; i++) {
      if (!(h.bitmap[i >> 3] & (1 << (i & 7)))) continue;
      const id = h.newest - i;
      if (id < 0) continue;
      st.completeIds.add(id);
      const fs = this.frames.get(id);
      if (fs) {
        st.sentManifest.add(id);
        for (let k = 0; k < fs.pieces.length; k++) st.has.add(unit(id, k));
        for (let g = 0; g * parityGroupOf(fs.manifest.pieceSize) < fs.pieces.length; g++) st.has.add(unit(id, PARITY_BASE + g));
      }
    }
    // Remember only what is recent
    if (st.completeIds.size > 256) for (const id of [...st.completeIds].sort((a, b) => a - b).slice(0, 128)) st.completeIds.delete(id);
  }

  private onReq(st: LinkState, bytes: Uint8Array): void {
    const r = parseReq(bytes);
    if (!r || !this.canForward()) return;
    const fs = this.frames.get(r.frameId);
    if (!fs || fs.manifest.layer > this.eff(st)) return;
    this.send(st, fs.manifestBytes);
    st.sentManifest.add(r.frameId);
    const want = r.pieces.length ? r.pieces : fs.pieces.map((_, i) => i);
    for (const i of want) {
      const p = fs.pieces[i];
      if (!p || !this.take(p.length)) continue;
      // A piece that is only waiting for this link's buffer is on its way: sending it again would make the wait longer
      // (and one put on a backed-up link a moment ago is most likely still in its buffer, not lost)
      if (this.isSharer && st.link.buffered() > 32_000 && this.now - (st.sentAt.get(unit(r.frameId, i)) ?? -1e9) < 300) continue;
      if (this.isSharer && (st.hold.hi.some(h => h.frameId === r.frameId && h.idx === i) || st.hold.lo.some(h => h.frameId === r.frameId && h.idx === i))) continue;
      this.send(st, encodePiece({ streamId: this.o.streamId, frameId: r.frameId, index: i, count: fs.pieces.length, layer: fs.manifest.layer, data: p }));
      st.has.add(unit(r.frameId, i));
    }
  }

  // A neighbor wants to start: from our cache when it holds a keyframe, otherwise the request goes on towards the sharer
  private onKeyReq(st: LinkState): void {
    // A cached GOP is served only while it is short: pulling several seconds of video from a neighbor would spend its whole
    // budget on one newcomer. An older one is not served; the request goes on and a new keyframe comes (at most one every
    // 2 seconds from the sharer) and reaches everybody through the normal forwarding.
    const key = this.lastKeyId >= 0 ? this.frames.get(this.lastKeyId) : undefined;
    if (key?.complete && this.canForward() && this.now - key.at <= (this.o.maxGopMs ?? 1200)) {
      // at most one GOP per neighbor per second
      if (this.now - st.lastGopAt < 1000) return;
      st.lastGopAt = this.now;
      st.gopFrom = this.lastKeyId;
      st.gopTo = this.newestId;
      // It starts from nothing: what we thought it had is wrong
      for (const k of [...st.has]) if (frameOfUnit(k) >= this.lastKeyId) st.has.delete(k);
      for (const id of [...st.sentManifest]) if (id >= this.lastKeyId) st.sentManifest.delete(id);
      for (const id of [...st.cursor.keys()]) if (id >= this.lastKeyId) st.cursor.delete(id);
      for (const id of [...st.done]) if (id >= this.lastKeyId) st.done.delete(id);
      this.stats.gopServed++;
      this.schedule();
      return;
    }
    this.askKey(st.link.id);
  }

  // ─── Sending on (viewers) ─────────────────────────────────────────────────

  private canForward(): boolean { return this.isSharer || (this.o.forwardBps ?? 0) > 0; }

  private take(n: number): boolean {
    if (this.isSharer) return true;
    const t = this.now;
    const rate = this.o.forwardBps ?? 0;
    this.forwardTokens = Math.min(this.burst(), this.forwardTokens + Math.max(0, t - this.tokenAt) / 1000 * rate);
    this.tokenAt = t;
    if (this.forwardTokens < n) return false;
    this.forwardTokens -= n;
    return true;
  }

  // The newest piece a random neighbor lacks, up to the budget. Called on every arrival and every tick. A frame is cut into
  // many small pieces, so what it does is kept per neighbor (link.cursor, link.done): the work of one call is the pieces that
  // came since the last, not every piece of the last 16 frames again.
  schedule(): void {
    if (this.closed || !this.canForward()) return;
    const live = this.live;
    const recent = live.length > 16 ? live.slice(live.length - 16).reverse() : live.slice().reverse();
    // Sound goes out before the picture's pieces: it takes next to nothing of the budget, and waiting behind them it stutters
    const soundFirst = [...recent.filter(id => this.isSound(id)), ...recent.filter(id => !this.isSound(id))];
    for (const st of shuffle([...this.links.values()], this.o.rand)) {
      // The sharer pushes new frames itself (pushFromSharer); here it only serves neighbors being brought up from a keyframe
      if (this.isSharer && st.gopFrom == null) continue;
      if (st.link.buffered() > this.high()) continue;
      // A neighbor being brought up from a keyframe is served oldest first, then it joins the newest-first rule
      const gop = st.gopFrom != null;
      const order = gop ? live.filter(id => id >= st.gopFrom! && id <= st.gopTo && !this.isSound(id)) : soundFirst;
      let sentAny = false;
      let behind = false;
      for (const id of order) {
        if (st.done.has(id)) continue;
        const fs = this.frames.get(id)!;
        if (fs.manifest.layer > this.eff(st)) continue;
        const n = fs.pieces.length;
        // the first piece of this frame that is not yet sent to the neighbor (n when all are)
        let open = n;
        let stop = false;
        for (let i = st.cursor.get(id) ?? 0; i < n; i++) {
          const p = fs.pieces[i];
          if (!p) { if (i < open) open = i; if (gop) behind = true; continue; }
          if (st.has.has(unit(id, i))) continue;
          if (st.link.buffered() > this.high()) { if (i < open) open = i; behind = true; break; }
          if (!this.take(p.length)) { if (i < open) open = i; stop = true; break; }
          if (!st.sentManifest.has(id)) { this.send(st, fs.manifestBytes); st.sentManifest.add(id); }
          this.send(st, encodePiece({ streamId: this.o.streamId, frameId: id, index: i, count: n, layer: fs.manifest.layer, data: p }));
          st.has.add(unit(id, i));
          sentAny = true;
        }
        st.cursor.set(id, open);
        if (stop) return;
        if (open < n) continue;
        // parity goes after the pieces; it helps the neighbor only where it lost one
        if (fs.complete) {
          for (const [g, par] of fs.parity) {
            if (st.has.has(unit(id, PARITY_BASE + g))) continue;
            if (!this.take(par.length)) return;
            this.send(st, encodeParity({ frameId: id, group: g, data: par }));
            st.has.add(unit(id, PARITY_BASE + g));
          }
          // a frame that is whole here and sent whole to this neighbor is not looked at again
          st.done.add(id);
        }
      }
      if (st.done.size > 1024) for (const id of st.done) if (!this.frames.has(id)) { st.done.delete(id); st.cursor.delete(id); }
      if (st.gopFrom != null && !behind && !sentAny) st.gopFrom = null;
    }
  }

  private isSound(id: number): boolean { return (this.frames.get(id)!.manifest.flags & FLAG_AUDIO) !== 0; }

  // Keeps `live` (the frames that have a piece or are whole) in order, oldest first
  private markLive(id: number): void {
    if (this.liveSet.has(id)) return;
    this.liveSet.add(id);
    const l = this.live;
    if (!l.length || id > l[l.length - 1]) { l.push(id); return; }
    let lo = 0, hi = l.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (l[mid] < id) lo = mid + 1; else hi = mid; }
    l.splice(lo, 0, id);
  }

  private unmarkLive(id: number): void {
    if (!this.liveSet.delete(id)) return;
    const l = this.live;
    if (l[0] === id) { l.shift(); return; }
    let lo = 0, hi = l.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (l[mid] < id) lo = mid + 1; else hi = mid; }
    if (l[lo] === id) l.splice(lo, 1);
  }

  // ─── Frames: cache and order ──────────────────────────────────────────────

  private store(id: number, fs: FrameState, key: boolean): void {
    this.frames.set(id, fs);
    if (id > this.newestId) this.newestId = id;
    if (fs.complete) this.bytes += fs.bytes;
    if (fs.complete || fs.got > 0) this.markLive(id);
    if (key && fs.complete && id > this.lastKeyId) this.lastKeyId = id;
    // not more frames than the cap, oldest out
    const cap = this.o.maxFrames ?? 2048;
    if (this.frames.size > cap) this.evict((a) => this.frames.size > cap && a < this.newestId);
    if (fs.complete) this.complete(fs, true);
  }

  private complete(fs: FrameState, already = false): void {
    if (!fs.complete) { fs.complete = true; }
    if (!already) { /* bytes were counted piece by piece */ }
    const m = fs.manifest;
    const id = m.frameId;
    if ((m.flags & FLAG_KEY) && id > this.lastKeyId) this.lastKeyId = id;
    if (this.isSharer || !this.o.onFrame) return;
    const data = new Uint8Array(m.length);
    let at = 0;
    for (const p of fs.pieces) { data.set(p!, at); at += p!.length; }
    // Sound is played as it comes: it does not wait for the picture's order and is not part of what a late joiner is brought up from
    if (m.flags & FLAG_AUDIO) { this.o.onFrame({ id, key: true, layer: m.layer, ts: m.ts, dep: NO_DEP, data, audio: true }); return; }
    this.pending.set(id, { f: { id, key: !!(m.flags & FLAG_KEY), layer: m.layer, ts: m.ts, dep: m.dep, data }, at: this.now });
    this.drain();
  }

  private evict(stop: (oldest: number) => boolean): void {
    const ids = [...this.frames.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      if (!stop(id)) break;
      // the last keyframe and everything after it stay: that is what a late joiner needs
      if (id >= this.lastKeyId && this.lastKeyId >= 0) break;
      const fs = this.frames.get(id)!;
      this.bytes -= fs.pieces.reduce((n, p) => n + (p?.length ?? 0), 0);
      this.frames.delete(id);
      this.unmarkLive(id);
    }
  }

  private drain(): void {
    const sorted = [...this.pending.keys()].sort((a, b) => a - b);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const id of sorted) {
        const e = this.pending.get(id);
        if (!e) continue;
        const f = e.f;
        // Waiting for a keyframe: the frames after it stay here until it comes (their time limit is in sequencerTime)
        if (this.broken) {
          if (!f.key) continue;
          this.broken = false;
        }
        if (f.key) {
          // a keyframe starts a new chain: what came before is no longer needed
          this.delivered.clear();
          for (const other of [...this.pending.keys()]) if (other < id) this.pending.delete(other);
        } else if (f.dep !== NO_DEP && !this.delivered.has(f.dep)) continue;
        const stale = f.id < this.lastDelivered && !f.key && ![...this.pending.values()].some(x => x.f.dep === f.id);
        this.pending.delete(id);
        if (stale) { this.stats.dropped++; continue; }
        this.delivered.add(f.id);
        if (f.key || f.id > this.lastDelivered) this.lastDelivered = f.id;
        if (this.delivered.size > 512) for (const d of [...this.delivered].sort((a, b) => a - b).slice(0, 256)) this.delivered.delete(d);
        this.lastDeliveryAt = this.now;
        this.stats.delivered++;
        this.mark.got++;
        this.o.onFrame?.(f);
        progressed = true;
      }
    }
  }

  // ─── Keyframes ────────────────────────────────────────────────────────────

  // We need a keyframe (the chain broke, or we are new): ask neighbors, which answer from their cache. Only if nobody has one
  // does the request reach the sharer, and there it is limited to one forced keyframe every 2 seconds for everybody.
  askKey(except = -1): void {
    if (this.isSharer) {
      if (this.now - this.lastEncoderKey < 2000) return;
      this.lastEncoderKey = this.now;
      this.stats.encoderKeys++;
      this.o.requestEncoderKey?.();
      return;
    }
    // With no neighbor yet there is nobody to ask: the pause must not start, or the request made the moment the first link
    // opens would be swallowed by it
    if (!this.links.size || this.now - this.lastKeyAsk < 400) return;
    this.lastKeyAsk = this.now;
    this.stats.keyAsks++;
    const ups = shuffle([...this.links.values()].filter(s => s.link.id !== except), this.o.rand);
    // the ones that recently sent us something first
    ups.sort((a, b) => b.receivedAt - a.receivedAt);
    for (const st of ups.slice(0, 2)) this.send(st, keyRequest());
  }

  // ─── Time ─────────────────────────────────────────────────────────────────

  tick(): void {
    if (this.closed) return;
    const now = this.now;
    this.lastTick = now;
    if (!this.isSharer) {
      this.expire(now);
      this.repair(now);
      this.sequencerTime(now);
      this.sendHave();
      if (now - this.lastReport >= 1000) this.sendReport(now);
      this.schedule();
    } else {
      this.expire(now);
      for (const st of this.links.values()) {
        this.drainLink(st);
        if (st.sentAt.size > 2000) for (const [k, t] of st.sentAt) if (now - t > 1000) st.sentAt.delete(k);
      }
      this.sendHave();
      this.schedule();
      // The sharer answers key requests from its cache; when it has none it makes one
      if (this.lastKeyId < 0 && this.links.size) this.askKey();
    }
  }

  private expire(now: number): void {
    const age = this.o.maxCacheMs ?? 8000;
    const cap = this.o.maxCacheBytes ?? 8 * 1024 * 1024;
    this.evict(id => { const f = this.frames.get(id)!; return now - f.at > age || this.bytes > cap; });
  }

  // Frames that stay incomplete: ask a neighbor that has the whole frame for the missing pieces
  private repair(now: number): void {
    const give = this.o.repairMs ?? 400;
    for (const [id, fs] of this.frames) {
      if (fs.complete) continue;
      const age = now - fs.at;
      if (age > give) continue;
      if (age < 40 || now - fs.lastAsk < 100 || fs.asks >= 3) continue;
      // A keyframe is hundreds of pieces and takes longer than 40 ms to arrive: while pieces keep coming the missing ones are
      // more likely in the link than lost. Asking for them would only make the neighbor send them twice.
      if (now - fs.lastPiece < 25 && age < 250) continue;
      const missing = fs.pieces.map((p, i) => (p ? -1 : i)).filter(i => i >= 0).slice(0, 64);
      const holders = [...this.links.values()].filter(s => s.completeIds.has(id));
      const pool = holders.length ? holders : [...this.links.values()];
      if (!pool.length) continue;
      const st = pool[Math.floor(this.o.rand() * pool.length)];
      fs.asks++; fs.lastAsk = now;
      this.stats.requested++;
      this.send(st, encodeReq({ frameId: id, pieces: missing, deadlineMs: 200 }));
    }
    // Pieces that waited for a manifest which never came (a keyframe's manifest is several packets, and any of them can be lost):
    // ask the neighbor that sent a piece. The answer to a request starts with the manifest, and the one piece asked for is a repeat.
    for (const w of this.buf.waiting(now)) {
      if (this.frames.has(w.frameId) || now - w.since < 30) continue;
      const ask = this.manifestAsks.get(w.frameId) ?? { n: 0, at: -1e9 };
      if (ask.n >= 3 || now - ask.at < 80) continue;
      const st = this.links.get(w.from) ?? [...this.links.values()][0];
      if (!st) continue;
      this.manifestAsks.set(w.frameId, { n: ask.n + 1, at: now });
      this.stats.requested++;
      this.send(st, encodeReq({ frameId: w.frameId, pieces: [0], deadlineMs: 200 }));
    }
    if (this.manifestAsks.size > 64) for (const [id, a] of this.manifestAsks) if (now - a.at > 2000) this.manifestAsks.delete(id);
  }

  private sequencerTime(now: number): void {
    const dl = this.o.deadlineMs ?? 300;
    for (const [id, e] of [...this.pending]) {
      const f = e.f;
      const ready = f.key || f.dep === NO_DEP || this.delivered.has(f.dep);
      if (ready || now - e.at <= (this.broken ? 3000 : dl)) continue;
      this.pending.delete(id);
      this.stats.dropped++;
      this.mark.lost++;
      // A lost frame of the top layer is not used by any other; anything below it breaks the chain
      if (f.layer < MAX_LAYERS - 1 && !this.broken) { this.broken = true; this.askKey(); }
    }
    // Nothing came out for a while: ask again
    if (now - this.lastDeliveryAt > 2000) { this.broken = true; this.askKey(); this.lastDeliveryAt = now - 1000; }
    if (this.broken) this.askKey();
  }

  private sendHave(): void {
    if (this.newestId < 0 || !this.links.size) return;
    const bm = new Uint8Array(4);
    for (let i = 0; i < 32; i++) if (this.frames.get(this.newestId - i)?.complete) bm[i >> 3] |= 1 << (i & 7);
    const sig = `${this.newestId}:${bm.join(',')}`;
    const msg = encodeHave({ newest: this.newestId, bitmap: bm });
    for (const st of this.links.values()) {
      if (st.lastHave === sig) continue;
      st.lastHave = sig;
      this.send(st, msg);
    }
  }

  private sendReport(now: number): void {
    this.lastReport = now;
    const msg = encodeReport({ lost: this.mark.lost, got: this.mark.got, layer: this.wantLayer, uplinkKbps: Math.round((this.o.forwardBps ?? 0) * 8 / 1000), hopMs: 0 });
    this.mark = { lost: 0, got: 0 };
    for (const st of this.links.values()) this.send(st, msg);
  }

  // ─── Close ────────────────────────────────────────────────────────────────

  close(): void {
    if (this.closed) return;
    for (const st of this.links.values()) this.send(st, bye());
    this.closed = true;
    this.links.clear();
    this.frames.clear();
    this.pending.clear();
    this.bytes = 0;
  }
}

function parseManifestBytes(b: Uint8Array) {
  return parseManifest(b)?.manifest ?? null;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function shuffle<T>(list: T[], rand: () => number): T[] {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

