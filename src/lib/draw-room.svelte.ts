// The shared sketch: who hosts one, the one I am in, and its list of operations
import { DRAW, DRAW_DATA_ID, applyLayer, mergeLive, placeOp, validLive, type LiveStroke, validChange, validOp, type DrawLayer, type LayerChange, type DrawOp, type DrawType } from '../core/draw-signal.ts';
import { encodeSignal, SignalAssembler } from '../core/share-signal.ts';
import { clampSide } from './draw-size.ts';
import type { Session } from './session.svelte.ts';

interface Hosted { s: Session; host: number; w: number; h: number; at: number }
const firstLayers = (): DrawLayer[] => [{ id: 1, name: 'Layer 1', visible: true }];
const EVERY = 5000, SILENT = 16_000, BATCH = 40_000;

class DrawRoom {
  view = $state<{ w: number; h: number } | null>(null);   // the page is open
  layers = $state<DrawLayer[]>(firstLayers());
  version = $state(0);    // the list changed
  epoch = 0;              // ... and not only at its end: replay from the start
  liveVersion = $state(0);
  live = new Map<string, { op: DrawOp; at: number }>();   // others' strokes still being drawn
  fast = new WeakSet<Session>();   // group calls: no server limits how often we send
  private queued = 0;
  log: DrawOp[] = [];
  hosts = $state<Hosted[]>([]);
  private pending: LayerChange[] = [];   // my layer changes the host has not sent back yet
  private s: Session | null = null;
  private host = 0;       // 0 = it is mine
  private members = new Set<number>();
  private beat: ReturnType<typeof setInterval> | undefined;
  private assembler = new SignalAssembler<DrawType>(Object.values(DRAW));
  private inbox: Promise<void> = Promise.resolve();
  private outbox: Promise<void> = Promise.resolve();
  private tokens = 10;
  private filled = Date.now();

  // Where the sketch is shared: a server or a group call (null: nowhere, I am drawing alone)
  get session(): Session | null { return this.s; }

  hostOf(s: Session, user: number): boolean { return this.hosts.some(h => h.s === s && h.host === user); }

  start(s: Session | null, w: number, h: number): void {
    this.leave();
    this.reset();
    this.view = { w, h };
    this.s = s?.client?.session != null ? s : null;
    this.host = 0;
    this.announce();
    this.beat = setInterval(() => this.announce(), EVERY);
  }

  join(s: Session, host: number): void {
    const h = this.hosts.find(x => x.s === s && x.host === host);
    if (!h || (this.view && this.s === s && this.host === host)) return;
    this.leave();
    this.reset();
    this.s = s; this.host = host;
    this.view = { w: h.w, h: h.h };
    this.send([host], DRAW.join);
    this.beat = setInterval(() => { for (const [id, l] of this.live) if (Date.now() - l.at > SILENT) this.endLive(id); if (!this.hosts.some(x => x.s === s && x.host === host && Date.now() - x.at < SILENT)) this.leave(); }, EVERY);
  }

  leave(): void {
    if (!this.view) return;
    if (this.host) this.send([this.host], DRAW.leave);
    else if (this.s) this.send(this.channel(), DRAW.off);
    clearInterval(this.beat);
    this.view = null; this.s = null; this.members.clear();
  }

  closed(s: Session): void {
    this.hosts = this.hosts.filter(h => h.s !== s);
    if (this.s === s) this.leave();
  }

  add(op: DrawOp): void {
    this.put(op);
    this.send(this.host ? [this.host] : [...this.members], DRAW.op, op);
  }
  undo(id: string): void {
    this.drop(id);
    this.send(this.host ? [this.host] : [...this.members], DRAW.undo, id);
  }
  changeLayer(c: LayerChange): void {
    this.layers = applyLayer(this.layers, c);
    this.version++;
    if (this.host) { this.pending.push(c); this.send([this.host], DRAW.layers, c); }
    else this.send([...this.members], DRAW.layers, { list: this.layers, k: c.k });
  }
  // The host's list, with what of mine it has not seen yet on top
  private hostLayers(list: DrawLayer[]): void {
    this.layers = this.pending.reduce(applyLayer, list);
    this.version++;
  }

  // False: not now, send these points with the next piece. Pieces never wait in line: finished strokes come first.
  stroke(piece: LiveStroke): boolean {
    const to = this.host ? [this.host] : [...this.members];
    if (!this.s || !to.length) return true;
    if (this.queued || (!this.fast.has(this.s) && this.tokens + (Date.now() - this.filled) / 250 < 2)) return false;
    this.send(to, DRAW.live, piece);
    return true;
  }
  isFast(): boolean { return !!this.s && this.fast.has(this.s); }
  private endLive(id: string): void { if (this.live.delete(id)) this.liveVersion++; }

  private reset(): void {
    this.live.clear(); this.liveVersion++; this.log = []; this.pending = []; this.layers = firstLayers(); this.epoch++; this.version++; }
  private put(op: DrawOp): void { this.endLive(op.id); if (placeOp(this.log, op)) this.epoch++; this.version++; }
  private drop(id: string): void {
    const i = this.log.findIndex(o => o.id === id);
    if (i >= 0) { this.log.splice(i, 1); this.epoch++; this.version++; }
  }

  private channel(): number[] {
    const c = this.s?.client, me = c?.session;
    if (!c || me == null) return [];
    const room = c.users.get(me)?.channelId;
    return [...c.users.values()].filter(u => u.session !== me && u.channelId === room).map(u => u.session);
  }
  private announce(): void {
    const here = this.channel();
    for (const m of this.members) if (!here.includes(m)) this.members.delete(m);
    for (const [id, l] of this.live) if (Date.now() - l.at > SILENT) this.endLive(id);
    if (this.view) this.send(here, DRAW.on, { w: this.view.w, h: this.view.h });
  }

  // In order, and no faster than a Mumble server lets plugin data through (a burst, then 4 a second)
  private send(to: number[], type: DrawType, body?: unknown): void {
    const s = this.s;
    if (!s || !to.length) return;
    const text = body === undefined ? undefined : JSON.stringify(body);
    this.queued++;
    this.outbox = this.outbox.then(async () => {
      for (const packet of await encodeSignal(type, text)) {
        this.tokens = Math.min(10, this.tokens + (Date.now() - this.filled) / 250);
        this.filled = Date.now();
        if (this.tokens < 1 && !this.fast.has(s)) await new Promise(r => setTimeout(r, (1 - this.tokens) * 250));
        this.tokens--;
        s.client?.sendPluginData(to, DRAW_DATA_ID, packet);
      }
    }).catch(() => {}).finally(() => { this.queued--; });
  }

  receive(s: Session, sender: number, dataId: string, data: Uint8Array): void {
    if (dataId !== DRAW_DATA_ID) return;
    this.inbox = this.inbox.then(async () => {
      const sig = await this.assembler.push(sender, data);
      if (sig) this.handle(s, sender, sig.type, sig.text ? JSON.parse(sig.text) : undefined);
    }).catch(() => {});
  }

  private handle(s: Session, from: number, type: DrawType, body: any): void {
    const users = s.client?.users, me = s.client?.session;
    if (me == null || users?.get(from)?.channelId !== users?.get(me)?.channelId) return;
    const others = () => [...this.members].filter(m => m !== from);
    const hosting = !!this.view && this.s === s && !this.host;
    const fromHost = this.s === s && this.host === from;
    if (type === DRAW.on) {
      const h = { s, host: from, w: clampSide(body?.w), h: clampSide(body?.h, 1080), at: Date.now() };
      this.hosts = [...this.hosts.filter(x => (x.s !== s || x.host !== from) && h.at - x.at < SILENT), h];
    } else if (type === DRAW.off) {
      this.hosts = this.hosts.filter(x => x.s !== s || x.host !== from);
      if (fromHost) this.leave();
    } else if (type === DRAW.join && hosting) {
      this.members.add(from);
      let batch: DrawOp[] = [], size = 0, first = true;
      const flush = () => { this.send([from], DRAW.sync, { first, layers: this.layers, ops: batch }); first = false; batch = []; size = 0; };
      for (const op of this.log) {
        const n = JSON.stringify(op).length;
        if (size + n > BATCH && batch.length) flush();
        batch.push(op); size += n;
      }
      flush();
    } else if (type === DRAW.leave && hosting) this.members.delete(from);
    else if (type === DRAW.sync && fromHost) {
      if (body.first) { this.log = []; this.epoch++; this.version++; }
      for (const op of body.ops) if (validOp(op)) this.put(op);
      this.hostLayers(body.layers);
    } else if (fromHost || (hosting && this.members.has(from))) {
      if (type === DRAW.live && validLive(body)) {
        if (!this.log.some(o => o.id === body.id)) {
          if (body.p.length) { this.live.set(body.id, { op: mergeLive(this.live.get(body.id)?.op, body), at: Date.now() }); this.liveVersion++; }
          else this.endLive(body.id);
        }
        if (hosting && (this.fast.has(s) || !this.queued)) this.send(others(), DRAW.live, body);
      } else if (type === DRAW.op && validOp(body)) {
        this.put(body);
        if (hosting) this.send([...this.members], DRAW.op, body);   // to the sender too: it learns the order
      } else if (type === DRAW.undo && typeof body === 'string') {
        this.drop(body);
        if (hosting) this.send(others(), DRAW.undo, body);
      } else if (type === DRAW.layers) {
        if (hosting && validChange(body)) {
          this.layers = applyLayer(this.layers, body);
          this.version++;
          this.send([...this.members], DRAW.layers, { list: this.layers, k: body.k });   // to the sender too
        } else if (fromHost && Array.isArray(body?.list) && body.list.length) {
          this.pending = this.pending.filter(c => c.k !== body.k);
          this.hostLayers(body.list);
        }
      }
    }
  }
}

export const drawRoom = new DrawRoom();
