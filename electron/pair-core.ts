// Handing more than an identity to another device (Settings > Identities > QR Code, "Create and connect WebRTC to share additional data").
// Shared by the desktop app (electron/p2p.ts) and the phone's backend (mobile/nodejs/src/p2p.ts).
//
// - The identity itself travels in the codes 1-4. Code 5 holds a one-time meeting point: a throwaway HyperDHT key and a token, and
//   the desktop's address on the local network (a port and its private IPv4 addresses).
//   The two devices use it only to swap the WebRTC descriptions (the page does the WebRTC itself); the data goes over WebRTC.
// - The phone tries the LOCAL NETWORK first (a plain TCP connection to the desktop, which is what nearly always works when both are
//   on the same Wi-Fi), and only when that does not answer in a few seconds it goes over the internet with HyperDHT hole punching.
//   The desktop listens on both at once, and takes whichever the phone arrives on first.
// - The local channel is encrypted and authenticated with a key made from the token (which only the QR code carries), so somebody
//   else on the same network can neither read the descriptions nor change them. The DHT stream is encrypted by HyperDHT itself.
// - The friend list and the friends' pictures of one identity are put in a bundle (text, pictures as base64) that the page sends
//   over WebRTC, and the other device adds to its own.
import { createHash, createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import { cleanName, purgeFriend, clearRemoved, type Dht, type DhtServer, type DhtSocket, type FriendStore, type ProfileStore } from './p2p-core.ts';
import { cleanHash, cleanManifest, type ProfileSlot, type ProfileItem, type BundleResult } from '../src/core/p2p-wire.ts';

// ─── The meeting point ────────────────────────────────────────────────────────

export interface PairDht {
  new (opts?: object): Dht;
  keyPair(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
}

export interface PairingOptions {
  load: () => Promise<PairDht>;
  dhtOptions?: () => object | undefined;
  // A line from the other device (JSON text); null when the link is gone. A line {"status": "..."} says what join() is doing.
  emit: (line: string | null) => void;
  // How long a meeting point stays open (tests make it short)
  ms?: number;
  // The private IPv4 addresses of this computer that go into code 5 (tests give their own; empty leaves the local way out)
  lanAddresses?: () => string[];
  // Which addresses may be used at all (private networks only; tests allow the loopback one)
  allowIp?: (ip: string) => boolean;
  // How long the local network gets before the internet is tried, and how long the internet gets in all (tests make them short)
  lanMs?: number;
  dhtMs?: number;
  // The port of the local channel (default PAIR_PORT; tests use 0 so that several can run at once)
  lanPort?: number;
  // The addresses this computer sends the outward "knock" packets to (default: the other addresses of its own networks); tests give their own
  lanSweep?: (own: string[]) => string[];
  // Tests: the port the phone's knock packets leave from (default: the port in the code, which is what lets them through a firewall)
  knockFrom?: number;
  // Tests: leave out the direct connection, so only the connection that the computer makes outward is tried
  lanDirect?: boolean;
}

const MAX_LINE = 64 * 1024;
// The local network answers in well under a second when it is going to; a network that does not is not waited for long
const LAN_MS = 6_000;
// The port the local channel listens on when it is free: a firewall that blocks incoming connections (ufw, firewalld) can then be told
// about it once. When it is taken, any free port is used and the code carries that one.
export const PAIR_PORT = 47600;
// The short tries on the local network between the attempts over the internet
const LAN_RETRY_MS = 3_000;
// All the attempts over HyperDHT together. The page's call to the backend waits longer than this (native-android.ts, LONG_CALLS).
const DHT_MS = 70_000;
// One attempt: hyperdht gives up on a hole punch by itself after a while, and a new attempt often works where one did not
const DHT_TRY_MS = 20_000;
// Waits until the node has found its way into the network (a short limit: it works without, only less often)
// A node is ready when it has joined the network AND knows enough other nodes. The second part matters for hole punching: a node works out
// what its router does (NAT type) by pinging at least four nodes of its table. A new node that connects at once has too few, cannot tell,
// and hyperdht then gives up the punch at once ("HOLEPUNCH_ABORTED") where the friends' node, which has been up for a while and knows
// dozens of nodes, punches without trouble. So a new node first looks up a few random keys, which fills its table.
const WARM_NODES = 12;
const ready = async (d: Dht): Promise<void> => {
  const x = d as unknown as { fullyBootstrapped?: () => Promise<void>; nodes?: { length: number }; lookup?: (target: Uint8Array) => AsyncIterable<unknown> };
  if (x.fullyBootstrapped) await Promise.race([x.fullyBootstrapped.call(d), sleep(10_000)]).catch(() => {});
  if (!x.lookup || !x.nodes) return;
  const until = Date.now() + 8_000;
  for (let round = 0; round < 4 && Date.now() < until && x.nodes.length < WARM_NODES; round++) {
    const before = x.nodes.length;
    try {
      const walk = (async () => { for await (const _ of x.lookup!(randomBytes(32))) { if (x.nodes!.length >= WARM_NODES) break; } })();
      await Promise.race([walk, sleep(Math.max(500, Math.min(3_000, until - Date.now())))]);
    } catch { /* a lookup that fails is only a smaller table */ }
    if (x.nodes.length === before) break;   // the network has no more to tell (a small test network)
  }
};
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const why = (e: unknown): string => String((e as Error)?.message ?? e ?? 'unknown error').split('\n')[0].slice(0, 160);

// The code 5 holds: <public key>:<token> and, when this computer has a local address, :<port>:<ip>,<ip>
// (at most four, private IPv4 only). Older codes have no local part, and the phone then goes straight to HyperDHT.
const IPV4 = '(?:\\d{1,3}\\.){3}\\d{1,3}';
export const PAIR_CODE = new RegExp(`^([0-9a-f]{64}):([0-9a-f]{32})(?::(\\d{1,5}):(${IPV4}(?:,${IPV4}){0,3}))?$`);

export interface PairTarget { key: string; token: string; port: number; ips: string[] }

// Only addresses of a private network: a code can not make the phone knock on somebody's door on the internet
export function isPrivateIpv4(ip: string): boolean {
  const o = ip.split('.').map(Number);
  if (o.length !== 4 || o.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = o;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

export function parsePairTarget(code: string, allow: (ip: string) => boolean = isPrivateIpv4): PairTarget | null {
  const m = PAIR_CODE.exec(String(code).trim());
  if (!m) return null;
  const port = m[3] ? Number(m[3]) : 0;
  const ips = m[4] ? m[4].split(',').filter(allow) : [];
  return { key: m[1], token: m[2], port: port >= 1 && port <= 65535 ? port : 0, ips: port >= 1 && port <= 65535 ? ips : [] };
}

// The private IPv4 addresses of this computer, the likeliest home network first: 192.168.x.x, then 10.x.x.x, then 172.16-31.x.x. Adapters of
// virtual machines, containers and VPNs come last (they are rarely where the phone is), and only four are kept to keep the code small.
const VIRTUAL = /docker|veth|br-|virbr|vmnet|vboxnet|virtualbox|vmware|wsl|default switch|tailscale|zerotier|^zt|hamachi|tun\d|tap\d|utun|vpn/i;
export function lanAddresses(): string[] {
  let list: [string, os.NetworkInterfaceInfo[] | undefined][];
  try { list = Object.entries(os.networkInterfaces()); } catch { return []; }   // some systems refuse to list them
  const found: { ip: string; rank: number }[] = [];
  for (const [name, infos] of list) {
    for (const i of infos ?? []) {
      const v4 = i.family === 'IPv4' || (i.family as unknown) === 4;
      if (!v4 || i.internal || !isPrivateIpv4(i.address)) continue;
      const [a, b] = i.address.split('.').map(Number);
      const range = a === 192 && b === 168 ? 0 : a === 10 ? 1 : a === 172 ? 2 : 3;
      found.push({ ip: i.address, rank: (VIRTUAL.test(name) ? 10 : 0) + range });
    }
  }
  return [...new Set(found.sort((x, y) => x.rank - y.rank).map(f => f.ip))].slice(0, 4);
}

// ─── The local channel ────────────────────────────────────────────────────────
// What both kinds of link (the HyperDHT stream and the local channel) look like to the code that reads lines
interface PairSocket {
  on(ev: string, fn: (...a: any[]) => void): unknown;
  write(data: string): unknown;
  destroy(): unknown;
}

const FRAME_MAX = MAX_LINE + 1024;
const HELLO = '{"hello":"libertad-pair"}';

// TCP carrying AES-256-GCM frames. The host sends 16 random bytes first; both sides make the session key from them and from the token
// (so nothing recorded on the network can be played back later). Then each frame is <length><encrypted data><tag>, with a counter
// as its nonce (one direction each), so a frame that is changed, left out, repeated or swapped is refused. The guest's first frame says
// hello, and the host's first answers it: that is how the guest knows it reached the right computer and not just somebody listening.
// Emits 'open' when that is done, then 'data' (decrypted) and 'close'.
class LanChannel extends EventEmitter implements PairSocket {
  private buf: Buffer = Buffer.alloc(0);
  private key: Buffer | null = null;
  private tx = 0;
  private rx = 0;
  private opened = false;
  private dead = false;
  private raw: net.Socket;
  private base: Buffer;
  private host: boolean;

  constructor(raw: net.Socket, base: Buffer, host: boolean) {
    super();
    this.raw = raw;
    this.base = base;
    this.host = host;
    raw.setNoDelay(true);
    raw.on('error', () => {});
    raw.on('close', () => this.end());
    raw.on('data', (chunk: Buffer) => this.onRaw(chunk));
    if (host) {
      const salt = randomBytes(16);
      this.key = createHmac('sha256', base).update(salt).digest();
      raw.write(salt);
    }
  }

  static base(token: string): Buffer { return createHmac('sha256', Buffer.from(token, 'hex')).update('libertad-pair-lan-v1').digest(); }

  private nonce(sending: boolean, n: number): Buffer {
    // Host to guest is 1, guest to host is 2
    const b = Buffer.alloc(12);
    b[0] = sending === this.host ? 1 : 2;
    b.writeUInt32BE(Math.floor(n / 2 ** 32), 4);
    b.writeUInt32BE(n % 2 ** 32, 8);
    return b;
  }

  private frame(data: Buffer | string): void {
    if (this.dead || !this.key) return;
    const c = createCipheriv('aes-256-gcm', this.key, this.nonce(true, this.tx++));
    const body = Buffer.concat([c.update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data), c.final(), c.getAuthTag()]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    this.raw.write(Buffer.concat([head, body]));
  }

  private onRaw(chunk: Buffer): void {
    // An exception thrown out of a socket's 'data' event is not caught by anybody: it ends the whole process (on the phone, the
    // backend that every call of the page goes through). Whatever goes wrong here only ends this link.
    try { this.parse(chunk); } catch { this.destroy(); }
  }

  private parse(chunk: Buffer): void {
    if (this.dead) return;
    this.buf = Buffer.concat([this.buf, chunk]);
    if (!this.key) {
      if (this.buf.length < 16) return;
      this.key = createHmac('sha256', this.base).update(this.buf.subarray(0, 16)).digest();
      this.buf = this.buf.subarray(16);
      this.frame(HELLO);
    }
    while (!this.dead && this.buf.length >= 4) {
      const n = this.buf.readUInt32BE(0);
      if (n < 16 || n > FRAME_MAX) return this.destroy();
      if (this.buf.length < 4 + n) return;
      const body = this.buf.subarray(4, 4 + n);
      this.buf = this.buf.subarray(4 + n);
      let text: Buffer;
      try {
        const d = createDecipheriv('aes-256-gcm', this.key!, this.nonce(false, this.rx++));
        d.setAuthTag(body.subarray(n - 16));
        text = Buffer.concat([d.update(body.subarray(0, n - 16)), d.final()]);
      } catch { return this.destroy(); }   // not made with this token, or changed on the way
      if (this.opened) { this.emit('data', text); continue; }
      if (text.toString('utf8') !== HELLO) return this.destroy();
      if (this.host) {
        // The host decides BEFORE it answers whether this is the link it keeps (a phone that tries several addresses of this computer
        // opens several). If it dropped this one only after answering, the phone could have chosen the very link that is dropped.
        this.emit('hello');
        if (this.dead) return;
        this.frame(HELLO);   // the answer; the guest waits for it
      }
      this.opened = true;
      this.emit('open');
    }
  }

  write(text: string): boolean {
    if (!this.opened) return false;
    // Frames of at most 16 kB; the reader puts the lines together
    const bytes = Buffer.from(text, 'utf8');
    for (let at = 0; at < bytes.length; at += 16 * 1024) this.frame(bytes.subarray(at, at + 16 * 1024));
    return true;
  }

  private end(): void {
    if (this.dead) return;
    this.dead = true;
    this.emit('close');
  }

  destroy(): void {
    this.raw.destroy();
    this.end();
  }
}

// The phone: tries every address of the desktop at the same time and keeps the first that answers properly
function connectLan(ips: string[], port: number, token: string, ms: number, signal?: AbortSignal): Promise<LanChannel> {
  return new Promise((resolve, reject) => {
    const base = LanChannel.base(token);
    const raws: net.Socket[] = [];
    let left = ips.length;
    let over = false;
    let reason = '';
    // Closes every attempt but the one that won
    const stop = (keep?: net.Socket) => { over = true; clearTimeout(timer); for (const r of raws) if (r !== keep) r.destroy(); };
    const timer = setTimeout(() => {
      if (over) return;
      stop();
      reject(new Error(`no answer in ${Math.round(ms / 1000)} s${reason ? ` (${reason})` : ''}: the desktop is not on this network, or a firewall blocks it`));
    }, ms);
    for (const host of ips) {
      const raw = net.connect({ host, port });
      raws.push(raw);
      // An attempt that fails is counted once, however many of its events say so (an error is followed by a close)
      let lost = false;
      const lose = (why: string) => {
        if (lost) return;
        lost = true;
        reason ||= why;
        if (!over && --left <= 0) { stop(); reject(new Error(reason)); }
      };
      raw.on('error', e => lose(why(e)));
      raw.once('close', () => lose('the other end hung up'));
      raw.once('connect', () => {
        const ch = new LanChannel(raw, base, false);
        ch.once('open', () => { if (over) { ch.destroy(); return; } stop(raw); resolve(ch); });
      });
    }
    if (!ips.length) { stop(); reject(new Error('no address')); }
    signal?.addEventListener('abort', () => { if (!over) { stop(); reject(new Error('Stopped')); } }, { once: true });
  });
}


// ─── The local network the other way round ───────────────────────────────────
// A computer with a firewall that drops incoming connections (ufw, firewalld) never sees the phone's TCP connection, and no code can
// change that. What a stateful firewall does let in is the answer to something this computer sent first. So:
//  1. The computer keeps sending small UDP "knock" packets, from its pairing port, to the other addresses of its own network. Each one
//     makes the firewall expect an answer from that address and that port.
//  2. The phone opens a TCP port of its own and sends one UDP packet, from the same port number, to the computer's port: for the
//     firewall that is the answer it expected, so it goes through. The packet says (signed with the token) which TCP port the phone opened.
//  3. The computer connects OUT to that port (outgoing connections are never blocked) and the usual encrypted channel is made over it.
const KNOCK = Buffer.from('LBTK');
const HERE = Buffer.from('LBTH');
const hereMac = (base: Buffer, port: number, nonce: Buffer): Buffer => createHmac('sha256', base).update('here').update(String(port)).update(nonce).digest().subarray(0, 16);
function hereMessage(base: Buffer, port: number): Buffer {
  const nonce = randomBytes(8);
  const head = Buffer.alloc(2);
  head.writeUInt16BE(port);
  return Buffer.concat([HERE, head, nonce, hereMac(base, port, nonce)]);
}
function parseHere(base: Buffer, msg: Buffer): number {
  if (msg.length !== 4 + 2 + 8 + 16 || !msg.subarray(0, 4).equals(HERE)) return 0;
  const port = msg.readUInt16BE(4);
  const mac = hereMac(base, port, msg.subarray(6, 14));
  return port >= 1 && timingSafeEqual(mac, msg.subarray(14)) ? port : 0;
}

// The other addresses of the networks the given addresses belong to (at most 4094, and never a network wider than /20)
export function sweepAddresses(own: string[]): string[] {
  let list: [string, os.NetworkInterfaceInfo[] | undefined][];
  try { list = Object.entries(os.networkInterfaces()); } catch { return []; }
  const out: string[] = [];
  const toInt = (ip: string) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
  const toIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  for (const [, infos] of list) {
    for (const i of infos ?? []) {
      if (!own.includes(i.address) || !i.netmask) continue;
      const mask = toInt(i.netmask) >>> 0;
      const prefix = 32 - Math.round(Math.log2(2 ** 32 - mask));
      const use = Math.max(prefix, 20);
      const m = (use === 0 ? 0 : (0xffffffff << (32 - use))) >>> 0;
      const net = (toInt(i.address) & m) >>> 0;
      for (let h = 1; h < 2 ** (32 - use) - 1; h++) {
        const ip = toIp(net + h);
        if (ip !== i.address) out.push(ip);
      }
    }
  }
  return [...new Set(out)];
}

// The phone: opens a TCP port, tells the computer about it with UDP packets, and waits for the computer to connect to it
function reverseLan(ips: string[], port: number, token: string, ms: number, from: number): { promise: Promise<LanChannel>; cancel: () => void } {
  const base = LanChannel.base(token);
  let cancel = () => {};
  const promise = new Promise<LanChannel>((resolve, reject) => {
    let over = false;
    const chans = new Set<LanChannel>();
    const srv = net.createServer(raw => {
      if (over) { raw.destroy(); return; }
      const ch = new LanChannel(raw, base, false);
      chans.add(ch);
      ch.once('close', () => chans.delete(ch));
      ch.once('open', () => {
        if (over) { ch.destroy(); return; }
        chans.delete(ch);
        finish();
        resolve(ch);
      });
    });
    srv.on('error', () => {});
    const udp = dgram.createSocket('udp4');
    udp.on('error', () => {});
    let tick: ReturnType<typeof setInterval> | undefined;
    const timer = setTimeout(() => { if (!over) { finish(); reject(new Error('the computer did not connect back')); } }, ms);
    function finish() {
      over = true;
      clearTimeout(timer);
      clearInterval(tick);
      try { udp.close(); } catch { /* closed already */ }
      srv.close();
      for (const c of chans) c.destroy();
    }
    cancel = () => { if (!over) { finish(); reject(new Error('Stopped')); } };
    srv.listen({ port: 0, host: '0.0.0.0' }, () => {
      const mine = (srv.address() as net.AddressInfo).port;
      const knock = () => { const msg = hereMessage(base, mine); for (const ip of ips) udp.send(msg, port, ip, () => {}); };
      udp.bind(from, '0.0.0.0', () => { knock(); tick = setInterval(knock, 400); });
      udp.once('error', e => { if (!over) { finish(); reject(e); } });
    });
  });
  promise.catch(() => {});
  return { promise, cancel: () => cancel() };
}

export function createPairing(opts: PairingOptions) {
  let dht: Dht | null = null;
  let server: DhtServer | null = null;
  let lan: net.Server | null = null;
  // The UDP socket of the outward knock packets, and the timer that sends them
  let knocker: dgram.Socket | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  // Connections to the local port that have not proved yet that they know the token
  const strangers = new Set<LanChannel>();
  let socket: PairSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Bumped by every open/join/close: a late event of an older link is ignored
  let run = 0;

  const note = (text: string) => { try { opts.emit(JSON.stringify({ status: text })); } catch { /* the page is gone */ } };

  async function close(): Promise<void> {
    run++;
    clearTimeout(timer);
    const s = socket, srv = server, d = dht, l = lan, k = knocker;
    socket = null; server = null; dht = null; lan = null; knocker = null;
    clearInterval(sweepTimer);
    try { k?.close(); } catch { /* closed already */ }
    s?.destroy();
    for (const c of [...strangers]) c.destroy();
    strangers.clear();
    l?.close();
    await srv?.close().catch(() => {});
    await d?.destroy().catch(() => {});
  }

  // Lines of JSON, one per message. On the HyperDHT stream the first line of a guest proves it saw the code (it is not passed on);
  // the local channel has proved it already (token = null).
  function read(sock: PairSocket, mine: number, token: string | null, onReady: () => void): void {
    let buf = '';
    let proved = token === null;
    sock.on('error', () => {});
    sock.on('data', (chunk: Buffer) => {
      if (mine !== run) return;
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!proved) {
          let given = '';
          try { given = String(JSON.parse(line).hello ?? ''); } catch { /* not a hello */ }
          if (!same(given, token!)) { sock.destroy(); return; }
          proved = true;
          onReady();
        } else if (line) opts.emit(line);
      }
      if (buf.length > MAX_LINE) sock.destroy();
    });
    sock.on('close', () => {
      if (mine !== run || socket !== sock) return;
      socket = null;
      opts.emit(null);
    });
  }

  // hyperdht lets a node make one "random NAT" hole punch (mobile networks and some routers) per 20 seconds, and answers every other one at
  // once with "try later", which shows up as HOLEPUNCH_ABORTED. Retrying a second later therefore never got to try. These nodes live for
  // one pairing and make one connection, so the pause is turned down to 1 ms: the punches still run one at a time. (Friends calls retry
  // every 5 to 60 seconds, which is why they were not hit by this.)
  const newNode = (DHT: PairDht): Dht => {
    const d = new DHT({ randomPunchInterval: 1, ...opts.dhtOptions?.() });
    (d as unknown as { on?: (ev: string, fn: () => void) => void }).on?.('error', () => {});
    return d;
  };

  return {
    // The device that shows the code: opens the meeting point (the local port and the HyperDHT one) and returns what code 5 holds
    async open(): Promise<string> {
      await close();
      const mine = run;
      const DHT = await opts.load();
      const keyPair = DHT.keyPair(randomBytes(32));
      const token = randomBytes(16).toString('hex');
      const arm = () => { timer = setTimeout(() => { void close(); opts.emit(null); }, opts.ms ?? 5 * 60_000); };

      // 1. The local network: a port that anybody who has the token can use. Up in a moment, and its address goes into the code.
      let local = '';
      try {
        const ips = (opts.lanAddresses ?? lanAddresses)().filter(opts.allowIp ?? isPrivateIpv4).slice(0, 4);
        if (ips.length) {
          const base = LanChannel.base(token);
          // A connection to the local port, or one that this computer made to the phone: the same checks for both
          const take = (raw: net.Socket) => {
            if (mine !== run || socket) { raw.destroy(); return; }
            const ch = new LanChannel(raw, base, true);
            strangers.add(ch);
            // Somebody who does not prove it knows the token within a few seconds is dropped
            const wait = setTimeout(() => ch.destroy(), 10_000);
            ch.once('close', () => { clearTimeout(wait); strangers.delete(ch); });
            // The first one that proves it has the token keeps the place, and is claimed before it is answered: the others are dropped
            // without an answer, so the phone can not end up with a link that this side has let go of
            ch.once('hello', () => {
              if (mine !== run || socket) { ch.destroy(); return; }
              socket = ch;
              clearTimeout(wait);
              strangers.delete(ch);
              note('The phone reached this computer over the local network.');
            });
            ch.once('open', () => {
              if (socket !== ch) return;
              read(ch, mine, null, () => {});
            });
          };
          const srv = net.createServer(take);
          srv.on('error', () => {});
          const listenOn = (port: number) => new Promise<void>((resolve, reject) => { srv.once('error', reject); srv.listen({ port, host: '0.0.0.0' }, () => { srv.off('error', reject); resolve(); }); });
          // The fixed port first (tests ask for any port), a free one when it is taken
          try { await listenOn(opts.lanPort ?? PAIR_PORT); } catch { await listenOn(0); }
          if (mine !== run) { srv.close(); throw new Error('Cancelled'); }
          lan = srv;
          const tcpPort = (srv.address() as net.AddressInfo).port;
          local = `:${tcpPort}:${ips.join(',')}`;

          // The way round that needs no change in the firewall (see "The local network the other way round")
          try {
            const udp = dgram.createSocket('udp4');
            udp.on('error', () => {});
            const dialed = new Set<string>();
            udp.on('message', (msg, rinfo) => {
              if (mine !== run || socket) return;
              const port = parseHere(base, msg);
              const key = `${rinfo.address}:${port}`;
              if (!port || dialed.has(key)) return;
              dialed.add(key);
              setTimeout(() => dialed.delete(key), 3_000);
              const raw = net.connect({ host: rinfo.address, port });
              raw.on('error', () => {});
              const giveUp = setTimeout(() => raw.destroy(), 5_000);
              raw.once('connect', () => { clearTimeout(giveUp); take(raw); });
              raw.once('close', () => clearTimeout(giveUp));
            });
            await new Promise<void>((resolve, reject) => { udp.once('error', reject); udp.bind(tcpPort, '0.0.0.0', () => { udp.off('error', reject); resolve(); }); });
            if (mine !== run) { udp.close(); throw new Error('Cancelled'); }
            knocker = udp;
            const targets = (opts.lanSweep ?? sweepAddresses)(ips);
            const sweep = () => {
              if (mine !== run || socket || !targets.length) return;
              let i = 0;
              const step = () => {
                if (mine !== run || socket) return;
                for (let n = 0; n < 256 && i < targets.length; n++, i++) { try { udp.send(KNOCK, tcpPort, targets[i]!, () => {}); } catch { /* not reachable */ } }
                if (i < targets.length) setImmediate(step);
              };
              step();
            };
            sweep();
            sweepTimer = setInterval(sweep, targets.length > 512 ? 3_000 : 1_500);
          } catch (e) {
            if ((e as Error).message === 'Cancelled') throw e;
            // no knocking: the direct connection and the internet way are still there
          }
        }
      } catch (e) {
        if ((e as Error).message === 'Cancelled') throw e;
        local = '';   // the internet way is still there
      }

      // 2. HyperDHT, for when the devices are not on the same network. A new node has to learn what its network allows before others can
      // reach it. With the local port open this is not waited for (the code is shown at once); without it, it is, so that a failure shows.
      const up = (async () => {
        let lastErr: unknown;
        // The node is made again when it could not start (a socket that could not be opened, a network that was not there yet)
        for (let attempt = 1; attempt <= 3; attempt++) {
          if (mine !== run) throw new Error('Cancelled');
          try {
            const d = newNode(DHT);
            dht = d;
            await ready(d);
            if (mine !== run) throw new Error('Cancelled');
            const srv = d.createServer({}, sock => {
              if (mine !== run || socket) { sock.destroy(); return; }
              // Somebody who does not say the token within a few seconds is dropped
              const wait = setTimeout(() => { if (socket !== sock) sock.destroy(); }, 10_000);
              sock.on('close', () => clearTimeout(wait));
              read(sock, mine, token, () => { clearTimeout(wait); socket = sock; note('The phone reached this computer over the internet.'); });
            });
            server = srv;
            await srv.listen(keyPair);
            if (mine !== run) throw new Error('Cancelled');
            return;
          } catch (e) {
            if ((e as Error).message === 'Cancelled' || mine !== run) throw e;
            lastErr = e;
            const bad = dht, badServer = server;
            server = null; dht = null;
            await badServer?.close().catch(() => {});
            await bad?.destroy().catch(() => {});
            await sleep(1_000 * attempt);
          }
        }
        throw lastErr;
      })();
      // With the local port open the code is shown at once and this runs on; when it fails the page is told, so that "waiting for the
      // phone" does not hide that the internet way is not there
      if (local) up.catch(e => { if ((e as Error).message !== 'Cancelled' && mine === run) note(`The internet way is not available on this computer (${why(e)}).`); });
      else await up;

      arm();
      return `${hex(keyPair.publicKey)}:${token}${local}`;
    },

    // The device that read the code: first the local network, then HyperDHT (resolves when the link is open)
    async join(code: string): Promise<void> {
      const target = parsePairTarget(code, opts.allowIp);
      if (!target) throw new Error('That is not a WebRTC code.');
      await close();
      const mine = run;
      const arm = () => { timer = setTimeout(() => { void close(); opts.emit(null); }, opts.ms ?? 5 * 60_000); };
      const hello = (sock: PairSocket) => sock.write(JSON.stringify({ hello: target.token }) + '\n');
      let localWhy = '';

      // 1. The local network
      const haveLan = !!(target.port && target.ips.length);
      // Two ways at once: a connection to the desktop's port, and the one the desktop makes to the phone when a firewall there drops
      // incoming connections. The first that is up wins, the other is stopped.
      const tryLan = async (ms: number): Promise<boolean> => {
        const stopDirect = new AbortController();
        const direct = opts.lanDirect === false
          ? Promise.reject(new Error('not tried'))
          : connectLan(target.ips, target.port, target.token, ms, stopDirect.signal);
        const back = reverseLan(target.ips, target.port, target.token, ms, opts.knockFrom ?? target.port);
        let directWhy = '';
        const ch = await new Promise<LanChannel | null>(resolve => {
          let failed = 0;
          const done = (c: LanChannel) => resolve(c);
          const fail = () => { if (++failed === 2) resolve(null); };
          direct.then(done, e => { directWhy = why(e); fail(); });
          back.promise.then(done, fail);
        });
        stopDirect.abort();
        back.cancel();
        if (!ch) { localWhy = directWhy; return false; }
        if (mine !== run) { ch.destroy(); throw new Error('Cancelled'); }
        socket = ch;
        read(ch, mine, null, () => {});
        arm();
        return true;
      };
      if (haveLan) {
        note('Looking for the other device on this network...');
        if (await tryLan(opts.lanMs ?? LAN_MS)) return;
        note('Not found on this network. Trying over the internet...');
      } else note('Reaching the other device over the internet...');

      // 2. HyperDHT. A hole punch between two networks fails now and then, most of all right after a node started: so it is tried again
      // for a good while, and after a few failures on a new node (a new node has a new UDP port, and so a new NAT mapping).
      const deadline = Date.now() + (opts.dhtMs ?? DHT_MS);
      let lastWhy = '', firstWhy = '';
      const peers = () => (dht as unknown as { nodes?: { length: number } } | null)?.nodes?.length;
      try {
        const DHT = await opts.load();
        let d = newNode(DHT);
        dht = d;
        await ready(d);
        for (let attempt = 1; ; attempt++) {
          if (mine !== run) throw new Error('Cancelled');
          const left = deadline - Date.now();
          if (left < 3_000) break;
          if (attempt > 1) {
            note(`Still trying over the internet (attempt ${attempt})...`);
            // The local network gets another short try between the attempts: the first can fail only because the Wi-Fi was asleep
            if (haveLan && await tryLan(Math.min(LAN_RETRY_MS, opts.lanMs ?? LAN_RETRY_MS))) return;
          }
          if (attempt === 3 || attempt === 5) {
            await d.destroy().catch(() => {});
            if (mine !== run) throw new Error('Cancelled');
            d = newNode(DHT);
            dht = d;
            await ready(d);
          }
          const sock = d.connect(unhex(target.key), { keyPair: DHT.keyPair(randomBytes(32)) });
          socket = sock;
          read(sock, mine, null, () => {});
          try {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(() => fail(new Error('No answer')), Math.min(DHT_TRY_MS, left));
              const fail = (e: Error) => { clearTimeout(t); reject(e); };
              sock.once('open', () => { clearTimeout(t); resolve(); });
              sock.once('close', () => fail(new Error('Closed')));
              sock.on('error', e => fail(e as Error));
            });
            arm();
            hello(sock);
            return;
          } catch (e) {
            lastWhy = why(e);
            firstWhy ||= lastWhy;
            socket = null;
            sock.destroy();
            if (mine !== run) throw new Error('Cancelled');
            await sleep(Math.min(1_500 * attempt, 5_000));
          }
        }
      } catch (e) {
        if ((e as Error).message === 'Cancelled') throw e;
        lastWhy = why(e);
      }
      const known0 = peers();
      await close();
      // The first failure is the real one; later ones are often only a consequence of it
      const known = known0;
      const net = (lastWhy && firstWhy && lastWhy !== firstWhy ? `${firstWhy}, then ${lastWhy}` : lastWhy || 'no answer') + (known === undefined ? '' : ` [${known} peers known]`);
      const tried = [localWhy && `local network ${target.ips.map(ip => `${ip}:${target.port}`).join(', ')}: ${localWhy}`, `internet: ${net}`].filter(Boolean).join('; ');
      throw new Error(`The devices could not reach each other (${tried}). Keep the QR window open on the other device and try again. Both need to be online, and on the same Wi-Fi the computer's firewall must allow Libertad.`);
    },

    send(line: string): void {
      if (!socket) throw new Error('The link to the other device is closed.');
      if (line.length > MAX_LINE) throw new Error('Message too large.');
      socket.write(line.replace(/\n/g, ' ') + '\n');
    },

    close
  };
}

export type Pairing = ReturnType<typeof createPairing>;

// ─── The friend bundle ────────────────────────────────────────────────────────

// Friends' pictures that are shared: avatar and profile card (banner and its background). Not the user card shown in servers.
const SHARED_SLOTS: readonly ProfileSlot[] = ['avatar', 'banner', 'profile'];
const MAX_FRIENDS = 2000;

export interface FriendBundle {
  friends: { key: string; name: string; hash?: string; at?: number }[];
  // Friends removed on purpose, and when: only in a sync between the person's own devices, never in the first transfer by QR code
  removed?: { key: string; at: number }[];
  // By friend key: what is kept of their profile, and the pictures as base64
  profiles: Record<string, { text: string; slots: Partial<Record<ProfileSlot, ProfileItem>>; files: Partial<Record<ProfileSlot, string>> }>;
  // Pictures this computer lists for a friend but could not read: the other device says so instead of showing nothing
  unsent?: { key: string; slot: string; why: string }[];
}

// withCards: include the friends' avatars and profile cards
export async function buildFriendBundle(book: FriendStore, kept: ProfileStore, withCards: boolean, withRemoved = false): Promise<FriendBundle> {
  const friends = book.data.friends.filter(f => f.status === 'friend').map(f => ({ key: f.key, name: f.name, ...(f.hash && { hash: f.hash }), ...(f.at && { at: f.at }) }));
  const bundle: FriendBundle = { friends, profiles: {}, ...(withRemoved && { removed: book.data.removed.map(r => ({ ...r })) }) };
  if (!withCards) return bundle;
  for (const f of friends) {
    const meta = await kept.meta(f.key);
    const slots: FriendBundle['profiles'][string]['slots'] = {};
    const files: FriendBundle['profiles'][string]['files'] = {};
    for (const slot of SHARED_SLOTS) {
      const item = meta.slots[slot];
      if (!item) continue;
      if (item.kind === 'file') {
        const bytes = await kept.file(f.key, slot);
        if (!bytes) { (bundle.unsent ??= []).push({ key: f.key, slot, why: 'its file is missing on the computer' }); continue; }
        files[slot] = Buffer.from(bytes).toString('base64');
      }
      slots[slot] = item;
    }
    if (Object.keys(slots).length) bundle.profiles[f.key] = { text: meta.text, slots, files };
  }
  return bundle;
}

// Adds what came to this device's list: friends that are already there are left as they are. Returns how many friends were added.
// Nothing that is not exactly what is allowed gets through (the other side is another program, and may be changed).
export async function applyFriendBundle(book: FriendStore, kept: ProfileStore, input: unknown, self = ''): Promise<BundleResult> {
  const b = input as Partial<FriendBundle> | null;
  if (!b || typeof b !== 'object' || !Array.isArray(b.friends)) throw new Error('The friend list did not arrive correctly.');
  let added = 0, pictures = 0;
  const skipped: string[] = [];
  // A sync between the person's devices says what was removed; a friend that was removed here later than it was added there is not brought back
  const sync = Array.isArray(b.removed);
  const removedKeys: string[] = [];
  for (const r of sync ? b.removed!.slice(0, 500) : []) {
    const key = typeof r?.key === 'string' ? r.key : '';
    const at = Number(r?.at);
    if (!/^[0-9a-f]{64}$/.test(key) || !(at > 0) || key === self) continue;
    const mine = book.data.friends.find(x => x.key === key);
    // Added here after it was removed there: it stays, and the other device learns that from the list
    if (mine && (mine.at ?? 0) >= at) continue;
    if (!mine && !book.data.requests.some(x => x.key === key) && book.data.removed.some(x => x.key === key && x.at >= at)) continue;
    const had = !!mine;
    purgeFriend(book.data, key, at);
    await kept.remove(key);
    if (had) removedKeys.push(key);
  }
  const nameOf = (key: string) => cleanName(b.friends!.find(f => f?.key === key)?.name) || `${key.slice(0, 8)}…`;
  const skip = (key: string, slot: string, why: string) => { if (skipped.length < 8) skipped.push(`${nameOf(key)}'s ${slot === 'profile' ? 'profile card' : slot}: ${why}`); };
  for (const u of Array.isArray(b.unsent) ? b.unsent.slice(0, 50) : []) {
    if (typeof u?.key === 'string' && /^[0-9a-f]{64}$/.test(u.key)) skip(u.key, String(u.slot).slice(0, 12), String(u.why).slice(0, 80));
  }
  for (const f of b.friends.slice(0, MAX_FRIENDS)) {
    const key = typeof f?.key === 'string' ? f.key : '';
    if (!/^[0-9a-f]{64}$/.test(key) || key === self || book.data.blocked.includes(key)) continue;
    const known = book.data.friends.find(x => x.key === key);
    // Removed here after the other device made them a friend: they are not brought back (and that device gets the removal from here)
    const gone = sync ? book.data.removed.find(x => x.key === key) : undefined;
    if (!known && gone && (Number(f.at) || 0) < gone.at) continue;
    if (!known) {
      const hash = cleanHash(f.hash);
      const at = Number(f.at) > 0 ? Number(f.at) : Date.now();
      book.data.friends.push({ key, name: cleanName(f.name), status: 'friend', ...(hash && { hash }), at });
      clearRemoved(book.data, key);
      added++;
    } else if (known.status === 'pending') {
      known.status = 'friend';
      added++;
    }
    // Their pictures: only into what this device does not have yet
    const p = b.profiles?.[key];
    if (!p) continue;
    const manifest = cleanManifest({ text: p.text, slots: p.slots });
    if (!manifest) continue;
    const meta = await kept.meta(key);
    const files: Partial<Record<ProfileSlot, Uint8Array>> = {};
    let changed = false;
    for (const slot of SHARED_SLOTS) {
      const item = manifest.slots[slot];
      // Listed by the other device but not allowed here (a type, a size): said, not silently dropped
      if (!item) { if (p.slots?.[slot]) skip(key, slot, 'its type or size is not allowed'); continue; }
      if (meta.slots[slot]) continue;
      if (item.kind === 'file') {
        const given = p.files?.[slot];
        if (typeof given !== 'string') { skip(key, slot, 'the picture did not come with the list'); continue; }
        const raw = new Uint8Array(Buffer.from(given, 'base64'));
        if (raw.length !== item.size) { skip(key, slot, `its size differs from the list (${raw.length} B instead of ${item.size} B)`); continue; }
        if (createHash('sha256').update(raw).digest('hex') !== item.hash) { skip(key, slot, 'it arrived damaged'); continue; }
        files[slot] = raw;
        pictures++;
      }
      meta.slots[slot] = item;
      changed = true;
    }
    if (!meta.text && manifest.text) { meta.text = manifest.text; changed = true; }
    if (changed) await kept.save(key, meta, files);
  }
  await book.save();
  return { added, pictures, skipped, removed: removedKeys.length, removedKeys };
}

// The bundle as text, which is what the page sends over WebRTC (and what crosses to the phone's backend in pieces)
export async function exportBundleText(book: FriendStore, kept: ProfileStore, withCards: boolean, withRemoved = false): Promise<string> {
  return JSON.stringify(await buildFriendBundle(book, kept, withCards, withRemoved));
}

export async function importBundleText(book: FriendStore, kept: ProfileStore, text: string, self = ''): Promise<BundleResult> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error('The friend list did not arrive correctly.'); }
  return applyFriendBundle(book, kept, parsed, self);
}
