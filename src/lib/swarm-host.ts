// The sharer's side of a swarm: one encoder (frame-hub.ts) and the sharer's swarm node, which run in an engine of their own (a
// worker: swarm-engine.ts), who is admitted and in what role, and the roster. share.svelte.ts owns the connections to the seeds and
// the signaling; this class holds the decisions.
// NOT TESTED in a running app. The decisions themselves (seats.ts, swarm-roster.ts, swarm.ts) are unit tested.
import type { PageLink } from '../core/node-bridge.ts';
import { EngineHandle } from './swarm-engine.ts';
import { limits, admitLayer, seedCount, reportInterval, type PeerInfo, type Admit } from '../core/seats.ts';
import { assignRoles, rosterOf, encodeRoster, b64, type Roster, type ViewerInfo } from '../core/swarm-roster.ts';
import type { Encoding } from '../core/swarm-caps.ts';
import type { Alg } from '../core/swarm-auth.ts';
import type { HubShape } from './frame-hub.ts';
import { AudioSender } from './swarm-audio.ts';
import { NO_DEP, SMALL_PIECE } from '../core/swarm-frames.ts';

export type Decision = 'seed' | 'member' | 'wait' | 'full';

interface Rec { id: number; since: number; claimKbps: number; direct: boolean; cap: number; hops: number[] }

export interface HostDeps {
  // what the sharer's uplink is thought to be, bit/s; null until known (then only seeds are admitted)
  uplinkBps(): number | null;
  // direct connections held for viewers outside the swarm (legacy and capped)
  legacySeats(): number;
  // the setting shareMaxViewers
  maxViewers(): number;
  // send the roster to these viewers (one message addressed to all of them)
  sendRoster(to: number[], text: string): void;
  onOverload(why?: string): void;
  // the name of a user, for the stats
  name?(id: number): string;
}

// What the layers are worth, as shares of the whole stream. An encoder's layers are not equal in size; these are
// starting values for L1T3 ([MEASURE]).
export const LAYER_SHARE = [0.5, 0.75, 1];

export class SwarmHost {
  // The encoder and the node, in their engine (a worker where there is one); the page's side of the node is engine.client
  readonly engine: EngineHandle;
  readonly enc: Encoding;
  // The pieces of this stream are small (core/swarm-frames.ts SMALL_PIECE): only viewers that say they read that are put on it
  readonly small = true;
  readonly streamId: Uint8Array;
  private key: { alg: Alg; publicKey: Uint8Array };
  private deps: HostDeps;
  private recs = new Map<number, Rec>();
  // viewers the sharer could not connect to: never made seeds
  private noSeed = new Set<number>();
  audio!: AudioSender;

  // The sound of the share: its track (null when there is none). It goes to the seeds like the picture.
  setAudio(track: MediaStreamTrack | null): void { this.audio.set(track); }
  // who reported a strike against whom: a viewer is demoted only when two others agree
  private struck = new Map<number, Set<number>>();
  private seq = 0;
  private lastSent = 0;
  private dirty = true;
  private rateBps: number;
  private timer!: ReturnType<typeof setInterval>;
  private codec: string;
  private lastCodec = '';
  private closed = false;

  private constructor(engine: EngineHandle, ready: { streamId: Uint8Array; alg: Alg; pub: Uint8Array }, enc: Encoding, codec: string, rateBps: number, deps: HostDeps) {
    this.engine = engine; this.streamId = ready.streamId; this.key = { alg: ready.alg, publicKey: ready.pub };
    this.enc = enc; this.rateBps = rateBps; this.deps = deps; this.codec = codec;
  }

  // Null when this device cannot encode for a swarm (no WebCodecs encoder, no track processor)
  // Why the last start gave null (for the stats overlay)
  static whyNot = '';
  static async start(track: MediaStreamTrack, shape: HubShape, order: Encoding[], deps: HostDeps): Promise<SwarmHost | null> {
    let host: SwarmHost | null = null;
    // The encoder is chosen (the trial encodes of the probe), the node is made, and the frames are cut, signed and handed to the
    // seeds in the engine; none of it is on the page's thread
    const engine = EngineHandle.start({ role: 'host', rho: 1.25, pieceSize: SMALL_PIECE }, { order, shape, track }, {
      onDrop: id => host?.remove(id),
      onStrike: () => { /* the sharer's own links are its seeds; their misbehavior is dropped by the node */ },
      onOverload: why => deps.onOverload(why)
    });
    const ready = await engine.client.whenReady();
    const info = engine.info;
    if (!ready || !info) {
      SwarmHost.whyNot = engine.client.failed || 'no encoder';
      engine.close();
      return null;
    }
    SwarmHost.whyNot = '';
    host = new SwarmHost(engine, ready, info.enc, info.codec, shape.bitrate, deps);
    // Picture and sound share one numbering (the replay window and the frame cache work on it): the engine gives the numbers
    host.audio = new AudioSender((pack, ts) => { engine.client.publishAudio({ key: false, layer: 0, ts, dep: NO_DEP, data: pack }); });
    host.timer = setInterval(() => host!.tick(), 50);
    return host;
  }

  private tick(): void {
    if (this.closed) return;
    const c = this.engine.hubStats()?.codec ?? this.codec;
    if (c !== this.lastCodec) { this.lastCodec = c; this.codec = c; this.dirty = true; }
    // a roster on change (at most once a second) and a snapshot every 5 seconds
    const now = Date.now();
    if ((this.dirty && now - this.lastSent >= 1000) || now - this.lastSent >= 5000) this.publish();
  }

  get members(): number[] { return [...this.recs.keys()]; }
  get count(): number { return this.recs.size; }
  isMember(id: number): boolean { return this.recs.has(id); }
  isDirect(id: number): boolean { return !!this.recs.get(id)?.direct; }
  get directCount(): number { return [...this.recs.values()].filter(r => r.direct).length; }
  get reportEvery(): number { return reportInterval(Math.max(1, this.recs.size)); }

  private hopMs(): number | null {
    const all = [...this.recs.values()].flatMap(r => r.hops);
    if (all.length < 3) return null;
    all.sort((a, b) => a - b);
    return all[Math.floor(all.length / 2)];
  }

  private peers(): PeerInfo[] {
    const now = Date.now();
    return [...this.recs.values()].map(r => ({
      claim: r.claimKbps * 1000,
      probation: now - r.since < 20_000,
      strikes: (this.struck.get(r.id)?.size ?? 0) >= 2 ? 1 : 0
    }));
  }

  // The private roster that makes a viewer show the notice: the stream's key and nothing about who else watches
  hello(): string { return encodeRoster({ ...this.baseRoster(), seeds: [], forwarders: [], leaves: [], hello: true }); }

  // A viewer that accepted the notice asks to join. 'seed': it gets a direct link from us (the caller makes the connection and
  // calls linkSeed). 'member': it is in the roster and links to other viewers. 'wait': no room now (it asks again).
  admit(id: number, claimKbps: number): Decision {
    const known = this.recs.get(id);
    if (known) { known.claimKbps = claimKbps; return known.direct ? 'seed' : 'member'; }
    const n = this.recs.size + 1;
    const rate = this.rateBps;
    const lim = limits({ kind: 'server', swarmOn: true, n, rate, uplink: this.deps.uplinkBps(), hopMs: this.hopMs(), configured: this.deps.maxViewers() });
    if (n > lim.nMax) return 'full';
    const seeds = this.directCount;
    const rec: Rec = { id, since: Date.now(), claimKbps: Math.min(claimKbps, 1_000_000), direct: false, cap: 3, hops: [] };
    if (seeds < lim.seeds) {
      rec.direct = true;
      this.recs.set(id, rec);
      this.dirty = true;
      return 'seed';
    }
    const layers = LAYER_SHARE.map(x => x * rate);
    const a: Admit = { layers, uplink: this.deps.uplinkBps(), legacy: this.deps.legacySeats(), peers: this.peers() };
    const layer = admitLayer(a);
    if (layer < 0) return 'wait';
    rec.cap = layer;
    this.recs.set(id, rec);
    this.dirty = true;
    return 'member';
  }

  // The direct connection of a seed came up: it is a link of the sharer's node
  linkSeed(id: number, link: PageLink): void {
    const rec = this.recs.get(id);
    if (!rec) return;
    this.engine.client.addLink(id, link, rec.cap);
  }

  // The sharer cannot reach this viewer directly (CGNAT, a firewall): it stays in the swarm as an ordinary member and is
  // fed by other viewers. It is never made a seed again.
  demote(id: number): boolean {
    const rec = this.recs.get(id);
    if (!rec) return false;
    this.engine.client.removeLink(id);
    rec.direct = false;
    this.noSeed.add(id);
    this.dirty = true;
    return true;
  }

  isSeed(id: number): boolean { return this.recs.get(id)?.direct === true; }

  remove(id: number): void {
    this.noSeed.delete(id);
    this.engine.client.removeLink(id);
    if (this.recs.delete(id)) this.dirty = true;
    this.struck.delete(id);
  }

  // A viewer's report: its uplink claim, hop delay, and neighbors that misbehaved
  report(from: number, text: string | undefined): void {
    const rec = this.recs.get(from);
    if (!rec || !text) return;
    let j: { up?: unknown; hop?: unknown; strikes?: unknown };
    try { j = JSON.parse(text); } catch { return; }
    if (typeof j.up === 'number' && j.up >= 0 && j.up < 10_000_000) { if (Math.abs(j.up - rec.claimKbps) > 0.1 * Math.max(1, rec.claimKbps)) this.dirty = true; rec.claimKbps = j.up; }
    if (typeof j.hop === 'number' && j.hop >= 0 && j.hop < 5000) { rec.hops.push(j.hop); if (rec.hops.length > 20) rec.hops.shift(); }
    if (Array.isArray(j.strikes)) {
      for (const x of j.strikes.slice(0, 8)) {
        if (!Number.isInteger(x) || x === from || !this.recs.has(x as number)) continue;
        let set = this.struck.get(x as number);
        if (!set) this.struck.set(x as number, set = new Set());
        if (!set.has(from)) { set.add(from); this.dirty = true; }
      }
    }
  }

  private baseRoster(): Omit<Roster, 'seeds' | 'forwarders' | 'leaves'> {
    const caps: Record<number, number> = {};
    for (const r of this.recs.values()) if (r.cap < 3) caps[r.id] = r.cap;
    return { v: 1, seq: this.seq, epoch: 1, stream: b64(this.streamId), alg: this.key.alg, pub: b64(this.key.publicKey), codec: this.codec, enc: this.enc, caps, rate: Math.round(this.rateBps / 1000) };
  }

  // One roster to every member (a single message with many receivers)
  publish(): void {
    this.lastSent = Date.now();
    this.dirty = false;
    if (!this.recs.size) return;
    const now = Date.now();
    const infos: ViewerInfo[] = [...this.recs.values()].map(r => ({
      id: r.id, uplinkKbps: r.claimKbps, since: r.since, strikes: (this.struck.get(r.id)?.size ?? 0) >= 2 ? 1 : 0, direct: r.direct
    }));
    const roles = assignRoles(infos, this.rateBps / 1000, now);
    this.seq++;
    this.deps.sendRoster([...this.recs.keys()], encodeRoster(rosterOf(this.baseRoster(), roles)));
  }

  // Viewers that should get a direct link: when a seed left, the strongest forwarder takes its place
  needSeed(): number | null {
    const n = this.recs.size;
    if (!n || this.directCount >= seedCount(n)) return null;
    const best = [...this.recs.values()].filter(r => !r.direct && !this.noSeed.has(r.id) && (this.struck.get(r.id)?.size ?? 0) < 2).sort((a, b) => b.claimKbps - a.claimKbps)[0];
    if (!best) return null;
    best.direct = true;
    this.dirty = true;
    return best.id;
  }

  private names(ids: number[]): string { return ids.map(id => this.deps.name?.(id) || `user ${id}`).join(', '); }

  setIdle(idle: boolean): void { this.engine.setIdle(idle); }

  rows(): [string, string][] {
    const i = this.engine.info;
    // the encoder's numbers as the engine last reported them (every quarter second); before the first, what it chose
    const h = this.engine.hubStats() ?? { codec: this.codec, layers: i?.layers ?? false, hw: i?.hw ?? false, why: i?.why ?? '', kbit: 0, fps: 0, capFps: 0, encodeMs: 0, step: null, stepDowns: 0, stepUps: 0, keys: 0, keyAvgKB: 0, keyMaxKB: 0 };
    const n = this.engine.client.stats;
    return [
      ['Video', `${this.enc.toUpperCase()} (${h.codec}) ${h.hw ? 'on the graphics card' : 'on the processor'}, encoded once${h.layers ? ', 3 layers' : ''}`],
      ['Engine', this.engine.where === 'worker' ? 'in a worker (the page\'s thread is free of encoding, signing and piece checks)' : 'on the page (no worker available)'],
      ...(h.why ? [['Encoder choice', h.why] as [string, string]] : []),
      ['Video bitrate', `${h.kbit} kbit/s at ${h.fps} fps`],
      ['Viewers in the swarm', `${this.recs.size} (${this.directCount} fed directly)`],
      ['Sound', this.audio.active ? `${this.audio.kbit} kbit/s, Opus, sent like the picture` : 'none'],
      ['Sent to seeds', `${Math.round(n.bytesOut / 1000)} kB`],
      ['Seeds (fed directly)', this.names([...this.recs.values()].filter(r => r.direct).map(r => r.id)) || 'none'],
      ...(this.noSeed.size ? [['Direct connection failed', `${this.names([...this.noSeed].filter(id => this.recs.has(id)))}, fed by other viewers`] as [string, string]] : []),
      ...(h.stepDowns || h.stepUps ? [['Encoder adaptation', `${h.step ? `lowered: ${h.step}` : 'back at the full rate'}; ${h.stepDowns} steps down, ${h.stepUps} back up`] as [string, string]] : [])
    ];
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.audio.stop();
    this.engine.close();
    this.recs.clear();
  }
}
