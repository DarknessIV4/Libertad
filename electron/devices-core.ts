// Linked devices (Settings > Devices): the permanent connection between your own devices, made when one scans the other's QR code.
// Shared by the desktop app (electron/devices.ts) and the phone's backend (mobile/nodejs/src/devices.ts), and takes the DHT as a
// parameter, so it can be tested against a local test network (test/devices.test.ts).
//
// - Every installation has a DEVICE key pair of its own (a random seed kept in devices.json). It is not the identity's key pair:
//   two devices of one identity have the same identity key, and one key can not be told from itself.
// - A QR pairing (electron/pair-core.ts) swaps the two device keys over its authenticated WebRTC channel (see src/lib/pair.ts). Nobody
//   who has not seen the QR code can get a key into the list, and a key that is in the list is checked by HyperDHT itself on every
//   connection (the noise handshake proves the other end holds the secret key).
// - While the app runs, each device listens on its device key and keeps one HyperDHT connection open to each linked device, trying
//   again for as long as it is away. That connection is presence ("both devices are on and recognize each other") and the way the
//   two pages reach each other to set up a sync. The data of a sync does not use it: the pages swap it over WebRTC (src/lib/devices.svelte.ts).
// - Only linked keys are let in (the DHT's firewall). Unlinking sends a "bye", so the other device forgets this one too when it is on.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { cleanName, type Dht, type DhtServer, type DhtSocket } from './p2p-core.ts';
import type { PairDht } from './pair-core.ts';
import { keepsOutgoing } from '../src/core/p2p-wire.ts';
import { nodeOptions, refreshNode, warmUp } from '../src/core/dht-net.ts';
import type { DeviceInfo, PairedDevice, DeviceView, DevicesState } from '../src/core/devices-wire.ts';

export type { DeviceInfo, PairedDevice, DeviceView, DevicesState };

export interface DeviceLinksOptions {
  file: string;
  load: () => Promise<PairDht>;
  dhtOptions?: () => object | undefined | Promise<object | undefined>;
  // What this device is called until the person renames it, and what it is (desktop: 'linux', 'win32', 'darwin'; phone: 'android')
  defaultName: string;
  platform: string;
  onState: (state: DevicesState) => void;
  // A message from a linked device's page (the text of a JSON line), passed on to this device's page
  onLine: (key: string, line: string) => void;
  // Waits between attempts to reach a device that is away (tests make them short)
  retryMs?: number[];
  // false: do not wait for the node to learn the network before trying the devices again (src/core/dht-net.ts warmUp)
  warm?: boolean;
}

const MAX_LINE = 64 * 1024;
const KEY = /^[0-9a-f]{64}$/;
const MAX_DEVICES = 16;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const cleanPlatform = (v: unknown): string => (typeof v === 'string' ? v.replace(/[^a-z0-9._-]/gi, '').slice(0, 20) : '');
const cleanFingerprint = (v: unknown): string => (typeof v === 'string' && v.length <= 200 && /^[0-9a-fA-F:]+$/.test(v) ? v : '');

interface StoreFile { seed: string; key: string; name: string; platform: string; devices: PairedDevice[] }

interface Conn { socket: DhtSocket; key: string; outgoing: boolean; buf: string; ready: boolean }

export class DeviceLinks {
  private o: DeviceLinksOptions;
  private data: StoreFile | null = null;
  private dht: Dht | null = null;
  private server: DhtServer | null = null;
  private keyPair: { publicKey: Uint8Array; secretKey: Uint8Array } | null = null;
  private conns = new Map<string, Conn>();
  private retries = new Map<string, { timer: ReturnType<typeof setTimeout>; step: number }>();
  private connecting = new Set<string>();
  private running = false;
  private starting = false;
  private error = '';
  private writing: Promise<void> = Promise.resolve();

  constructor(o: DeviceLinksOptions) { this.o = o; }

  // ─── What is kept ───────────────────────────────────────────────────────────

  private async load(): Promise<StoreFile> {
    if (this.data) return this.data;
    let d: Partial<StoreFile> = {};
    try { d = JSON.parse(await fs.readFile(this.o.file, 'utf8')) as Partial<StoreFile>; } catch { /* first run */ }
    const seedOk = typeof d.seed === 'string' && /^[0-9a-f]{64}$/.test(d.seed);
    const seed = seedOk ? d.seed! : randomBytes(32).toString('hex');
    // The public key comes from the seed, which needs the DHT library (sodium); it is kept, so listing devices does not
    let key = seedOk && typeof d.key === 'string' && KEY.test(d.key) ? d.key : '';
    if (!key) key = hex((await this.o.load()).keyPair(unhex(seed)).publicKey);
    this.data = {
      seed, key,
      name: cleanName(d.name) || this.o.defaultName,
      platform: cleanPlatform(d.platform) || this.o.platform,
      devices: Array.isArray(d.devices) ? d.devices.filter(x => x && KEY.test(x.key) && x.key !== key).slice(0, MAX_DEVICES).map(x => ({
        key: x.key, name: cleanName(x.name) || 'Device', platform: cleanPlatform(x.platform), fingerprint: cleanFingerprint(x.fingerprint),
        pairedAt: Number(x.pairedAt) || Date.now(), lastSeen: x.lastSeen == null ? null : Number(x.lastSeen) || null
      })) : []
    };
    if (!seedOk) await this.save();
    return this.data;
  }

  private save(): Promise<void> {
    if (!this.data) return Promise.resolve();
    const json = JSON.stringify(this.data);
    this.writing = this.writing.then(async () => {
      await fs.mkdir(path.dirname(this.o.file), { recursive: true });
      const tmp = `${this.o.file}.tmp`;
      // The seed is a secret key: only this account may read the file
      await fs.writeFile(tmp, json, { mode: 0o600 });
      await fs.rename(tmp, this.o.file);
    }).catch(() => {});
    return this.writing;
  }

  async snapshot(): Promise<DevicesState> {
    const d = await this.load();
    return {
      self: { key: d.key, name: d.name, platform: d.platform },
      devices: d.devices.map(x => this.view(x)),
      running: this.running,
      error: this.error
    };
  }

  private view(x: PairedDevice): DeviceView {
    const online = !!this.conns.get(x.key)?.ready;
    return { ...x, lastSeen: online ? Date.now() : x.lastSeen, online };
  }

  private async push(): Promise<void> {
    try { this.o.onState(await this.snapshot()); } catch { /* the page is gone */ }
  }

  private find = (key: string) => this.data?.devices.find(x => x.key === key);

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  // Joins the network when there is a linked device to be reached; does nothing otherwise
  async start(): Promise<void> {
    const d = await this.load();
    if (this.running || this.starting || !d.devices.length) return;
    this.starting = true;
    this.error = '';
    try {
      const DHT = await this.o.load();
      const keyPair = DHT.keyPair(unhex(d.seed));
      const dht = new DHT(nodeOptions(await this.o.dhtOptions?.()));
      // A dropped connection reports itself here; nobody needs to hear about it
      (dht as unknown as { on?: (ev: string, fn: () => void) => void }).on?.('error', () => {});
      this.dht = dht;
      this.keyPair = keyPair;
      const server = dht.createServer({ firewall: pk => !this.find(hex(pk)) }, socket => this.attach(socket, false));
      this.server = server;
      await server.listen(keyPair);
      this.running = true;
      for (const x of d.devices) this.reach(x.key, 0);
      // A new node cannot punch through a router until it knows enough of the network (src/core/dht-net.ts): the devices that did not answer
      // are tried again as soon as it does
      if (this.o.warm !== false) void warmUp(dht).catch(() => {}).then(() => { if (this.dht === dht) this.reachMissing(); });
    } catch (e) {
      this.error = (e as Error).message || 'Could not join the network';
      await this.shutdown();
    } finally {
      this.starting = false;
      await this.push();
    }
  }

  private async shutdown(): Promise<void> {
    this.running = false;
    for (const r of this.retries.values()) clearTimeout(r.timer);
    this.retries.clear();
    for (const c of [...this.conns.values()]) c.socket.destroy();
    this.conns.clear();
    this.connecting.clear();
    const server = this.server, dht = this.dht;
    this.server = null; this.dht = null; this.keyPair = null;
    await server?.close().catch(() => {});
    await dht?.destroy().catch(() => {});
  }

  async stop(): Promise<void> {
    await this.shutdown();
    await this.push();
  }

  // ─── Linking ────────────────────────────────────────────────────────────────

  // The other device, learned from the QR pairing. Linking a device again (a new QR code) renews it.
  async add(info: unknown, fingerprint: unknown): Promise<DeviceView> {
    const d = await this.load();
    const i = info as Partial<DeviceInfo> | null;
    if (!i || typeof i.key !== 'string' || !KEY.test(i.key)) throw new Error('The other device did not give a device key.');
    if (i.key === d.key) throw new Error('That is this device.');
    const known = this.find(i.key);
    if (known) {
      known.name = cleanName(i.name) || known.name;
      known.platform = cleanPlatform(i.platform) || known.platform;
      known.fingerprint = cleanFingerprint(fingerprint) || known.fingerprint;
      known.pairedAt = Date.now();
    } else {
      if (d.devices.length >= MAX_DEVICES) throw new Error(`At most ${MAX_DEVICES} devices can be linked. Unlink one first.`);
      d.devices.push({ key: i.key, name: cleanName(i.name) || 'Device', platform: cleanPlatform(i.platform), fingerprint: cleanFingerprint(fingerprint), pairedAt: Date.now(), lastSeen: null });
    }
    await this.save();
    if (this.running) this.reach(i.key, 0);
    else await this.start();
    await this.push();
    return this.view(this.find(i.key)!);
  }

  // Forgets a device. When it is on, it is told, and forgets this one too.
  async remove(key: string, tell = true): Promise<void> {
    const d = await this.load();
    if (!this.find(key)) return;
    if (tell) this.write(key, { t: 'bye' });
    d.devices = d.devices.filter(x => x.key !== key);
    const r = this.retries.get(key);
    if (r) clearTimeout(r.timer);
    this.retries.delete(key);
    const c = this.conns.get(key);
    this.conns.delete(key);
    // The "bye" is written before the connection goes; destroy() would drop it, so the connection is ended instead
    if (c) { if (tell) c.socket.end(); else c.socket.destroy(); }
    await this.save();
    if (!d.devices.length) await this.shutdown();
    await this.push();
  }

  async rename(name: string): Promise<void> {
    const d = await this.load();
    const clean = cleanName(name);
    if (!clean) throw new Error('Give the device a name.');
    d.name = clean;
    await this.save();
    for (const c of this.conns.values()) this.sayHello(c);
    await this.push();
  }

  // A line for a linked device's page. False when that device is not connected now.
  send(key: string, line: string): boolean {
    if (line.length > MAX_LINE - 64) throw new Error('Message too large.');
    return this.write(key, { t: 'sig', d: line });
  }

  // ─── Connections ────────────────────────────────────────────────────────────

  private write(key: string, msg: object): boolean {
    const c = this.conns.get(key);
    if (!c || c.socket.destroyed || !c.ready) return false;
    c.socket.write(JSON.stringify(msg).replace(/\n/g, ' ') + '\n');
    return true;
  }

  private sayHello(c: Conn): void {
    const d = this.data!;
    c.socket.write(JSON.stringify({ t: 'hello', name: d.name, platform: d.platform }) + '\n');
  }

  private attach(socket: DhtSocket, outgoing: boolean): void {
    socket.on('error', () => {});
    const key = hex(socket.remotePublicKey);
    // The firewall has let only linked keys in; a device unlinked while this one was opening is dropped here
    if (!this.find(key) || !this.running) { socket.destroy(); return; }
    const conn: Conn = { socket, key, outgoing, buf: '', ready: true };
    const old = this.conns.get(key);
    if (old) {
      // Both connected at once: keep the one that the smaller key opened. Two from the same side: the newer.
      const keepNew = old.outgoing === outgoing || outgoing === keepsOutgoing(this.data!.key, key);
      if (!keepNew) { socket.destroy(); return; }
      this.conns.delete(key);
      old.socket.destroy();
    }
    this.conns.set(key, conn);
    const r = this.retries.get(key);
    if (r) clearTimeout(r.timer);
    this.retries.delete(key);
    socket.on('data', (chunk: Buffer) => this.onData(conn, chunk));
    socket.on('close', () => this.onClose(conn));
    this.sayHello(conn);
    const x = this.find(key)!;
    x.lastSeen = Date.now();
    void this.save();
    void this.push();
  }

  private onClose(conn: Conn): void {
    if (this.conns.get(conn.key) !== conn) return;
    this.conns.delete(conn.key);
    const x = this.find(conn.key);
    if (x) { x.lastSeen = Date.now(); void this.save(); }
    void this.push();
    if (this.running && x) this.reach(conn.key, 0, 1500);
  }

  private onData(conn: Conn, chunk: Buffer): void {
    if (this.conns.get(conn.key) !== conn) return;
    conn.buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = conn.buf.indexOf('\n')) >= 0) {
      const line = conn.buf.slice(0, nl);
      conn.buf = conn.buf.slice(nl + 1);
      this.onLine(conn, line);
      if (conn.socket.destroyed) return;
    }
    if (conn.buf.length > MAX_LINE) conn.socket.destroy();
  }

  private onLine(conn: Conn, line: string): void {
    let m: { t?: unknown; name?: unknown; platform?: unknown; d?: unknown };
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const x = this.find(conn.key);
    if (!x) return;
    if (m.t === 'hello') {
      const name = cleanName(m.name), platform = cleanPlatform(m.platform);
      if ((name && name !== x.name) || (platform && platform !== x.platform)) {
        x.name = name || x.name;
        x.platform = platform || x.platform;
        void this.save();
        void this.push();
      }
    } else if (m.t === 'sig' && typeof m.d === 'string') {
      try { this.o.onLine(conn.key, m.d); } catch { /* the page is gone */ }
    } else if (m.t === 'bye') {
      // The other device unlinked this one: nothing is told back
      void this.remove(conn.key, false);
    }
  }

  // Tries to reach a device now or after a delay, and again later while it is away
  private reach(key: string, step: number, delay = 0): void {
    if (!this.running || !this.find(key) || this.conns.has(key) || this.connecting.has(key)) return;
    const old = this.retries.get(key);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => this.connect(key, step), delay);
    timer.unref?.();
    this.retries.set(key, { timer, step });
  }

  // Every linked device that is not connected is tried now, with the waits starting over
  private reachMissing(delay = 0): void {
    if (!this.running) return;
    for (const x of this.data?.devices ?? []) if (!this.conns.has(x.key) && !this.connecting.has(x.key)) this.reach(x.key, 0, delay);
  }

  // The network under the app changed: the node and its server announce themselves again and the devices that are away are tried at once
  networkChanged(): void {
    if (!this.running || !this.dht) return;
    refreshNode(this.dht, this.server ? [this.server] : []);
    this.reachMissing(500);
  }

  private connect(key: string, step: number): void {
    this.retries.delete(key);
    if (!this.running || !this.dht || !this.keyPair || !this.find(key) || this.conns.has(key) || this.connecting.has(key)) return;
    this.connecting.add(key);
    const waits = this.o.retryMs ?? [5000, 15000, 30000, 60000];
    const next = () => { this.connecting.delete(key); this.reach(key, step + 1, waits[Math.min(step, waits.length - 1)]); };
    let socket: DhtSocket;
    try { socket = this.dht.connect(unhex(key), { keyPair: this.keyPair }); } catch { return next(); }
    socket.on('error', () => {});
    let opened = false;
    socket.once('open', () => {
      opened = true;
      this.connecting.delete(key);
      if (!this.running) return socket.destroy();
      this.attach(socket, true);
    });
    socket.once('close', () => { if (!opened) next(); });
  }
}
