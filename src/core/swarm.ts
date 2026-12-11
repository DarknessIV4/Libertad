// The swarm node: one per device and stream. It verifies every frame against the sharer's signed manifest, passes verified
// pieces on to neighbors that lack them, repairs losses (XOR parity first, then a request to a neighbor), keeps a cache of
// the last keyframe and what followed it so late joiners start from a neighbor, and hands finished frames to the decoder in
// an order it can decode. No DOM and no WebRTC: links are an interface, so the whole thing runs in Node against a simulated
// network (test/swarm-node.test.ts).
//
// Scheduling follows the research the spec cites: each peer sends the newest piece a random neighbor lacks, up to what its
// budget allows (random-useful, latest-useful). The sharer sends each piece to about `rho` of its links (its seeds).
import {
  T_MANIFEST, T_PIECE, T_PARITY, T_HAVE, T_REQ, T_KEYREQ, T_REPORT, T_BYE, FLAG_KEY, FLAG_AUDIO, NO_DEP, MAX_LAYERS, PARITY_GROUP, PIECE_PAYLOAD,
  messageType, parseManifest, parsePiece, parseParity, parseHave, parseReq, parseReport,
  encodePiece, encodeParity, encodeHave, encodeReq, encodeReport, keyRequest, bye, xorParity, repairOne, type Manifest
} from './swarm-frames.ts';
import { StreamVerifier, PieceBuffer, Strikes, pieceMatches, signFrame, type StreamKey } from './swarm-auth.ts';

export interface Link {
  id: number;
  send(bytes: Uint8Array): void;
  // bytes waiting to be sent on this link
  buffered(): number;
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
}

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
}

const unit = (frameId: number, index: number) => frameId * 1024 + index;
const PARITY_BASE = 512;
export const PARITY_MIN = 4;

export class SwarmNode {
  private o: Required<Pick<NodeOptions, 'now' | 'streamId' | 'rand'>> & NodeOptions;
  private links = new Map<number, LinkState>();
  private frames = new Map<number, FrameState>();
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
  readonly stats = { bytesIn: 0, bytesOut: 0, dupPieces: 0, badPieces: 0, badManifests: 0, repaired: 0, requested: 0, keyAsks: 0, encoderKeys: 0, delivered: 0, dropped: 0, gopServed: 0 };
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
      inbound: { at: this.now, pieces: 0, bytes: 0, struck: false }, completeIds: new Set(), lastHave: '', receivedAt: -1e9, inTotal: 0
    });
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
    const { manifest, pieces } = await signFrame(key, { streamId: this.o.streamId, epoch: this.o.epoch ?? 1, frameId: f.id, layer: f.layer, flags, ts: f.ts, dep: f.dep }, f.data);
    const parsed = parseManifestBytes(manifest);
    if (!parsed) return;
    const fs: FrameState = { manifest: parsed, manifestBytes: manifest, pieces: pieces.map(p => p.slice()), parity: new Map(), got: pieces.length, complete: true, at: this.now, bytes: f.data.length, asks: 0, lastAsk: 0 };
    // A parity piece is as big as the biggest piece of its group, so for a frame of one or two pieces it would cost as much as
    // the frame. Small frames are repaired by asking a neighbor; parity is for frames of PARITY_MIN pieces and more.
    if (pieces.length >= PARITY_MIN) for (let g = 0; g * PARITY_GROUP < pieces.length; g++) fs.parity.set(g, xorParity(fs.pieces.slice(g * PARITY_GROUP, (g + 1) * PARITY_GROUP) as Uint8Array[]));
    this.store(f.id, fs, f.key);
    this.pushFromSharer(f.id, fs);
  }

  private pushFromSharer(id: number, fs: FrameState): void {
    const layer = fs.manifest.layer;
    const eligible = [...this.links.values()].filter(st => this.eff(st) >= layer);
    for (const st of eligible) { this.send(st, fs.manifestBytes); st.sentManifest.add(id); }
    const rho = this.o.rho ?? 1.25;
    const units: { idx: number; bytes: Uint8Array }[] = [];
    fs.pieces.forEach((p, i) => units.push({ idx: i, bytes: encodePiece({ streamId: this.o.streamId, frameId: id, index: i, count: fs.pieces.length, layer, data: p! }) }));
    for (const [g, p] of fs.parity) units.push({ idx: PARITY_BASE + g, bytes: encodeParity({ frameId: id, group: g, data: p }) });
    for (const u of units) {
      const copies = Math.floor(rho) + (this.o.rand() < rho - Math.floor(rho) ? 1 : 0);
      // links with the least waiting first, so a clogged seed is skipped rather than made later
      const order = shuffle(eligible, this.o.rand).sort((a, b) => a.link.buffered() - b.link.buffered());
      let sent = 0;
      for (const st of order) {
        if (sent >= copies) break;
        if (st.link.buffered() > this.high()) continue;
        this.send(st, u.bytes);
        st.has.add(unit(id, u.idx));
        sent++;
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
    if (w.pieces > (this.o.inboundPiecesPerSec ?? 1500) || w.bytes > (this.o.inboundBytesPerSec ?? 16_000_000)) {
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
    const fs: FrameState = { manifest: m, manifestBytes: bytes.slice(), pieces: new Array(m.hashes.length), parity: new Map(), got: 0, complete: false, at: this.now, bytes: 0, asks: 0, lastAsk: 0 };
    this.store(id, fs, !!(m.flags & FLAG_KEY));
    st.sentManifest.add(id);
    for (const p of this.buf.take(id, this.now)) await this.acceptPiece(fs, p.index, p.data, p.from);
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
    const g = Math.floor(index / PARITY_GROUP);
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
    const from = g * PARITY_GROUP, to = Math.min(fs.pieces.length, from + PARITY_GROUP);
    const have = fs.pieces.slice(from, to);
    const missing = have.map((p, i) => (p ? -1 : i)).filter(i => i >= 0);
    if (missing.length !== 1) return;
    const idx = from + missing[0];
    const size = pieceLength(fs.manifest.length, idx, fs.pieces.length);
    const r = repairOne(have, parity, size);
    if (!r) return;
    if (!(await pieceMatches(fs.manifest, idx, r.data))) return;
    if (fs.pieces[idx]) return;
    fs.pieces[idx] = r.data;
    fs.got++;
    fs.bytes += r.data.length;
    this.bytes += r.data.length;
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
        for (let g = 0; g * PARITY_GROUP < fs.pieces.length; g++) st.has.add(unit(id, PARITY_BASE + g));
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
      for (const k of [...st.has]) if (Math.floor(k / 1024) >= this.lastKeyId) st.has.delete(k);
      for (const id of [...st.sentManifest]) if (id >= this.lastKeyId) st.sentManifest.delete(id);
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

  // The newest piece a random neighbor lacks, up to the budget. Called on every arrival and every tick.
  schedule(): void {
    if (this.closed || !this.canForward()) return;
    const ids = [...this.frames.keys()].filter(id => this.frames.get(id)!.got > 0 || this.frames.get(id)!.complete).sort((a, b) => b - a);
    const recent = ids.slice(0, 16);
    for (const st of shuffle([...this.links.values()], this.o.rand)) {
      // The sharer pushes new frames itself (pushFromSharer); here it only serves neighbors being brought up from a keyframe
      if (this.isSharer && st.gopFrom == null) continue;
      if (st.link.buffered() > this.high()) continue;
      // A neighbor being brought up from a keyframe is served oldest first, then it joins the newest-first rule
      const order = st.gopFrom != null ? ids.filter(id => id >= st.gopFrom! && id <= st.gopTo && !((this.frames.get(id)!.manifest.flags) & FLAG_AUDIO)).sort((a, b) => a - b) : recent;
      let sentAny = false;
      let behind = false;
      for (const id of order) {
        const fs = this.frames.get(id)!;
        if (fs.manifest.layer > this.eff(st)) continue;
        for (let i = 0; i < fs.pieces.length; i++) {
          const p = fs.pieces[i];
          if (!p) { if (st.gopFrom != null) behind = true; continue; }
          if (st.has.has(unit(id, i))) continue;
          if (st.link.buffered() > this.high()) { behind = true; break; }
          if (!this.take(p.length)) return;
          if (!st.sentManifest.has(id)) { this.send(st, fs.manifestBytes); st.sentManifest.add(id); }
          this.send(st, encodePiece({ streamId: this.o.streamId, frameId: id, index: i, count: fs.pieces.length, layer: fs.manifest.layer, data: p }));
          st.has.add(unit(id, i));
          sentAny = true;
        }
        // parity goes after the pieces; it helps the neighbor only where it lost one
        for (const [g, par] of fs.parity) {
          if (st.has.has(unit(id, PARITY_BASE + g)) || !fs.complete) continue;
          if (!this.take(par.length)) return;
          this.send(st, encodeParity({ frameId: id, group: g, data: par }));
          st.has.add(unit(id, PARITY_BASE + g));
        }
      }
      if (st.gopFrom != null && !behind && !sentAny) st.gopFrom = null;
    }
  }

  // ─── Frames: cache and order ──────────────────────────────────────────────

  private store(id: number, fs: FrameState, key: boolean): void {
    this.frames.set(id, fs);
    if (id > this.newestId) this.newestId = id;
    if (fs.complete) this.bytes += fs.bytes;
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
    if (this.now - this.lastKeyAsk < 400) return;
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
      const missing = fs.pieces.map((p, i) => (p ? -1 : i)).filter(i => i >= 0).slice(0, 64);
      const holders = [...this.links.values()].filter(s => s.completeIds.has(id));
      const pool = holders.length ? holders : [...this.links.values()];
      if (!pool.length) continue;
      const st = pool[Math.floor(this.o.rand() * pool.length)];
      fs.asks++; fs.lastAsk = now;
      this.stats.requested++;
      this.send(st, encodeReq({ frameId: id, pieces: missing, deadlineMs: 200 }));
    }
    // Pieces that waited for a manifest which never came: ask for it
    // (the request names the frame; the answer starts with its manifest)
    // handled by the buffer expiring: the pieces are simply asked for again once the manifest is known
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

function pieceLength(total: number, index: number, count: number): number {
  return index < count - 1 ? PIECE_PAYLOAD : total - index * PIECE_PAYLOAD;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function shuffle<T>(list: T[], rand: () => number): T[] {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

