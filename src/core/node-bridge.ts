// The swarm node runs in a worker (item 8 of the screen-share review): checking and hashing pieces, signing and cutting frames,
// choosing what to send to whom, the repair requests. None of it touches the page, and at 1100-byte pieces it is thousands of
// small steps a second that would otherwise compete with the page's own work (this was the late-frame jank in the stream tests).
// What stays on the page is what only the page can do: the data channels (an RTCDataChannel is not usable from a worker in every
// browser), the decoder and the sound, and the signaling.
//
// This file is the seam between the two, with no browser objects in it, so the whole protocol runs in Node
// (test/node-bridge.test.ts): `NodeEngine` is the worker's side and wraps the SwarmNode, `NodeClient` is the page's side and has
// the methods of the node that the glue code calls. They talk through a `Port` (a Worker's port, or a pair of in-process queues
// when no worker can be had).
import { SwarmNode, type Frame, type Link, type NodeOptions } from './swarm.ts';
import { StreamVerifier, newStreamKey, randomStreamId, type Alg, type StreamKey } from './swarm-auth.ts';

export interface Port {
  post(m: unknown, transfer?: Transferable[]): void;
  onMessage(fn: (m: unknown) => void): void;
}

// A link on the page's side: what the glue code has for a data channel
export interface PageLink {
  send(b: Uint8Array): void;
  buffered(): number;
  // the channel's buffer went down (bufferedamountlow)
  onLow?(cb: () => void): void;
}

export type NodeStats = SwarmNode['stats'];

export type Init =
  | { role: 'view'; stream: Uint8Array; alg: Alg; pub: Uint8Array; forwardBps: number }
  | { role: 'host'; rho: number; pieceSize: number };

// `info`: what the engine's owner has to tell the page when it is up (the sharer's encoder choice)
export interface Ready { streamId: Uint8Array; alg: Alg; pub: Uint8Array; info?: unknown }

// A frame on its way between the two sides: the bytes travel as an ArrayBuffer (moved, not copied)
interface WireFrame { id: number; key: boolean; layer: number; ts: number; dep: number; audio?: boolean; data: ArrayBuffer }

export type ToEngine =
  | { t: 'link'; id: number; cap: number }
  | { t: 'unlink'; id: number }
  | { t: 'rx'; id: number; b: ArrayBuffer }
  // what the page knows of the send queues: per link the bytes it has handed to the channel so far, and what the channel holds
  | { t: 'buf'; items: { id: number; acked: number; buffered: number }[] }
  | { t: 'low'; id: number }
  | { t: 'ceil'; id: number; cap: number }
  | { t: 'fwd'; bps: number }
  | { t: 'askKey' }
  // the sharer: the screen shows nothing new (or moves again)
  | { t: 'idle'; v: boolean }
  // sound from the page; the id is the engine's to give (picture and sound share one numbering)
  | { t: 'publish'; f: Omit<WireFrame, 'id'> & { id?: number } }
  | { t: 'close' };

export type FromEngine =
  | { t: 'ready'; streamId: Uint8Array; alg: Alg; pub: Uint8Array; info?: unknown }
  | { t: 'tx'; items: { id: number; b: ArrayBuffer }[] }
  | { t: 'drop'; id: number; why: string; banned: boolean }
  | { t: 'strike'; id: number }
  | { t: 'frame'; f: WireFrame }
  | { t: 'state'; stats: NodeStats; received: [number, number][]; banned: number[]; links: number; extra?: unknown }
  | { t: 'overload'; why: string }
  | { t: 'failed'; why: string };

const own = (u: Uint8Array): ArrayBuffer => (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength ? u.buffer : u.slice().buffer) as ArrayBuffer;

// ─── The worker's side ──────────────────────────────────────────────────────

interface Proxy { sent: number; acked: number; buffered: number; low: (() => void) | null }

export interface EngineHooks {
  // the sharer's encoder should make a keyframe
  requestEncoderKey?: () => void;
  // what the page may want to see besides the node's own numbers (the encoder's, on the sharer)
  extra?: () => unknown;
  // the screen is idle / moves again (the sharer's encoder follows)
  idle?: (v: boolean) => void;
  // the engine is closed
  closed?: () => void;
}

export class NodeEngine {
  readonly node: SwarmNode;
  readonly streamKey: StreamKey | null;
  private port: Port;
  private proxies = new Map<number, Proxy>();
  private known = new Set<number>();
  private out: { id: number; b: ArrayBuffer }[] = [];
  private flushing = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private closed = false;
  private nextId = 0;
  private hooks: EngineHooks;

  private constructor(port: Port, init: Init, key: StreamKey | null, streamId: Uint8Array, hooks: EngineHooks) {
    this.port = port;
    this.hooks = hooks;
    this.streamKey = key;
    const common: NodeOptions = {
      now: () => Date.now(), streamId,
      onDrop: (id, why) => { this.post({ t: 'drop', id, why, banned: this.node.isBanned(id) }); },
      onStrike: id => this.post({ t: 'strike', id })
    };
    if (init.role === 'host') {
      this.node = new SwarmNode({
        ...common, key: key!, epoch: 1, rho: init.rho, pieceSize: init.pieceSize,
        requestEncoderKey: () => this.hooks.requestEncoderKey?.()
      });
    } else {
      this.node = new SwarmNode({
        ...common, verifier: new StreamVerifier(streamId, init.alg, init.pub), forwardBps: init.forwardBps,
        onFrame: f => this.deliver(f)
      });
    }
    port.onMessage(m => this.handle(m as ToEngine));
    // The node's own clock: the pieces that did not come, the keyframe that has to be asked for, the repairs
    this.timers.push(setInterval(() => { if (!this.closed) this.node.tick(); }, 50));
    this.timers.push(setInterval(() => this.state(), 250));
  }

  static async create(port: Port, init: Init, hooks: EngineHooks = {}, info?: unknown): Promise<NodeEngine> {
    let key: StreamKey | null = null;
    let streamId: Uint8Array;
    if (init.role === 'host') { key = await newStreamKey(); streamId = randomStreamId(); } else streamId = init.stream;
    const e = new NodeEngine(port, init, key, streamId, hooks);
    port.post({ t: 'ready', streamId, alg: init.role === 'host' ? key!.alg : init.alg, pub: init.role === 'host' ? key!.publicKey : init.pub, info } satisfies FromEngine);
    return e;
  }

  // The next frame number (picture and sound of the sharer share one numbering)
  alloc(): number { return this.nextId++; }

  private post(m: FromEngine, transfer?: Transferable[]): void { if (!this.closed) this.port.post(m, transfer); }

  private deliver(f: Frame): void {
    const data = own(f.data);
    this.post({ t: 'frame', f: { id: f.id, key: f.key, layer: f.layer, ts: f.ts, dep: f.dep, audio: f.audio, data } }, [data]);
  }

  private flush(): void {
    this.flushing = false;
    if (!this.out.length || this.closed) return;
    const items = this.out;
    this.out = [];
    this.port.post({ t: 'tx', items } satisfies FromEngine, items.map(i => i.b));
  }

  private link(id: number): Link {
    const p: Proxy = { sent: 0, acked: 0, buffered: 0, low: null };
    this.proxies.set(id, p);
    return {
      id,
      // The node hands over bytes it may keep (a manifest goes to many links), so each send is a copy that moves
      send: b => {
        p.sent += b.length;
        this.out.push({ id, b: b.slice().buffer as ArrayBuffer });
        // one message for everything the node sent in this turn
        if (!this.flushing) { this.flushing = true; queueMicrotask(() => this.flush()); }
      },
      // What the channel holds: what the page last said, and what has been sent since that it has not yet handed over
      buffered: () => Math.max(0, p.buffered + (p.sent - p.acked)),
      onLow: cb => { p.low = cb; }
    };
  }

  // A message from the page (also the ones that waited while the engine was being made)
  handle(m: ToEngine): void {
    if (this.closed) return;
    switch (m.t) {
      case 'link':
        this.known.add(m.id);
        if (!this.node.addLink(this.link(m.id), m.cap)) { this.proxies.delete(m.id); this.post({ t: 'drop', id: m.id, why: 'refused', banned: this.node.isBanned(m.id) }); }
        break;
      case 'unlink': this.node.removeLink(m.id); this.proxies.delete(m.id); break;
      case 'rx': void this.node.receive(m.id, new Uint8Array(m.b)); break;
      case 'buf':
        for (const i of m.items) { const p = this.proxies.get(i.id); if (p) { p.acked = i.acked; p.buffered = i.buffered; } }
        break;
      case 'low': this.proxies.get(m.id)?.low?.(); break;
      case 'ceil': this.node.setCeiling(m.id, m.cap); break;
      case 'fwd': this.node.setForwardBps(m.bps); break;
      case 'askKey': this.node.askKey(); break;
      case 'idle': this.hooks.idle?.(m.v); break;
      case 'publish': {
        const f = m.f;
        void this.node.publish({ id: f.id ?? this.alloc(), key: f.key, layer: f.layer, ts: f.ts, dep: f.dep, audio: f.audio, data: new Uint8Array(f.data) });
        break;
      }
      case 'close': this.close(); break;
    }
  }

  // The numbers the page shows and asks (every quarter second, and when a link is dropped)
  private state(): void {
    if (this.closed) return;
    const banned = [...this.known].filter(id => this.node.isBanned(id));
    this.post({ t: 'state', stats: { ...this.node.stats }, received: this.node.receivedFrom(), banned, links: this.node.linkCount, extra: this.hooks.extra?.() });
  }

  overload(why: string): void { this.post({ t: 'overload', why }); }

  close(): void {
    if (this.closed) return;
    this.state();
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.node.close();
    this.hooks.closed?.();
  }
}

// ─── The page's side ────────────────────────────────────────────────────────

export interface ClientHooks {
  onFrame?(f: Frame): void;
  onDrop?(id: number, why: string): void;
  onStrike?(id: number): void;
  onOverload?(why: string): void;
  // the engine could not start (the encoder of a sharer; `why` says what)
  onFailed?(why: string): void;
}

export class NodeClient {
  private port: Port;
  private hooks: ClientHooks;
  private links = new Map<number, { link: PageLink; cap: number; sent: number; reported: number }>();
  private ceilings = new Map<number, number>();
  private fwd: number | null = null;
  private banned = new Set<number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  ready: Ready | null = null;
  failed: string | null = null;
  // as of the last report from the engine
  stats: NodeStats = { bytesIn: 0, bytesOut: 0, dupPieces: 0, badPieces: 0, badManifests: 0, repaired: 0, requested: 0, keyAsks: 0, encoderKeys: 0, delivered: 0, dropped: 0, gopServed: 0, held: 0, heldDropped: 0 };
  private received: [number, number][] = [];
  linkCount = 0;
  extra: unknown = undefined;
  private waiters: ((r: Ready | null) => void)[] = [];

  constructor(port: Port, hooks: ClientHooks = {}) {
    this.port = port;
    this.hooks = hooks;
    port.onMessage(m => this.onMessage(m as FromEngine));
    // The engine only knows what the page says about a channel's queue: it is said again while there is something in it
    this.timer = setInterval(() => this.report(false), 20);
  }

  // Resolves when the engine is up, or null when it could not start (`failed` says why)
  whenReady(): Promise<Ready | null> {
    if (this.ready || this.failed) return Promise.resolve(this.ready);
    return new Promise(r => this.waiters.push(r));
  }

  private settle(): void { for (const w of this.waiters.splice(0)) w(this.ready); }

  // Everything the engine was told that it needs again if it is started anew (a worker that could not load)
  replay(): void {
    for (const [id, l] of this.links) { this.post({ t: 'link', id, cap: l.cap }); const c = this.ceilings.get(id); if (c != null) this.post({ t: 'ceil', id, cap: c }); }
    if (this.fwd != null) this.post({ t: 'fwd', bps: this.fwd });
  }

  setPort(port: Port): void { this.port = port; port.onMessage(m => this.onMessage(m as FromEngine)); }

  private post(m: ToEngine, transfer?: Transferable[]): void { if (!this.closed) this.port.post(m, transfer); }

  private onMessage(m: FromEngine): void {
    if (this.closed) return;
    switch (m.t) {
      case 'ready': this.ready = { streamId: m.streamId, alg: m.alg, pub: m.pub, info: m.info }; this.settle(); break;
      case 'failed':
        this.failed = m.why;
        this.hooks.onFailed?.(m.why);
        // The hook may have started the engine anew (a worker that lacked the encoder's APIs: EngineHandle moves it to the page and
        // calls reset()). Whoever waits for the engine must keep waiting for that one, not be told that it failed.
        if (this.failed !== null) this.settle();
        break;
      case 'tx': {
        const touched = new Set<number>();
        for (const i of m.items) {
          const l = this.links.get(i.id);
          if (!l) continue;
          const b = new Uint8Array(i.b);
          l.sent += b.length;
          touched.add(i.id);
          try { l.link.send(b); } catch { /* a channel that closed: the glue code hears of it from the channel */ }
        }
        this.report(true, touched);
        break;
      }
      case 'drop': if (m.banned) this.banned.add(m.id); this.hooks.onDrop?.(m.id, m.why); break;
      case 'strike': this.hooks.onStrike?.(m.id); break;
      case 'frame': this.hooks.onFrame?.({ id: m.f.id, key: m.f.key, layer: m.f.layer, ts: m.f.ts, dep: m.f.dep, audio: m.f.audio, data: new Uint8Array(m.f.data) }); break;
      case 'state': {
        this.stats = m.stats; this.received = m.received; this.linkCount = m.links; this.extra = m.extra;
        for (const id of m.banned) this.banned.add(id);
        break;
      }
      case 'overload': this.hooks.onOverload?.(m.why); break;
    }
  }

  // Tells the engine what the channels hold. `only`: the links that were just sent on (all that have something in them otherwise)
  private report(now: boolean, only?: Set<number>): void {
    if (this.closed) return;
    const items: { id: number; acked: number; buffered: number }[] = [];
    for (const [id, l] of this.links) {
      if (only && !only.has(id)) continue;
      let buffered = 0;
      try { buffered = l.link.buffered(); } catch { /* closed */ }
      // an idle link that has nothing in it and was said to have nothing needs no message
      if (!now && buffered === 0 && l.reported === 0) continue;
      l.reported = buffered;
      items.push({ id, acked: l.sent, buffered });
    }
    if (items.length) this.post({ t: 'buf', items });
  }

  // ─── What the glue code calls: the methods of a SwarmNode that it used ───

  addLink(id: number, link: PageLink, cap = 3): void {
    if (this.banned.has(id)) { queueMicrotask(() => this.hooks.onDrop?.(id, 'refused')); return; }
    this.links.set(id, { link, cap, sent: 0, reported: 0 });
    link.onLow?.(() => { this.report(true, new Set([id])); this.post({ t: 'low', id }); });
    this.post({ t: 'link', id, cap });
  }
  removeLink(id: number): void {
    if (!this.links.delete(id)) return;
    this.ceilings.delete(id);
    this.post({ t: 'unlink', id });
  }
  receive(id: number, bytes: Uint8Array | ArrayBuffer): void {
    if (!this.links.has(id)) return;
    const b = bytes instanceof Uint8Array ? own(bytes) : bytes;
    this.post({ t: 'rx', id, b }, [b]);
  }
  setCeiling(id: number, cap: number): void { this.ceilings.set(id, cap); this.post({ t: 'ceil', id, cap }); }
  setForwardBps(bps: number): void { this.fwd = bps; this.post({ t: 'fwd', bps }); }
  askKey(): void { this.post({ t: 'askKey' }); }
  isBanned(id: number): boolean { return this.banned.has(id); }
  receivedFrom(): [number, number][] { return this.received; }
  // sound (the sharer's): the engine numbers it with the picture
  publishAudio(f: { key: boolean; layer: number; ts: number; dep: number; data: Uint8Array }): void {
    const data = own(f.data);
    this.post({ t: 'publish', f: { key: f.key, layer: f.layer, ts: f.ts, dep: f.dep, audio: true, data } }, [data]);
  }
  hasLink(id: number): boolean { return this.links.has(id); }
  setIdle(v: boolean): void { this.post({ t: 'idle', v }); }

  // The engine is started anew (the worker could not be loaded): it is not ready, and what it was told is told again by replay()
  reset(): void { this.ready = null; this.failed = null; }

  close(): void {
    if (this.closed) return;
    this.post({ t: 'close' });
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.links.clear();
  }
}
