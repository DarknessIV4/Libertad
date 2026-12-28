// HyperDHT itself over TCP, beside UDP. dht-rpc takes its socket layer (`udx`) as an option, so a second node gets one whose
// datagrams travel on one TLS WebSocket to a relay (scripts/tunnel-hub.mjs, {t:'udp'}), which sends them on as real UDP. Lookups,
// announces and the encrypted streams are HyperDHT's own, so the other side needs nothing new: a plain UDP node can be reached.
//
// udx streams are native and only run on native sockets. So each socket here is a real one on 127.0.0.1, with one more loopback
// socket ("leg") per remote address standing in for that address. Only loopback UDP is used on this computer.
import { EventEmitter } from 'node:events';
import { HybridSocket, Ws, signWith } from './dht-tunnel.ts';
import { LINK_TIMEOUT_MS, tunnelUrls } from '../src/core/dht-net.ts';

interface KeyPair { publicKey: Uint8Array; secretKey: Uint8Array }
const LOOP = '127.0.0.1', CLOSE = 0, MAX_QUEUE = 4 << 20;

// One relay connection, shared by all sockets. A frame is: socket id (2), IPv4 (4), port (2), datagram. Port 0 closes the socket.
class Link {
  ready = false;
  sockets = new Map<number, TcpSocket>();
  private ws?: Ws;
  private retry?: ReturnType<typeof setTimeout>;
  private tries = 0;
  private stopped = false;
  private next = 0;
  private waiting: (() => void)[] = [];
  onup: () => void = () => {};
  private me: KeyPair;
  private urls: () => string[];

  constructor(me: KeyPair, urls: () => string[]) { this.me = me; this.urls = urls; }

  id(): number { do this.next = (this.next + 1) & 0xffff; while (this.sockets.has(this.next)); return this.next; }

  start(): void {
    if (this.stopped || this.ws || this.retry) return;
    const list = this.urls();
    if (!list.length) return;
    const ws = (this.ws = new Ws(list[this.tries % list.length]!));
    ws.onmessage = (data, text) => {
      if (!text) return this.receive(data);
      let m: { t?: string; nonce?: string };
      try { m = JSON.parse(data.toString()); } catch { return ws.close(); }
      if (m.t === 'hello') {
        const sig = signWith(this.me, Buffer.from('libertad-tunnel/udp' + m.nonce));
        ws.send(JSON.stringify({ t: 'udp', key: Buffer.from(this.me.publicKey).toString('hex'), sig: sig.toString('hex') }));
      } else if (m.t === 'ok') {
        this.ready = true;
        for (const f of this.waiting.splice(0)) f();
        this.onup();
      }
    };
    ws.onclose = () => {
      this.ws = undefined;
      // A relay that refused or never answered: the next one. One that worked is tried again first.
      if (!this.ready) this.tries++;
      this.ready = false;
      if (this.stopped) return;
      this.retry = setTimeout(() => { this.retry = undefined; this.start(); }, Math.min(1000 * (this.tries + 1), 15_000));
      this.retry.unref?.();
    };
  }

  up(): Promise<void> { this.start(); return this.ready ? Promise.resolve() : new Promise(r => this.waiting.push(r)); }

  send(id: number, host: string, port: number, data: Uint8Array): void {
    if (!this.ready || this.ws!.queued > MAX_QUEUE) return;   // dropped, as UDP does; udx sends it again
    const head = Buffer.alloc(8);
    head.writeUInt16BE(id, 0);
    host.split('.').forEach((n, i) => { head[2 + i] = Number(n); });
    head.writeUInt16BE(port, 6);
    this.ws!.send(Buffer.concat([head, data]));
  }

  private receive(d: Buffer): void {
    if (d.length < 8) return;
    this.sockets.get(d.readUInt16BE(0))?.inject(d.subarray(2, 6).join('.'), d.readUInt16BE(6), d.subarray(8));
  }

  close(): void { this.stopped = true; clearTimeout(this.retry); this.waiting = []; this.ws?.close(); }
}

interface Leg { sock: any; port: number; host: string; remotePort: number }

// What dht-rpc and hyperdht see as a udx socket
class TcpSocket extends EventEmitter {
  inner: any;
  udx: any;
  private id: number;
  private link: Link;
  private legs = new Map<string, Leg>();
  byPort = new Map<number, Leg>();

  constructor(udx: any, link: Link) {
    super();
    this.udx = udx;
    this.link = link;
    this.id = link.id();
    this.inner = udx.createSocket();
    this.inner.facade = this;
    link.sockets.set(this.id, this);
    this.inner.on('message', (data: Buffer, from: { port: number }) => {
      const leg = this.byPort.get(from.port);
      if (leg) this.emit('message', data, { host: leg.host, port: leg.remotePort, family: 4 });
    });
    this.inner.on('idle', () => this.emit('idle'));
    this.inner.on('busy', () => this.emit('busy'));
    this.inner.on('close', () => {
      for (const l of this.legs.values()) void l.sock.close();
      this.link.send(this.id, '0.0.0.0', CLOSE, new Uint8Array(0));
      this.link.sockets.delete(this.id);
      this.emit('close');
    });
  }

  leg(host: string, remotePort: number): Leg {
    const name = `${host}:${remotePort}`;
    let leg = this.legs.get(name);
    if (!leg) {
      const sock = this.udx.createSocket();
      sock.bind(0, LOOP);
      leg = { sock, port: sock.address().port as number, host, remotePort };
      // What a udx stream sends to this leg goes out to the real address
      sock.on('message', (data: Buffer) => this.link.send(this.id, host, remotePort, data));
      this.legs.set(name, leg);
      this.byPort.set(leg.port, leg);
    }
    return leg;
  }

  // From the relay: handed to the native socket, which gives it to its stream or emits it as a message
  inject(host: string, port: number, data: Uint8Array): void {
    if (!port || this.inner.closing || !this.inner.bound) return;
    this.leg(host, port).sock.trySend(data, this.inner.address().port, LOOP);
  }

  bind(port?: number): void { this.inner.bind(port ?? 0, LOOP); this.emit('listening'); }
  address() { const a = this.inner.address(); return a && { host: '0.0.0.0', family: 4, port: a.port }; }
  get bound() { return this.inner.bound; }
  get closing() { return this.inner.closing; }
  get idle() { return this.inner.idle; }
  get busy() { return this.inner.busy; }
  get streams() { return this.inner.streams; }
  trySend(data: Uint8Array, port: number, host = LOOP): void {
    if (!this.inner.bound) this.bind(0);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) this.link.send(this.id, host, port, data);
  }
  send(data: Uint8Array, port: number, host?: string): Promise<boolean> { this.trySend(data, port, host); return Promise.resolve(true); }
  close(): Promise<void> { return this.inner.close(); }
  setTTL(): void {}
  _addStream(s: unknown) { return this.inner._addStream(s); }
  _removeStream(s: unknown) { return this.inner._removeStream(s); }
}

// Translates a native stream's addresses between the loopback legs and the real ones
function wrapStream(stream: any): any {
  let sock: any = null, host: string | null = null, port = 0;   // null: udx reads "not connected" from it
  const leg = () => sock?.facade?.byPort.get(port) as Leg | undefined;
  Object.defineProperties(stream, {
    socket: { configurable: true, get: () => sock?.facade ?? sock, set: v => { sock = v?.inner ?? v; } },
    remoteHost: { configurable: true, get: () => leg()?.host ?? host, set: v => { host = v; } },
    remotePort: { configurable: true, get: () => leg()?.remotePort ?? port, set: v => { port = v; } }
  });
  const connect = stream.connect.bind(stream), change = stream.changeRemote.bind(stream);
  stream.connect = (s: TcpSocket, id: number, p: number, h = LOOP, o?: object) => {
    if (!s.inner.bound) s.bind(0);
    connect(s.inner, id, s.leg(h, p).port, LOOP, o);
  };
  stream.changeRemote = (s: TcpSocket, id: number, p: number, h = LOOP) => {
    const same = sock === s.inner;
    const done = change(s.inner, id, s.leg(h, p).port, LOOP);
    if (same) stream._previousSocket = null;   // else the socket would drop the stream it still carries
    return done;
  };
  return stream;
}

export function tcpUdx(real: any, link: Link) {
  return {
    createSocket: () => new TcpSocket(real, link),
    createStream(id: number, opts: any = {}) {
      const firewall = opts.firewall;
      return wrapStream(real.createStream(id, !firewall ? opts : {
        ...opts,
        firewall(socket: any, port: number, host: string, family: number) {
          const f = socket.facade as TcpSocket | undefined, leg = f?.byPort.get(port);
          return firewall(f ?? socket, leg?.remotePort ?? port, leg?.host ?? host, family);
        }
      }));
    },
    networkInterfaces: () => real.networkInterfaces(),
    watchNetworkInterfaces: (fn?: () => void) => real.watchNetworkInterfaces(fn),
    lookup: (host: string, opts?: object) => real.lookup(host, opts)
  };
}

// ─── The two nodes side by side ───────────────────────────────────────────────

export interface TcpOptions {
  make: (udx: unknown) => any;                 // a HyperDHT node on that socket layer
  keyPair: KeyPair;                            // the relay lets in friends by this key
  urls?: () => string[];
  blocked?: () => boolean;                     // for tests
  checkMs?: number;
}

const notSelf = () => tunnelUrls().filter(u => !u.startsWith('wss://127.0.0.1'));

// Wraps the UDP node. Dialing tries UDP first, then HyperDHT over TCP. A server also announces over TCP while UDP is blocked
// (not otherwise: the second announcement of the same key would replace the direct one).
export function withTcp<T>(node: T, o: TcpOptions): T {
  const d = node as any;
  const urls = o.urls ?? notSelf;
  // Joined (or gave up joining) and not one node ever answered
  const blocked = o.blocked ?? (() => d.bootstrapped === true && d.nodes?.length === 0);
  const link = new Link(o.keyPair, urls);
  let tcp: any, gone = false;
  const tcpNode = async () => {
    await link.up();
    if (gone) throw new Error('Stopped');
    if (!tcp) {
      tcp = o.make(tcpUdx(d.udx, link));
      tcp.on?.('error', () => {});
    }
    await tcp.fullyBootstrapped();
    return tcp;
  };
  link.onup = () => tcp?.refresh?.();   // a new relay connection has new ports
  const connect = d.connect.bind(d), createServer = d.createServer.bind(d), destroy = d.destroy.bind(d), refresh = d.refresh?.bind(d);

  d.connect = (key: Uint8Array, opts: any = {}) => {
    const direct = connect(key, opts);
    if (!urls().length) return direct;
    const dial = () => {
      let s: any, cancelled = false;
      const socket = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => { s?.destroy(); reject(new Error('No answer over TCP')); }, 20_000);
        timer.unref?.();
        tcpNode().then(n => {
          if (cancelled) return;
          s = n.connect(key, { ...opts, keyPair: opts.keyPair ?? d.defaultKeyPair, localConnection: false });
          s.on('error', () => {});
          s.once('close', () => { clearTimeout(timer); reject(new Error('Not reached over TCP')); });
          s.once('open', () => { clearTimeout(timer); resolve(s); });
        }, reject);
      });
      return { socket, cancel: () => { cancelled = true; s?.destroy(); } };
    };
    const s = new HybridSocket(key, direct, blocked() ? 0 : 3000, () => [dial()], () => {});
    s.setTimeout(LINK_TIMEOUT_MS);
    return s;
  };

  const servers = new Set<() => void>();
  d.createServer = (opts: any, onconnection: (s: unknown) => void) => {
    const udp = createServer(opts, onconnection);
    let over: any, busy = false, closed = false, timer: ReturnType<typeof setInterval> | undefined, kp: KeyPair;
    const sync = async () => {
      if (closed || busy) return;
      busy = true;
      try {
        if (blocked() && urls().length && !over) {
          link.start();
          if (link.ready) {
            const s = (await tcpNode()).createServer(opts, onconnection);
            await s.listen(kp);
            if (closed) await s.close(); else over = s;
          }
        } else if (!blocked() && over) { const s = over; over = undefined; await s.close(); udp.refresh?.(); }   // closing withdraws the key: announce the direct one again
      } catch { /* tried again at the next check */ }
      busy = false;
    };
    const stop = () => { closed = true; clearInterval(timer); };
    servers.add(stop);
    return {
      async listen(keyPair: KeyPair) {
        kp = keyPair;
        timer = setInterval(sync, o.checkMs ?? 5000);
        timer.unref?.();
        await udp.listen(keyPair);
        void sync();
      },
      refresh() { udp.refresh?.(); over?.refresh?.(); },
      async close() { stop(); servers.delete(stop); await over?.close().catch(() => {}); await udp.close(); }
    };
  };

  d.refresh = () => { refresh?.(); tcp?.refresh?.(); };
  d.destroy = async (...a: unknown[]) => {
    gone = true;
    for (const stop of servers) stop();
    await tcp?.destroy({ force: true }).catch(() => {});
    link.close();
    return destroy(...a);
  };
  return node;
}
