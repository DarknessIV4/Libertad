// Direct connections between Libertad clients that carry file pieces (see core/file-transfer.ts).
// The one who wants pieces offers, the one who has them answers; both messages travel as
// plugin data through Mumble, which also tells us who is really on the other end. Each pair
// may end up with two connections (one offered by each side); either one is used for sending.
import { gathered, logIceFailure } from '../lib/ice.ts';
import { FRAME_BYTES, FRAME_PIECE, FRAME_DONE, FRAME_PROFILE, FRAME_CONTROL, encodeFrame, decodeFrame, type RateLimiter } from './file-transfer.ts';

// Data channel buffer: sending pauses above HIGH and goes on below LOW
const HIGH = 4 * 1024 * 1024;
const LOW = 1024 * 1024;
// Pieces being received at once on one connection
const MAX_OPEN = 16;
const CONNECT_MS = 20000;
const MAX_CONNS = 32;
const MAX_SDP = 20000;
// After a failed attempt the peer is served through the server for a while, then a new attempt is made. Short, because a
// person who has just changed a setting (STUN, relay) or been asked to try again should not wait two minutes for it to count.
const RETRY_MS = 30000;
// A channel that is full and takes nothing for this long is dead (the path under it stopped); it is closed so pieces go another way
// and a new connection is made, instead of the sender waiting on it for ever
const STALL_MS = 12000;
// ICE says "disconnected" when the path stopped answering. It often comes back, but not for ever
const DISCONNECTED_MS = 8000;
// A relayed connection is tried again as a direct one when a new transfer starts and it is at least this old (the NAT may let a
// direct one through now, and a connection that was fast when it opened can end up on a relay after the network changed)
const RELAY_RECHECK_MS = 60000;

export interface P2PHost {
  config(): Promise<RTCConfiguration>;
  signal(to: number, type: 'offer' | 'answer', file: string, sdp: string): void;
  // The size of the piece we are waiting for from this person, or null when we asked for none
  expect(from: number, file: string, piece: number): number | null;
  piece(from: number, file: string, piece: number, bytes: Uint8Array): void;
  done(from: number, file: string): void;
  known(session: number): boolean;
  // The person's profile arrived on the direct channel / a file-transfer message did / a channel to them opened
  profile(from: number, text: string): void;
  control(from: number, packet: Uint8Array): void;
  opened(peer: number): void;
  // A connection closed: what was sent on it (by its id, see connId) is lost with it
  lost?(conn: string): void;
}

let nextConn = 1;

interface Conn {
  id: string;
  peer: number;
  role: 'out' | 'in';
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  open: boolean;
  born: number;
  last: number;
  // Found by report(): the selected route goes through a relay (TURN), which is only as fast as that server
  relayed: boolean;
  partial: Map<string, { bytes: Uint8Array; got: number }>;
}

const MAX_PROFILE = 4000;
const ENC = new TextEncoder();
const DEC = new TextDecoder();


export class FileP2P {
  private peers = new Map<number, { out?: Conn; in?: Conn }>();
  private failedUntil = new Map<number, number>();
  private waiters = new Map<number, Set<() => void>>();
  private sweep: ReturnType<typeof setInterval>;
  private closed = false;
  private host: P2PHost;

  constructor(host: P2PHost) {
    this.host = host;
    this.sweep = setInterval(() => this.idle(), 15000);
  }

  private pick(peer: number): Conn | null {
    const e = this.peers.get(peer);
    if (e?.out?.open) return e.out;
    if (e?.in?.open) return e.in;
    return null;
  }

  isOpen(peer: number): boolean {
    return !!this.pick(peer);
  }

  // Names the connection pieces to this person go on now, or null when none is open. A new connection to the same person
  // has a new name, so what the sender remembers about the old one does not apply to it.
  connId(peer: number): string | null {
    return this.pick(peer)?.id ?? null;
  }

  // A connection to this person is open or being made
  trying(peer: number): boolean {
    const e = this.peers.get(peer);
    return !!(e?.out || e?.in);
  }

  // true once a connection is open; false when none comes within the time or recently failed
  async waitOpen(peer: number, ms: number): Promise<boolean> {
    if (this.isOpen(peer)) return true;
    if ((this.failedUntil.get(peer) ?? 0) > Date.now()) return false;
    const ok = await new Promise<boolean>(resolve => {
      let set = this.waiters.get(peer);
      if (!set) this.waiters.set(peer, set = new Set());
      const wake = () => { clearTimeout(timer); set!.delete(wake); resolve(this.isOpen(peer)); };
      const timer = setTimeout(wake, ms);
      set.add(wake);
    });
    if (!ok && !this.trying(peer)) this.failedUntil.set(peer, Date.now() + RETRY_MS);
    return ok;
  }

  private wake(peer: number): void {
    for (const w of [...this.waiters.get(peer) ?? []]) w();
  }

  private gathered(pc: RTCPeerConnection): Promise<void> {
    return gathered(pc);
  }

  private make(peer: number, role: 'out' | 'in', config: RTCConfiguration): Conn {
    const pc = new RTCPeerConnection(config);
    const dc = pc.createDataChannel('file', { negotiated: true, id: 0, ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW;
    const c: Conn = { id: `c${nextConn++}`, peer, role, pc, dc, open: false, born: Date.now(), last: Date.now(), relayed: false, partial: new Map() };
    const e = this.peers.get(peer) ?? {};
    this.peers.set(peer, e);
    const old = e[role];
    e[role] = c;
    if (old) this.shut(old, false);
    dc.addEventListener('open', () => {
      c.open = true;
      c.last = Date.now();
      this.failedUntil.delete(peer);
      this.wake(peer);
      this.host.opened(peer);
      void this.report(c);
    });
    dc.addEventListener('close', () => this.shut(c));
    dc.addEventListener('message', ev => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      c.last = Date.now();
      this.frame(c, new Uint8Array(ev.data));
    });
    pc.addEventListener('connectionstatechange', () => {
      // The reason goes to the console before the connection is closed (its statistics are gone after that)
      if (pc.connectionState === 'failed') void logIceFailure('[FileP2P]', pc, `${role}, person ${peer}`).finally(() => this.shut(c));
      else if (pc.connectionState === 'closed') this.shut(c);
      else if (pc.connectionState === 'disconnected') {
        // The path stopped answering. Chromium may find another one by itself; if it has not within a few seconds the connection is of no use,
        // and one that stays open but carries nothing is worse than none: pieces would wait on it instead of taking the other road
        setTimeout(() => { if (c.open && pc.connectionState === 'disconnected') this.shut(c); }, DISCONNECTED_MS);
      }
    });
    // An attempt that goes nowhere is dropped, and the person is served through the server for a while
    setTimeout(() => {
      void (async () => {
        if (c.open || this.peers.get(peer)?.[role] !== c) return;
        await logIceFailure('[FileP2P]', pc, `${role}, person ${peer}, nothing within ${CONNECT_MS / 1000} s`);
        if (c.open || this.peers.get(peer)?.[role] !== c) return;
        this.shut(c);
        if (!this.pick(peer)) this.failedUntil.set(peer, Date.now() + RETRY_MS);
        this.wake(peer);
      })();
    }, CONNECT_MS);
    return c;
  }

  // Says in the console which road the connection really takes: a relayed one is as fast as the
  // relay server, and that is the usual reason for a direct transfer being slow
  private async report(c: Conn): Promise<void> {
    try {
      const stats = await c.pc.getStats();
      let pair: any;
      stats.forEach((s: any) => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
      if (!pair) stats.forEach((s: any) => { if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated) pair = s; });
      const local = pair && stats.get(pair.localCandidateId) as any;
      const remote = pair && stats.get(pair.remoteCandidateId) as any;
      if (!local) return;
      const via = `${local.candidateType}${local.relayProtocol ? `/${local.relayProtocol}` : `/${local.protocol}`} to ${remote?.candidateType ?? '?'}`;
      console.info(`[FileP2P] direct connection to ${c.peer} (${c.role}) via ${via}`);
      c.relayed = local.candidateType === 'relay' || remote?.candidateType === 'relay';
      if (c.relayed) console.warn('[FileP2P] this connection is relayed, so it is only as fast as the relay server');
    } catch { /* stats unavailable */ }
  }

  private shut(c: Conn, forget = true): void {
    if (c.open) this.host.lost?.(c.id);
    c.open = false;
    try { c.pc.close(); } catch { /* already closed */ }
    const e = this.peers.get(c.peer);
    if (forget && e && e[c.role] === c) {
      delete e[c.role];
      if (!e.out && !e.in) this.peers.delete(c.peer);
    }
    this.wake(c.peer);
  }

  // We want pieces from this person: offer a connection
  async connect(peer: number, file: string): Promise<void> {
    if (this.closed || !this.host.known(peer)) return;
    // Only a connection that is open and direct (or young) is kept: a relayed one is replaced by a new try
    const open = this.pick(peer);
    if (open) {
      if (!open.relayed || Date.now() - open.born < RELAY_RECHECK_MS) return;
      this.shut(open);
    } else if (this.peers.get(peer)?.out) return;
    if ((this.failedUntil.get(peer) ?? 0) > Date.now() || this.count() >= MAX_CONNS) return;
    let c: Conn | undefined;
    try {
      c = this.make(peer, 'out', await this.host.config());
      const cc = c;
      await cc.pc.setLocalDescription(await cc.pc.createOffer());
      await this.gathered(cc.pc);
      if (this.peers.get(peer)?.out === cc && cc.pc.localDescription) this.host.signal(peer, 'offer', file, cc.pc.localDescription.sdp);
    } catch {
      if (c) this.shut(c);
    }
  }

  async onOffer(peer: number, file: string, sdp: string): Promise<void> {
    if (this.closed || !this.host.known(peer) || sdp.length > MAX_SDP) return;
    if (!this.peers.get(peer)?.in && this.count() >= MAX_CONNS) return;
    let c: Conn | undefined;
    try {
      c = this.make(peer, 'in', await this.host.config());
      const cc = c;
      await cc.pc.setRemoteDescription({ type: 'offer', sdp });
      await cc.pc.setLocalDescription(await cc.pc.createAnswer());
      await this.gathered(cc.pc);
      if (this.peers.get(peer)?.in === cc && cc.pc.localDescription) this.host.signal(peer, 'answer', file, cc.pc.localDescription.sdp);
    } catch {
      if (c) this.shut(c);
    }
  }

  async onAnswer(peer: number, sdp: string): Promise<void> {
    const c = this.peers.get(peer)?.out;
    if (!c || sdp.length > MAX_SDP || c.pc.signalingState !== 'have-local-offer') return;
    try {
      await c.pc.setRemoteDescription({ type: 'answer', sdp });
    } catch {
      this.shut(c);
    }
  }

  private count(): number {
    let n = 0;
    for (const e of this.peers.values()) n += (e.out ? 1 : 0) + (e.in ? 1 : 0);
    return n;
  }

  // ─── Receiving ───────────────────────────────────────────────────────────

  private frame(c: Conn, data: Uint8Array): void {
    if (data.length > FRAME_BYTES + 400) return;
    if (data[0] === FRAME_PROFILE) return this.host.profile(c.peer, DEC.decode(data.subarray(1, 1 + MAX_PROFILE)));
    if (data[0] === FRAME_CONTROL) return this.host.control(c.peer, data.slice(1));
    const f = decodeFrame(data);
    if (!f) return;
    if (f.kind === FRAME_DONE) return this.host.done(c.peer, f.file);
    const key = `${f.file}:${f.piece}`;
    let part = c.partial.get(key);
    if (!part) {
      if (f.offset !== 0) return;
      const size = this.host.expect(c.peer, f.file, f.piece);
      if (size == null || size < 1) return;
      // The sender works on a few pieces side by side (SEND_LANES in file-transfer.ts); more open ones than this means something is wrong
      if (c.partial.size >= MAX_OPEN) c.partial.clear();
      c.partial.set(key, part = { bytes: new Uint8Array(size), got: 0 });
    }
    // Frames arrive in order on this channel; anything else is not from a sender that follows the rules
    if (f.offset !== part.got || part.got + f.bytes.length > part.bytes.length || !f.bytes.length) {
      c.partial.delete(key);
      return;
    }
    part.bytes.set(f.bytes, part.got);
    part.got += f.bytes.length;
    if (part.got === part.bytes.length) {
      c.partial.delete(key);
      this.host.piece(c.peer, f.file, f.piece, part.bytes);
    }
  }

  // ─── Sending ─────────────────────────────────────────────────────────────

  // Pauses while the channel has plenty queued, so memory stays small and the limit is felt at once
  private async room(c: Conn): Promise<boolean> {
    let stuck = 0;
    let lastBuffered = c.dc.bufferedAmount;
    while (c.dc.readyState === 'open' && c.dc.bufferedAmount > HIGH) {
      // Nothing has left the buffer for a long time: the path is dead although the channel still says open
      if (c.dc.bufferedAmount < lastBuffered) stuck = 0;
      else if (++stuck * 500 >= STALL_MS) { console.warn(`[FileP2P] connection to ${c.peer} carries nothing, closing it`); this.shut(c); return false; }
      lastBuffered = c.dc.bufferedAmount;
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); c.dc.removeEventListener('bufferedamountlow', done); resolve(); };
        const timer = setTimeout(done, 500);
        c.dc.addEventListener('bufferedamountlow', done);
      });
    }
    return c.dc.readyState === 'open';
  }

  // Sends a piece in frames, each first paid for to the limiter; false when it could not be sent
  async send(peer: number, file: string, piece: number, bytes: Uint8Array, limiter: RateLimiter, alive: () => boolean): Promise<boolean> {
    const c = this.pick(peer);
    if (!c) return false;
    try {
      // One buffer for every frame of the piece: the header is written once and only the offset and the bytes change (the channel copies
      // what it is given when send() is called, so the buffer may be used again right away)
      const id = ENC.encode(file);
      const head = 10 + id.length;
      const frame = new Uint8Array(head + Math.min(FRAME_BYTES, bytes.length));
      frame[0] = FRAME_PIECE;
      frame[1] = id.length;
      frame.set(id, 2);
      const view = new DataView(frame.buffer);
      view.setUint32(2 + id.length, piece, false);
      for (let at = 0; at < bytes.length; at += FRAME_BYTES) {
        const n = Math.min(FRAME_BYTES, bytes.length - at);
        if (!limiter.unlimited) await limiter.take(n, alive);
        if (!alive()) return false;
        if (c.dc.bufferedAmount > HIGH && !await this.room(c)) return false;
        if (c.dc.readyState !== 'open') return false;
        view.setUint32(6 + id.length, at, false);
        frame.set(bytes.subarray(at, at + n), head);
        c.dc.send((n === frame.length - head ? frame : frame.subarray(0, head + n)) as Uint8Array<ArrayBuffer>);
      }
      c.last = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  // Text and messages that go straight to the person, not through the server; false when no channel is open
  sendProfile(peer: number, text: string): boolean {
    return this.sendRaw(peer, FRAME_PROFILE, ENC.encode(text.slice(0, MAX_PROFILE)));
  }
  sendControl(peer: number, packet: Uint8Array): boolean {
    return this.sendRaw(peer, FRAME_CONTROL, packet);
  }
  private sendRaw(peer: number, kind: number, bytes: Uint8Array): boolean {
    const c = this.pick(peer);
    if (!c) return false;
    try {
      const out = new Uint8Array(1 + bytes.length);
      out[0] = kind;
      out.set(bytes, 1);
      c.dc.send(out as Uint8Array<ArrayBuffer>);
      return true;
    } catch {
      return false;
    }
  }
  openPeers(): number[] {
    return [...this.peers.keys()].filter(p => this.isOpen(p));
  }

  // Comes after the pieces on the same channel, so it cannot overtake them
  sendDone(peer: number, file: string): boolean {
    const c = this.pick(peer);
    if (!c) return false;
    try {
      c.dc.send(encodeFrame(FRAME_DONE, file) as Uint8Array<ArrayBuffer>);
      return true;
    } catch {
      return false;
    }
  }

  // ─── Upkeep ──────────────────────────────────────────────────────────────

  private idle(): void {
    const now = Date.now();
    for (const e of [...this.peers.values()]) {
      for (const c of [e.out, e.in]) {
        // An open channel stays until the person leaves: it carries their profile as it changes
        if (c && !c.open && now - c.born > CONNECT_MS * 2) this.shut(c);
      }
    }
  }

  drop(peer: number): void {
    const e = this.peers.get(peer);
    if (e) for (const c of [e.out, e.in]) if (c) this.shut(c);
    this.failedUntil.delete(peer);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.sweep);
    for (const peer of [...this.peers.keys()]) this.drop(peer);
  }
}

