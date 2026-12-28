// A viewer's side of a swarm: the node that verifies and forwards (in an engine of its own, a worker where there is one:
// swarm-engine.ts), the links to other viewers (WebRTC data channels, never through a relay), the decoder, and the timers that send
// the viewer back to the direct stream when nothing works. The data channels, the decoder and the sound stay on the page; the
// browser's decoder already works off the page's thread, and the sound and the picture are lined up on the page.
// NOT TESTED in a running app. The node, the neighbor choice and the setup pacing are unit tested.
import type { Frame } from '../core/swarm.ts';
import type { NodeClient, PageLink } from '../core/node-bridge.ts';
import { EngineHandle } from './swarm-engine.ts';
import { SWARM_LABEL } from '../core/swarm-frames.ts';
import { chooseNeighbors, Unreachable } from '../core/swarm-setup.ts';
import { degree, reportInterval, setupJitter } from '../core/seats.ts';
import { members, unb64, type Roster } from '../core/swarm-roster.ts';
import { gathered, unmaskLocal } from './ice.ts';
import { SwarmDecoder } from './swarm-decoder.ts';
import { AudioPlayer } from './swarm-audio.ts';
import { PlayoutSync } from '../core/swarm-sync.ts';

// Owner knob for the unknown delay of the sound device: localStorage Libertad.syncTrim in ms (positive holds the picture longer)
function syncTrim(): number {
  try { const n = Number(localStorage.getItem('Libertad.syncTrim')); return Number.isFinite(n) ? Math.max(-300, Math.min(300, n)) : 0; } catch { return 0; }
}

export type { Roster };

export interface ViewerDeps {
  self: number;
  sharer: number;
  // setup messages to another viewer, and the report to the sharer (the caller wraps them in SHARE.swarm* signals)
  signal(to: number, kind: 'offer' | 'answer', text: string): void;
  report(text: string): void;
  // links never use a relay
  rtcConfig(): Promise<RTCConfiguration>;
  // what this device may forward, kbit/s (relay budget); 0 makes it a leaf
  forwardKbps(streamKbps: number): number;
  // the picture is up (the stream holds the video track)
  onLive(): void;
  // the sound's track joined the stream. A track added by script fires no addtrack event, so the screen has to be told
  onSound?(): void;
  // the swarm does not work for this viewer: the caller asks the sharer for the direct stream
  onFail(why: string): void;
  // a neighbor was dropped for misbehavior
  onStrike?(id: number): void;
  // the name of a user, for the stats
  name?(id: number): string;
}

// A link gets this long from the moment its description has gone out (offerer) or its answer has (answerer). The old 5 s started when
// the connection was made, so the two waits for ICE gathering (up to 3 s each side) and the signaling round trip ate it and
// slow networks never got a link up.
const LINK_TIMEOUT = 9000;
// Whatever the state, a link that is not open this long after it was started is dropped
const LINK_HARD_MS = 25_000;
// Patience before the viewer gives up on the swarm and asks for the direct stream
const FIRST_PICTURE_MS = 22_000;   // overall
const NO_LINK_MS = 11_000;         // no link has opened at all
// a seed waits for the sharer's own connection, which has the sharer's wait and ours in it
const SEED_NO_LINK_MS = 16_000;
const OPEN_NO_PICTURE_MS = 8000;   // a link is open but no picture has come
const NOBODY_MS = 3500;            // nothing open, nothing being set up, nobody left to try
const STALL_MS = 4000;
// A pair that did not connect is tried again after this (it was 60 s: with a handful of viewers that left nobody to try)
const RETRY_PAIR_MS = 12_000;

interface LinkRec { pc: RTCPeerConnection | null; dc: RTCDataChannel | null; timer: ReturnType<typeof setTimeout> | null; open: boolean; inbound: boolean; born: number }

export class SwarmViewer {
  // The page's side of the node (the node itself is in the engine)
  readonly node: NodeClient;
  readonly engine: EngineHandle;
  readonly decoder: SwarmDecoder;
  readonly audio: AudioPlayer;
  readonly out: MediaStream;
  private sync = new PlayoutSync({ trimMs: syncTrim });
  private deps: ViewerDeps;
  private roster: Roster;
  private links = new Map<number, LinkRec>();
  private unreachable = new Unreachable();
  private timer: ReturnType<typeof setInterval>;
  private started = Date.now();
  private live = false;
  private closed = false;
  private lastNeighborCheck = 0;
  private lastReport = 0;
  private strikes: number[] = [];
  private readyAt = new Map<number, number>();
  private lastSentReport = '';
  // the sharer fed us directly at some point (we were a seed)
  private wasSeed = false;
  private firstOpenAt = 0;
  private emptySince = 0;

  constructor(deps: ViewerDeps, roster: Roster, out: MediaStream) {
    this.deps = deps;
    this.roster = roster;
    this.out = out;
    const stream = unb64(roster.stream)!;
    const pub = unb64(roster.pub)!;
    this.decoder = new SwarmDecoder(roster.codec, {
      first: () => { if (this.closed) return; this.live = true; this.out.addTrack(this.decoder.track); this.deps.onLive(); },
      needKey: () => this.node.askKey(),
      fail: why => this.fail(`decoder: ${why}`)
    }, this.sync);
    // The sound's track joins the stream when the first sound is decoded
    this.audio = new AudioPlayer(() => {
      if (this.closed || !this.audio.track || this.out.getTracks().includes(this.audio.track)) return;
      this.out.addTrack(this.audio.track);
      this.deps.onSound?.();
    }, this.sync);
    this.engine = EngineHandle.start({ role: 'view', stream, alg: roster.alg, pub, forwardBps: this.budget() }, null, {
      onFrame: f => { if (f.audio) this.audio.push(f.data, f.ts); else this.decoder.push(f as Frame); },
      onDrop: id => this.dropLink(id, true),
      onStrike: id => { this.strikes.push(id); this.deps.onStrike?.(id); },
      onOverload: why => this.fail(`engine: ${why}`),
      onFailed: why => this.fail(`engine: ${why}`)
    });
    this.node = this.engine.client;
    this.timer = setInterval(() => this.tick(), 50);
    this.applyRoster(roster);
  }

  private budget(): number {
    return this.role() === 'leaf' ? 0 : Math.max(0, this.deps.forwardKbps(this.roster.rate ?? 0)) * 125;
  }

  private role(): 'seed' | 'forwarder' | 'leaf' | null {
    const r = this.roster;
    return r.seeds.includes(this.deps.self) ? 'seed' : r.forwarders.includes(this.deps.self) ? 'forwarder' : r.leaves.includes(this.deps.self) ? 'leaf' : null;
  }

  private get size(): number { return members(this.roster).length; }

  // A roster from the sharer (the caller checked the sender). A newer one replaces the older.
  onRoster(r: Roster): void {
    if (this.closed || r.seq < this.roster.seq || r.stream !== this.roster.stream) return;
    this.roster = r;
    this.applyRoster(r);
  }

  private applyRoster(r: Roster): void {
    if (r.seeds.includes(this.deps.self)) this.wasSeed = true;
    this.node.setForwardBps(this.budget());
    // Caps from the sharer apply to what we send each neighbor; neighbors that left the roster are let go
    for (const [id] of this.links) {
      if (id === this.deps.sharer) continue;
      if (!members(r).includes(id)) this.dropLink(id, false);
      else this.node.setCeiling(id, r.caps[id] ?? 3);
    }
    this.ensureNeighbors();
  }

  // ─── Links ────────────────────────────────────────────────────────────────

  // The sharer's own connection to us (a seed): a channel that came up on the connection made for our direct link
  attachSeed(dc: RTCDataChannel): void {
    if (this.closed) return;
    this.links.set(this.deps.sharer, { pc: null, dc, timer: null, open: false, inbound: false, born: Date.now() });
    this.wire(this.deps.sharer, dc, 3);
  }

  private wire(id: number, dc: RTCDataChannel, cap: number): void {
    dc.binaryType = 'arraybuffer';
    const link: PageLink = {
      send: b => dc.send(b as Uint8Array<ArrayBuffer>), buffered: () => dc.bufferedAmount,
      // what the node held back for this link goes as the channel's buffer goes down
      onLow: cb => { dc.bufferedAmountLowThreshold = 200_000; dc.addEventListener('bufferedamountlow', cb); }
    };
    const up = () => {
      const rec = this.links.get(id);
      if (!rec || this.closed || rec.open) return;
      rec.open = true;
      if (!this.firstOpenAt) this.firstOpenAt = Date.now();
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
      this.node.addLink(id, link, cap);
      // Ask for what we need to start: neighbors answer from their cache
      this.node.askKey();
    };
    dc.addEventListener('open', up);
    dc.addEventListener('message', e => { if (e.data instanceof ArrayBuffer) this.node.receive(id, e.data); });
    dc.addEventListener('close', () => this.dropLink(id, false));
    dc.addEventListener('error', () => this.dropLink(id, false));
    if (dc.readyState === 'open') up();
  }

  private dropLink(id: number, bad: boolean): void {
    const rec = this.links.get(id);
    this.node.removeLink(id);
    if (!rec) return;
    this.links.delete(id);
    if (rec.timer) clearTimeout(rec.timer);
    try { rec.dc?.close(); } catch { /* closed */ }
    try { rec.pc?.close(); } catch { /* closed */ }
    if (!rec.open || bad) this.unreachable.mark(this.deps.self, id, Date.now(), RETRY_PAIR_MS);
  }

  // Keep about D neighbors, from the seeds and forwarders of the roster (a leaf is no use as a parent)
  private ensureNeighbors(): void {
    if (this.closed || !this.role()) return;
    const want = degree(this.size);
    const have = [...this.links.keys()];
    if (have.length >= want) return;
    const now = Date.now();
    const pool = [...this.roster.seeds, ...this.roster.forwarders].filter(id => id !== this.deps.self).map(id => ({ id, spareInbound: 1 }));
    const struck = new Set<number>([...pool.map(p => p.id)].filter(id => this.node.isBanned(id)));
    const picks = chooseNeighbors(this.deps.self, pool, new Set(have), Math.min(2, want - have.length), this.unreachable, struck, now);
    for (const id of picks) {
      if (this.links.size >= want + 2) break;
      // Spread the setups over a window that grows with the swarm, so a flash crowd does not flood the signaling
      // (a small swarm has nothing to flood: no wait there)
      const delay = Math.random() * (this.size <= 8 ? 0.25 : setupJitter(this.size)) * 1000;
      this.links.set(id, { pc: null, dc: null, timer: setTimeout(() => void this.offer(id), delay), open: false, inbound: false, born: Date.now() });
    }
  }

  private async offer(id: number): Promise<void> {
    const rec = this.links.get(id);
    if (!rec || this.closed) return;
    try {
      const pc = new RTCPeerConnection(await this.deps.rtcConfig());
      rec.pc = pc;
      pc.addEventListener('iceconnectionstatechange', () => { if (pc.iceConnectionState === 'failed' && this.links.get(id) === rec && !rec.open) this.dropLink(id, false); });
      const dc = pc.createDataChannel(SWARM_LABEL, { ordered: false, maxRetransmits: 0 });
      rec.dc = dc;
      this.wire(id, dc, this.roster.caps[id] ?? 3);
      rec.timer = setTimeout(() => this.dropLink(id, false), LINK_HARD_MS);
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      if (this.links.get(id) !== rec || !pc.localDescription) return;
      this.deps.signal(id, 'offer', JSON.stringify({ s: this.roster.stream, sdp: await unmaskLocal(pc.localDescription.sdp) }));
      // the clock for the other side's answer and the connection starts now
      if (rec.timer) clearTimeout(rec.timer);
      rec.timer = setTimeout(() => this.dropLink(id, false), LINK_TIMEOUT);
    } catch { this.dropLink(id, false); }
  }

  // An offer from another viewer. Only listed peers are answered, and no more than 2 * D links come in (extra offers are ignored
  // and time out on the other side: a refusal would cost signaling too).
  async onOffer(from: number, text: string): Promise<void> {
    if (this.closed || from === this.deps.self || !members(this.roster).includes(from) || this.node.isBanned(from)) return;
    let j: { s?: unknown; sdp?: unknown };
    try { j = JSON.parse(text); } catch { return; }
    if (j.s !== this.roster.stream || typeof j.sdp !== 'string' || j.sdp.length > 32_000) return;
    const mine = this.links.get(from);
    if (mine?.open) return;
    // Both sides asked at once: the lower session number's offer stands
    if (mine && this.deps.self < from) return;
    if (mine) this.dropLink(from, false);
    if (this.links.size >= 2 * degree(this.size)) return;
    const rec: LinkRec = { pc: null, dc: null, timer: null, open: false, inbound: true, born: Date.now() };
    this.links.set(from, rec);
    try {
      const pc = new RTCPeerConnection(await this.deps.rtcConfig());
      rec.pc = pc;
      pc.addEventListener('iceconnectionstatechange', () => { if (pc.iceConnectionState === 'failed' && this.links.get(from) === rec && !rec.open) this.dropLink(from, false); });
      rec.timer = setTimeout(() => this.dropLink(from, false), LINK_HARD_MS);
      pc.addEventListener('datachannel', e => {
        if (e.channel.label !== SWARM_LABEL || this.links.get(from) !== rec || rec.dc) { if (e.channel.label !== SWARM_LABEL) e.channel.close(); return; }
        rec.dc = e.channel;
        this.wire(from, e.channel, this.roster.caps[from] ?? 3);
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: j.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      if (this.links.get(from) !== rec || !pc.localDescription) return;
      this.deps.signal(from, 'answer', JSON.stringify({ s: this.roster.stream, sdp: await unmaskLocal(pc.localDescription.sdp) }));
      if (rec.timer) clearTimeout(rec.timer);
      rec.timer = setTimeout(() => this.dropLink(from, false), LINK_TIMEOUT);
    } catch { this.dropLink(from, false); }
  }

  async onAnswer(from: number, text: string): Promise<void> {
    const rec = this.links.get(from);
    if (this.closed || !rec?.pc || rec.inbound || rec.open) return;
    let j: { s?: unknown; sdp?: unknown };
    try { j = JSON.parse(text); } catch { return; }
    if (j.s !== this.roster.stream || typeof j.sdp !== 'string' || j.sdp.length > 32_000) return;
    try { await rec.pc.setRemoteDescription({ type: 'answer', sdp: j.sdp }); } catch { this.dropLink(from, false); }
  }

  // ─── Time ─────────────────────────────────────────────────────────────────

  private tick(): void {
    if (this.closed) return;
    const now = Date.now();
    if (now - this.lastNeighborCheck >= 1000) {
      this.lastNeighborCheck = now;
      this.decoder.measure();
      this.ensureNeighbors();
      // no picture in time, or the picture stopped
      if (!this.live) {
        const open = this.neighbors;
        const waiting = this.links.size > 0;
        if (open || waiting) this.emptySince = 0; else if (!this.emptySince) this.emptySince = now;
        if (now - this.started > FIRST_PICTURE_MS) this.fail('no picture');
        else if (!this.firstOpenAt && now - this.started > (this.role() === 'seed' ? SEED_NO_LINK_MS : NO_LINK_MS)) this.fail('no link to anybody came up');
        else if (this.firstOpenAt && open && now - this.firstOpenAt > OPEN_NO_PICTURE_MS) this.fail('connected, but no picture came');
        // nothing is open or being set up, and every possible neighbor was tried: waiting longer changes nothing
        else if (this.role() !== 'seed' && this.emptySince && now - this.emptySince > NOBODY_MS && now - this.started > NOBODY_MS) this.fail('nobody to get the picture from');
      } else if (this.live && now - this.decoder.lastPicture > STALL_MS) this.fail('picture stopped');
    }
    if (now - this.lastReport >= reportInterval(this.size) * 1000) {
      this.lastReport = now;
      const text = JSON.stringify({ up: this.deps.forwardKbps(this.roster.rate ?? 0), hop: 0, strikes: this.strikes.splice(0, 8) });
      // skipped when nothing changed
      const key = text.replace(/"hop":\d+,?/, '');
      if (key !== this.lastSentReport || this.strikes.length) { this.lastSentReport = key; this.deps.report(text); }
    }
  }

  private fail(why: string): void {
    if (this.closed) return;
    this.deps.onFail(why);
  }

  rows(): [string, string][] {
    const n = this.node.stats;
    const name = (id: number) => this.deps.name?.(id) || `user ${id}`;
    const sharerUp = this.links.get(this.deps.sharer)?.open === true;
    const role = this.role();
    // The direct connection to the sharer: used, being set up, failed, or not needed
    let direct: string;
    if (sharerUp) direct = `connected to ${name(this.deps.sharer)}`;
    else if (role === 'seed') direct = `connecting to ${name(this.deps.sharer)}`;
    else if (this.wasSeed) direct = `failed, ${name(this.deps.sharer)} could not reach you; fed by other viewers instead`;
    else direct = 'not used, fed by other viewers';
    const got = new Map(this.node.receivedFrom());
    const fed: [number, string][] = [];
    for (const [id, rec] of this.links) {
      if (!rec.open) continue;
      const kind = id === this.deps.sharer ? 'the sharer' : this.roster.seeds.includes(id) ? 'seed' : this.roster.forwarders.includes(id) ? 'forwarder' : 'viewer';
      fed.push([id, `${name(id)} (${kind}), ${Math.round((got.get(id) ?? 0) / 1000)} kB`]);
    }
    const pending = [...this.links.entries()].filter(([, l]) => !l.open).map(([id]) => name(id));
    return [
      ['Video', `shared between viewers, decoded here (${this.roster.enc.toUpperCase()})`],
      ['Engine', this.engine.where === 'worker' ? 'in a worker (piece checks and forwarding are off the page\'s thread)' : 'on the page (no worker available)'],
      ['Picture', `${this.decoder.picture}, ${this.decoder.rate.fps} fps, ${this.decoder.hardware ? 'decoder asked for the graphics card' : 'decoder on the processor (no graphics card decoder for this stream)'}`],
      ['Video bitrate', `${this.decoder.rate.kbit} kbit/s`],
      ['Sound', this.audio.error ? `not playing: ${this.audio.error}` : this.audio.played ? `playing, buffered ${this.audio.cushionMs} ms, ${this.audio.late} packs late or repeated` : this.audio.received ? `${this.audio.received} packs received, none decoded yet` : 'nothing received from the sharer yet'],
      ['Sound and picture', this.syncRow()],
      ['Role', role ?? 'waiting'],
      ['Direct to sharer', direct],
      ['Receiving from', fed.length ? fed.map(f => f[1]).join('; ') : 'nobody yet'],
      ...(pending.length ? [['Connecting to', pending.join(', ')] as [string, string]] : []),
      ['Neighbors', `${fed.length} of ${this.links.size}`],
      ['Received / sent', `${Math.round(n.bytesIn / 1000)} / ${Math.round(n.bytesOut / 1000)} kB`],
      ['Repaired / asked / dropped', `${n.repaired} / ${n.requested} / ${n.dropped}`],
      ['Bad pieces', String(n.badPieces + n.badManifests)]
    ];
  }

  private syncRow(): string {
    const k = this.sync.skewMs(performance.now());
    if (k === null) return 'not measured (no sound, or too little data)';
    const h = this.sync.holds;
    return `sound path ${k >= 0 ? '+' : ''}${k} ms vs picture; holding ${h.video > 0 ? `picture ${Math.round(h.video)} ms` : h.audio > 0 ? `sound ${Math.round(h.audio)} ms` : 'nothing'}`;
  }

  get liveNow(): boolean { return this.live; }
  get neighbors(): number { return [...this.links.values()].filter(l => l.open).length; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const id of [...this.links.keys()]) this.dropLink(id, false);
    this.engine.close();
    this.decoder.close();
    this.audio.close();
  }
}
