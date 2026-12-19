// A small simulated network for the swarm node: virtual time, per-link latency, loss and capacity. Not a test itself.
import { SwarmNode, type Frame, type Link, type NodeOptions } from '../src/core/swarm.ts';
import { newStreamKey, randomStreamId, StreamVerifier, type StreamKey } from '../src/core/swarm-auth.ts';
import { NO_DEP, T_PIECE } from '../src/core/swarm-frames.ts';

export function rng(seed: number) { return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32; }

interface Msg { at: number; from: number; to: number; bytes: Uint8Array; seq: number }
// `mtu`: the bytes one packet carries. When it is set, a message is lost when ANY of its packets is (what an unreliable SCTP channel does
// with a message that is cut into packets), so the chance of losing it is 1 - (1 - loss) ^ packets
export interface Edge { latency: number; loss: number; capBps: number; mtu?: number }

export class Net {
  time = 0;
  rand: () => number;
  private queue: Msg[] = [];
  private seq = 0;
  private busy = new Map<string, number>();
  private edges = new Map<string, Edge>();
  nodes = new Map<number, SwarmNode>();
  dead = new Set<number>();
  // a tamper function per sender: returns the bytes to send instead
  tamper = new Map<number, (b: Uint8Array) => Uint8Array>();
  bytesSent = new Map<number, number>();

  constructor(seed = 1) { this.rand = rng(seed); }

  private key = (a: number, b: number) => `${a}>${b}`;

  link(from: number, to: number, e: Edge): Link {
    this.edges.set(this.key(from, to), e);
    const net = this;
    return {
      id: to,
      buffered: () => Math.max(0, (net.busy.get(net.key(from, to)) ?? 0) - net.time) * e.capBps / 8000,
      send: bytes => net.enqueue(from, to, bytes)
    };
  }

  private enqueue(from: number, to: number, bytes: Uint8Array): void {
    if (this.dead.has(from)) return;
    const t = this.tamper.get(from);
    const b = t ? t(bytes) : bytes;
    this.bytesSent.set(from, (this.bytesSent.get(from) ?? 0) + b.length);
    const e = this.edges.get(this.key(from, to))!;
    const k = this.key(from, to);
    const start = Math.max(this.time, this.busy.get(k) ?? 0);
    const tx = b.length * 8 / e.capBps * 1000;
    this.busy.set(k, start + tx);
    if (this.rand() < (e.mtu ? 1 - (1 - e.loss) ** Math.ceil(b.length / e.mtu) : e.loss)) return;
    this.queue.push({ at: start + tx + e.latency, from, to, bytes: b.slice(), seq: this.seq++ });
  }

  // connect two nodes both ways; ceilings are what each side lets the other have
  connect(a: number, b: number, e: Edge = { latency: 15, loss: 0, capBps: 50e6 }, ceilAtoB = 3, ceilBtoA = 3): void {
    this.nodes.get(a)!.addLink(this.link(a, b, e), ceilAtoB);
    this.nodes.get(b)!.addLink(this.link(b, a, e), ceilBtoA);
  }

  async advance(ms: number, tickEvery = 20, each?: (t: number) => Promise<void>): Promise<void> {
    const end = this.time + ms;
    while (this.time < end) {
      this.time += 5;
      const due = this.queue.filter(m => m.at <= this.time).sort((a, b) => a.at - b.at || a.seq - b.seq);
      this.queue = this.queue.filter(m => m.at > this.time);
      for (const m of due) { if (!this.dead.has(m.to) && !this.dead.has(m.from)) await this.nodes.get(m.to)?.receive(m.from, m.bytes); }
      if (this.time % tickEvery === 0) for (const [id, n] of this.nodes) if (!this.dead.has(id)) n.tick();
      if (each) await each(this.time);
    }
  }
}

// An encoder stand-in: L1T3 frames, a keyframe now and then, sizes that look like a screen share
export class FakeEncoder {
  id = 0;
  private lastBase = -1;
  private lastAny = -1;
  private lastLayer: number[] = [];
  keyRequests = 0;
  forceKey = true;
  everyKey: number;
  rand: () => number;
  frames = new Map<number, Frame>();
  // the size of a keyframe and of the other frames (a delta is 9000 to 18000 bytes more than `delta`)
  keySize = 60_000;
  constructor(seed = 7, everyKey = 120) { this.rand = rng(seed); this.everyKey = everyKey; }
  next(): Frame {
    const id = this.id++;
    const key = this.forceKey || id % this.everyKey === 0;
    this.forceKey = false;
    const layer = key ? 0 : [0, 2, 1, 2][id % 4];
    const size = key ? this.keySize : 9000 + Math.floor(this.rand() * 9000);
    const data = Uint8Array.from({ length: size }, () => Math.floor(this.rand() * 256));
    // dependency: the last frame of a lower layer; layer 0 depends on the previous layer 0
    let dep = NO_DEP;
    if (!key) {
      if (layer === 0) dep = this.lastBase;
      else for (let i = this.lastLayer.length - 1; i >= 0; i--) if (this.lastLayer[i] < layer && i < id) { dep = i; break; }
    }
    this.lastLayer[id] = layer;
    if (layer === 0) this.lastBase = id;
    this.lastAny = id;
    const f: Frame = { id, key, layer, ts: id * 33, dep, data };
    this.frames.set(id, f);
    return f;
  }
}

export interface Setup {
  net: Net;
  sharer: SwarmNode;
  enc: FakeEncoder;
  streamKey: StreamKey;
  streamId: Uint8Array;
  got: Map<number, Frame[]>;
  gaps: Map<number, number>;
  lastAt: Map<number, number>;
  drops: { node: number; link: number; why: string }[];
  keyAsks: { n: number };
  addViewer(id: number, o?: Partial<NodeOptions>): SwarmNode;
}

export async function setup(seed = 3, everyKey = 120, sharerOpts: Partial<NodeOptions> = {}): Promise<Setup> {
  const net = new Net(seed);
  const streamKey = await newStreamKey();
  const streamId = randomStreamId();
  const enc = new FakeEncoder(seed + 10, everyKey);
  const keyAsks = { n: 0 };
  const sharer = new SwarmNode({ now: () => net.time, streamId, key: streamKey, rand: net.rand, forwardBps: 0, requestEncoderKey: () => { keyAsks.n++; enc.forceKey = true; }, ...sharerOpts });
  net.nodes.set(0, sharer);
  const got = new Map<number, Frame[]>();
  const gaps = new Map<number, number>();
  const lastAt = new Map<number, number>();
  const drops: Setup['drops'] = [];
  return {
    net, sharer, enc, streamKey, streamId, got, gaps, lastAt, drops, keyAsks,
    addViewer(id, o = {}) {
      got.set(id, []);
      const n = new SwarmNode({
        now: () => net.time, streamId, verifier: new StreamVerifier(streamId, streamKey.alg, streamKey.publicKey), rand: net.rand, forwardBps: 3_000_000,
        onFrame: f => {
          got.get(id)!.push(f);
          const prev = lastAt.get(id);
          if (prev != null) gaps.set(id, Math.max(gaps.get(id) ?? 0, net.time - prev));
          lastAt.set(id, net.time);
        },
        onDrop: (link, why) => drops.push({ node: id, link, why }),
        ...o
      });
      net.nodes.set(id, n);
      return n;
    }
  };
}

// Runs the encoder at 30 fps for `ms`
export async function stream(s: Setup, ms: number, fps = 30, extra?: (t: number) => Promise<void>): Promise<void> {
  const every = Math.round(1000 / fps / 5) * 5;
  await s.net.advance(ms, 20, async t => {
    if (t % every === 0) await s.sharer.publish(s.enc.next());
    if (extra) await extra(t);
  });
}

export const isPieceMsg = (b: Uint8Array) => b[0] === T_PIECE;
export const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
