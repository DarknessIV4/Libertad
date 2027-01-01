// A way to reach friends, calls and saved groups from a network that blocks UDP. HyperDHT is UDP only; a network that lets
// only web traffic through leaves it with nothing. A tunnel (scripts/tunnel.mjs, or the Cloudflare Worker next to it) is a
// WebSocket over TLS, so on port 443 it looks like any HTTPS site. Both people connect out to it and it passes bytes on.
//
// The two computers still prove who they are to each other with their HyperDHT keys and encrypt from end to end, so the
// tunnel cannot read, change or pose as anyone. It does see both IP addresses, both public keys and how much is sent.
//
// HyperDHT is always tried first; the tunnel takes over only when that does not connect (withTunnels, at the bottom).
import net from 'node:net';
import tls from 'node:tls';
import { Duplex } from 'node:stream';
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes, sign, verify
} from 'node:crypto';
import { LINK_TIMEOUT_MS, onTunnels, tunnelUrls } from '../src/core/dht-net.ts';

interface KeyPair { publicKey: Uint8Array; secretKey: Uint8Array }

// ─── WebSocket client ─────────────────────────────────────────────────────────
// Written out here because the Android backend's Node has none, and it is little code.

const MAX_MESSAGE = 1 << 20;
const PING_MS = 25_000, DEAD_MS = 60_000, OPEN_MS = 10_000;

export class Ws {
  onopen: () => void = () => {};
  onmessage: (data: Buffer, text: boolean) => void = () => {};
  onclose: () => void = () => {};
  private sock: net.Socket;
  private buf: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private partSize = 0;
  private partText = false;
  private upgraded = false;
  private closed = false;
  private heard = Date.now();
  private paused = false;
  private beat: ReturnType<typeof setInterval>;

  get queued(): number { return this.sock.writableLength; }

  constructor(url: string) {
    const u = new URL(url);
    const secure = u.protocol === 'wss:';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const port = Number(u.port) || (secure ? 443 : 80);
    const nonce = randomBytes(16).toString('base64');
    const hello = () => this.sock.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${nonce}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    // The certificate is checked as for any web site, except on a friend's own computer (path /direct), which has none that
    // anyone signed. That is safe because the two ends prove who they are with their own keys, inside this connection.
    this.sock = secure
      ? tls.connect({ host, port, rejectUnauthorized: u.pathname !== '/direct', ...(!net.isIP(host) && { servername: host }), ALPNProtocols: ['http/1.1'] }, hello)
      : net.connect({ host, port }, hello);
    this.sock.setNoDelay(true);
    this.sock.on('data', (d: Buffer) => this.feed(d));
    this.sock.on('error', () => {});
    this.sock.on('close', () => this.done());
    const accept = createHash('sha1').update(nonce + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    this.expected = accept;
    this.beat = setInterval(() => {
      const quiet = Date.now() - this.heard;
      if (!this.upgraded ? quiet > OPEN_MS : quiet > DEAD_MS && !this.paused) return this.close();
      if (this.upgraded && quiet > PING_MS - 5000) this.frame(9, Buffer.alloc(0));
    }, 5000);
    this.beat.unref?.();
  }
  private expected = '';

  private done(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.beat);
    this.sock.destroy();
    this.onclose();
  }

  private feed(data: Buffer): void {
    this.heard = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    if (!this.upgraded) {
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) { if (this.buf.length > 16384) this.close(); return; }
      const head = this.buf.subarray(0, end).toString('latin1');
      this.buf = this.buf.subarray(end + 4);
      if (!/^HTTP\/1\.1 101 /.test(head) || !head.includes(this.expected)) return this.close();
      this.upgraded = true;
      this.onopen();
    }
    while (!this.closed && this.buf.length >= 2) {
      const fin = !!(this.buf[0]! & 0x80), op = this.buf[0]! & 15;
      let len = this.buf[1]! & 127, at = 2;
      if (this.buf[1]! & 128) return this.close();   // a server never masks
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); at = 10; }
      if (len > MAX_MESSAGE) return this.close();
      if (this.buf.length < at + len) return;
      const body = this.buf.subarray(at, at + len);
      this.buf = this.buf.subarray(at + len);
      if (op === 8) return this.close();
      if (op === 9) { this.frame(10, body); continue; }
      if (op === 10) continue;
      if (op !== 0) { this.parts = []; this.partSize = 0; this.partText = op === 1; }
      this.parts.push(body);
      if ((this.partSize += body.length) > MAX_MESSAGE) return this.close();
      if (fin) {
        const whole = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts);
        this.parts = []; this.partSize = 0;
        this.onmessage(whole, this.partText);
      }
    }
  }

  private frame(op: number, body: Uint8Array, cb?: () => void): void {
    if (this.closed || !this.upgraded) { if (cb) process.nextTick(cb); return; }
    const n = body.length;
    const head = Buffer.alloc((n < 126 ? 2 : n < 65536 ? 4 : 10) + 4);
    head[0] = 0x80 | op;
    if (n < 126) head[1] = 0x80 | n;
    else if (n < 65536) { head[1] = 0xfe; head.writeUInt16BE(n, 2); }
    else { head[1] = 0xff; head.writeBigUInt64BE(BigInt(n), 2); }
    const mask = randomBytes(4);
    mask.copy(head, head.length - 4);
    const out = Buffer.from(body);
    for (let i = 0; i < out.length; i++) out[i]! ^= mask[i & 3]!;
    this.sock.write(Buffer.concat([head, out]), () => cb?.());
  }

  send(data: Uint8Array | string, cb?: () => void): void {
    typeof data === 'string' ? this.frame(1, Buffer.from(data), cb) : this.frame(2, data, cb);
  }
  get held(): boolean { return this.paused; }
  pause(): void { this.paused = true; this.sock.pause(); }
  resume(): void { if (this.paused) { this.paused = false; this.heard = Date.now(); this.sock.resume(); } }
  close(): void { this.done(); }
}

const parse = (d: Buffer): Record<string, unknown> => { try { return JSON.parse(d.toString()) ?? {}; } catch { return {}; } };

// ─── Keys ─────────────────────────────────────────────────────────────────────
// HyperDHT keys are Ed25519 as libsodium keeps them: the secret key starts with the 32 byte seed.

const der = (head: string, body: Uint8Array) => Buffer.concat([Buffer.from(head, 'hex'), body]);
const signKey = (kp: KeyPair) => createPrivateKey({ key: der('302e020100300506032b657004220420', kp.secretKey.subarray(0, 32)), format: 'der', type: 'pkcs8' });
export const signWith = (kp: KeyPair, msg: Uint8Array) => sign(null, msg, signKey(kp));
function signedBy(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  try { return verify(null, msg, createPublicKey({ key: der('302a300506032b6570032100', pub), format: 'der', type: 'spki' }), sig); }
  catch { return false; }
}
function ephemeral() {
  const k = generateKeyPairSync('x25519');
  const pub = k.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const shared = (theirs: Uint8Array) => diffieHellman({ privateKey: k.privateKey, publicKey: createPublicKey({ key: der('302a300506032b656e032100', theirs), format: 'der', type: 'spki' }) });
  return { pub, shared };
}
const transcript = (role: string, dialer: Uint8Array, listener: Uint8Array, ea: Uint8Array, eb: Uint8Array) =>
  Buffer.concat([Buffer.from(`libertad-tunnel/v1/${role}`), dialer, listener, ea, eb]);

// ─── The encrypted stream ─────────────────────────────────────────────────────

const CHUNK = 32 * 1024;
const DATA = 0, END = 1, PING = 2;
// A link with nothing to say still speaks this often, or the other side's idle timeout closes it (HyperDHT's own links do the same)
const LINK_PING_MS = 5000;

export class TunnelSocket extends Duplex {
  remotePublicKey: Buffer;
  private ws: Ws;
  private send_: Buffer;
  private recv: Buffer;
  private sent = 0n;
  private got = 0n;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private idleMs = 0;
  private ping: ReturnType<typeof setInterval> | undefined;

  constructor(ws: Ws, remote: Uint8Array, shared: Uint8Array, t: Uint8Array, dialer: boolean) {
    super({ allowHalfOpen: false });
    this.ws = ws;
    this.remotePublicKey = Buffer.from(remote);
    const keys = Buffer.from(hkdfSync('sha256', shared, createHash('sha256').update(t).digest(), 'libertad-tunnel/v1', 64));
    this.send_ = keys.subarray(dialer ? 0 : 32, dialer ? 32 : 64);
    this.recv = keys.subarray(dialer ? 32 : 0, dialer ? 64 : 32);
    ws.onmessage = d => this.record(d);
    ws.onclose = () => this.destroy();
    this.pingEvery(LINK_PING_MS);
  }

  private pingEvery(ms: number): void {
    clearInterval(this.ping);
    this.ping = setInterval(() => { if (!this.destroyed && !this.writableEnded) this.seal(PING, Buffer.alloc(0)); }, ms);
    this.ping.unref?.();
  }

  private nonce(n: bigint): Buffer { const b = Buffer.alloc(12); b.writeBigUInt64BE(n, 4); return b; }

  private seal(type: number, data: Uint8Array, cb?: () => void): void {
    const c = createCipheriv('aes-256-gcm', this.send_, this.nonce(this.sent++));
    this.ws.send(Buffer.concat([c.update(Buffer.from([type])), c.update(data), c.final(), c.getAuthTag()]), cb);
  }

  private record(d: Buffer): void {
    let plain: Buffer;
    try {
      const c = createDecipheriv('aes-256-gcm', this.recv, this.nonce(this.got++));
      c.setAuthTag(d.subarray(-16));
      plain = Buffer.concat([c.update(d.subarray(0, -16)), c.final()]);
    } catch { return void this.destroy(new Error('The tunnel link was tampered with')); }
    this.touch();
    if (plain[0] === PING) return;
    if (plain[0] === END) { this.push(null); return; }
    if (!this.push(plain.subarray(1))) this.ws.pause();
  }

  private touch(): void {
    clearTimeout(this.idle);
    if (!this.idleMs || this.destroyed) return;
    // While the reader here is behind, nothing is read from the link: that silence is this side's own, not a dead link
    this.idle = setTimeout(() => (this.ws.held ? this.touch() : this.destroy()), this.idleMs);
    this.idle.unref?.();
  }
  setTimeout(ms: number): void { this.idleMs = ms; this.touch(); this.pingEvery(ms ? Math.min(LINK_PING_MS, ms / 3) : LINK_PING_MS); }

  _read(): void { this.ws.resume(); }
  _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    let at = 0;
    for (; chunk.length - at > CHUNK; at += CHUNK) this.seal(DATA, chunk.subarray(at, at + CHUNK));
    this.seal(DATA, chunk.subarray(at), cb);
  }
  _final(cb: () => void): void { this.seal(END, Buffer.alloc(0), cb); }
  _destroy(err: Error | null, cb: (e: Error | null) => void): void {
    clearTimeout(this.idle);
    clearInterval(this.ping);
    this.ws.onclose = () => {};
    this.ws.close();
    cb(err);
  }
}

// ─── Dialing and listening ────────────────────────────────────────────────────

// A socket to `target` through one tunnel. cancel() gives up on it.
export function dialTunnel(url: string, target: Uint8Array, me: KeyPair): { socket: Promise<TunnelSocket>; cancel: () => void } {
  const ws = new Ws(url);
  let cancel = () => ws.close();
  const socket = new Promise<TunnelSocket>((resolve, reject) => {
    const fail = (why: string) => { clearTimeout(timer); ws.onclose = () => {}; ws.close(); reject(new Error(why)); };
    const timer = setTimeout(() => fail('The tunnel did not answer'), OPEN_MS);
    cancel = () => fail('Cancelled');
    const eph = ephemeral();
    let step = 0;
    ws.onclose = () => fail('The tunnel closed the connection');
    ws.onmessage = (data, text) => {
      if (step === 0) { step = 1; ws.send(JSON.stringify({ t: 'dial', key: Buffer.from(target).toString('hex') })); return; }
      if (step === 1) {
        if (!text || parse(data).t !== 'ok') return fail('They are not on this tunnel');
        step = 2; ws.send(Buffer.concat([eph.pub, me.publicKey])); return;
      }
      if (data.length !== 96) return fail('Bad answer');
      const eb = data.subarray(0, 32), sig = data.subarray(32);
      if (!signedBy(target, transcript('listener', me.publicKey, target, eph.pub, eb), sig)) return fail('They could not prove who they are');
      const t = transcript('dialer', me.publicKey, target, eph.pub, eb);
      let shared: Buffer;
      try { shared = eph.shared(eb); } catch { return fail('Bad answer'); }
      clearTimeout(timer);
      ws.send(signWith(me, t));
      resolve(new TunnelSocket(ws, target, shared, t, true));
    };
  });
  return { socket, cancel: () => cancel() };
}

// The other side of dialTunnel, after the tunnel paired the two connections
function answer(ws: Ws, me: KeyPair, refused: (pk: Buffer) => boolean, onconnection: (s: TunnelSocket) => void): void {
  const eph = ephemeral();
  const timer = setTimeout(() => ws.close(), OPEN_MS);
  timer.unref?.();
  let peer: Buffer | undefined, ea: Buffer | undefined, t: Buffer | undefined, shared: Buffer | undefined;
  ws.onmessage = data => {
    if (!peer) {
      if (data.length !== 64) return ws.close();
      ea = Buffer.from(data.subarray(0, 32)); peer = Buffer.from(data.subarray(32));
      try { shared = eph.shared(ea); } catch { return ws.close(); }
      t = transcript('dialer', peer, me.publicKey, ea, eph.pub);
      ws.send(Buffer.concat([eph.pub, signWith(me, transcript('listener', peer, me.publicKey, ea, eph.pub))]));
      return;
    }
    clearTimeout(timer);
    if (!signedBy(peer, t!, data) || refused(peer)) return ws.close();
    onconnection(new TunnelSocket(ws, peer, shared!, t!, false));
  };
}

const BACKOFF = [2000, 5000, 15000, 30000, 60000];

// Stays registered on one tunnel under my public key, so that others can dial me there
function listenTunnel(url: string, me: KeyPair, refused: (pk: Buffer) => boolean, onconnection: (s: TunnelSocket) => void) {
  let ws: Ws | undefined, retry: ReturnType<typeof setTimeout> | undefined, step = 0, stopped = false;
  let ready!: () => void, failed!: (e: Error) => void;
  const up = new Promise<void>((res, rej) => { ready = res; failed = rej; });
  up.catch(() => {});
  const run = () => {
    const mine = (ws = new Ws(url));
    mine.onmessage = (data, text) => {
      const m = text ? parse(data) : {};
      if (m.t === 'hello' && typeof m.nonce === 'string') {
        const sig = signWith(me, Buffer.from('libertad-tunnel/listen' + m.nonce));
        mine.send(JSON.stringify({ t: 'listen', key: Buffer.from(me.publicKey).toString('hex'), sig: sig.toString('hex') }));
      } else if (m.t === 'ok') { step = 0; ready(); }
      else if (m.t === 'incoming' && typeof m.id === 'string') {
        const side = new Ws(url);
        const id = m.id;
        side.onmessage = (d, isText) => {
          const r = isText ? parse(d) : {};
          if (r.t === 'hello') side.send(JSON.stringify({ t: 'accept', id }));
          else if (r.t === 'ok') answer(side, me, refused, onconnection);
          else side.close();
        };
      }
    };
    mine.onclose = () => {
      failed(new Error('Could not reach the tunnel'));
      if (stopped) return;
      retry = setTimeout(run, BACKOFF[Math.min(step++, BACKOFF.length - 1)]);
      retry.unref?.();
    };
  };
  run();
  return {
    ready: up,
    refresh() { if (!stopped) { clearTimeout(retry); if (ws) { ws.onclose = () => {}; ws.close(); } step = 0; run(); } },
    close() { stopped = true; clearTimeout(retry); ws?.close(); }
  };
}

// ─── HyperDHT first, the tunnel behind it ─────────────────────────────────────

// How long a direct try has the field to itself. Shorter when the node never reached the DHT (UDP is blocked here) or this
// peer was last reached through the tunnel.
const HEDGE_MS = 4000, HEDGE_BLOCKED_MS = 500, HEDGE_KNOWN_MS = 1500;

export class HybridSocket extends Duplex {
  remotePublicKey: Buffer;
  private inner: any;
  private waiting: (() => void)[] = [];
  private idleMs = LINK_TIMEOUT_MS;
  private cancels: (() => void)[] = [];

  constructor(remote: Uint8Array, direct: any, hedgeMs: number, dials: () => ReturnType<typeof dialTunnel>[], onTunnel: (yes: boolean) => void) {
    super({ allowHalfOpen: false });
    this.remotePublicKey = Buffer.from(remote);
    let tunnelsLeft = -1, directError: Error | undefined, directDead = false;
    const lost = () => { if (!this.inner && directDead && tunnelsLeft === 0) this.destroy(directError); };
    const tunnel = () => {
      clearTimeout(timer);
      if (tunnelsLeft >= 0 || this.inner || this.destroyed) return;
      const all = dials();
      tunnelsLeft = all.length;
      for (const d of all) {
        this.cancels.push(d.cancel);
        d.socket.then(s => {
          if (this.inner || this.destroyed) return void s.destroy();
          for (const other of all) if (other !== d) other.cancel();
          direct.destroy();
          onTunnel(true);
          this.adopt(s);
        }, () => { tunnelsLeft--; lost(); });
      }
      lost();
    };
    const timer = setTimeout(tunnel, hedgeMs);
    timer.unref?.();
    this.cancels.push(() => clearTimeout(timer), () => direct.destroy());
    direct.on('error', (e: Error) => { directError = e; });
    direct.once('open', () => {
      if (this.inner || this.destroyed) return void direct.destroy();
      clearTimeout(timer);
      for (const c of this.cancels.slice(2)) c();
      onTunnel(false);
      this.adopt(direct);
    });
    direct.once('close', () => { if (this.inner === direct || this.inner) return; directDead = true; tunnel(); lost(); });
  }

  private adopt(s: any): void {
    this.inner = s;
    s.setTimeout?.(this.idleMs);
    s.on('error', (e: Error) => this.destroy(e));
    s.on('data', (c: Buffer) => { if (!this.push(c)) s.pause(); });
    s.on('end', () => this.push(null));
    s.on('close', () => this.destroy());
    this.emit('open');
    for (const f of this.waiting.splice(0)) f();
  }

  get rawStream() { return this.inner?.rawStream; }
  setTimeout(ms: number): void { this.idleMs = ms; this.inner?.setTimeout?.(ms); }
  private when(f: () => void): void { if (this.inner) f(); else this.waiting.push(f); }
  _read(): void { this.inner?.resume(); }
  _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void { this.when(() => { this.inner.write(chunk, cb); }); }
  _final(cb: () => void): void { this.when(() => { this.inner.end(); cb(); }); }
  _destroy(err: Error | null, cb: (e: Error | null) => void): void {
    this.waiting = [];
    if (this.inner) this.inner.destroy(); else for (const c of this.cancels) c();
    cb(err);
  }
}

// Wraps a HyperDHT node. With no tunnel set, every call goes to the node as it is.
export function withTunnels<T>(node: T, urls: () => string[] = tunnelUrls): T {
  const d = node as any;
  const connect = d.connect.bind(d), createServer = d.createServer.bind(d), destroy = d.destroy?.bind(d);
  const viaTunnel = new Set<string>();
  const open = new Set<{ close(): void }>();

  d.connect = (key: Uint8Array, opts: any = {}) => {
    const list = urls(), me: KeyPair | undefined = opts.keyPair ?? d.defaultKeyPair;
    const direct = connect(key, opts);
    if (!list.length || !me) return direct;
    const id = Buffer.from(key).toString('hex');
    const wait = d.bootstrapped === false ? HEDGE_BLOCKED_MS : viaTunnel.has(id) ? HEDGE_KNOWN_MS : HEDGE_MS;
    return new HybridSocket(key, direct, wait, () => list.map(u => dialTunnel(u, key, me)),
      yes => { if (yes) viaTunnel.add(id); else viaTunnel.delete(id); });
  };

  d.createServer = (opts: any = {}, onconnection: (s: any) => void) => {
    let direct = createServer(opts, onconnection), retry: ReturnType<typeof setTimeout> | undefined, closed = false;
    const tunnels = new Map<string, ReturnType<typeof listenTunnel>>();
    let unwatch: (() => void) | undefined;
    const incoming = (s: TunnelSocket) => {
      if (closed) return void s.destroy();
      s.setTimeout(LINK_TIMEOUT_MS);
      onconnection(s);
    };
    // The direct server is tried again by itself: while the tunnel is up, nothing else would notice that it failed
    const again = (kp: KeyPair, wait: number) => {
      retry = setTimeout(() => {
        if (closed) return;
        void direct.close().catch(() => {});
        direct = createServer(opts, onconnection);
        direct.listen(kp).catch(() => again(kp, Math.min(wait * 2, 120_000)));
      }, wait);
      retry.unref?.();
    };
    const server = {
      async listen(kp: KeyPair) {
        // Meeting points come and go while the server is up
        const sync = () => {
          const want = urls();
          for (const [u, t] of tunnels) if (!want.includes(u)) { t.close(); tunnels.delete(u); }
          for (const u of want) if (!tunnels.has(u)) {
            const t = listenTunnel(u, kp, pk => !!opts.firewall?.(pk), incoming);
            tunnels.set(u, t);
            t.ready.then(up, () => {});
          }
        };
        // Up as soon as any meeting point has me, also one that was found after this started
        let up!: () => void;
        const anyTunnel = new Promise<void>(r => { up = r; });
        unwatch?.();
        unwatch = onTunnels(sync);
        sync();
        const first = direct.listen(kp) as Promise<void>;
        first.catch(() => { if (!closed) again(kp, 5000); });
        if (!tunnels.size) return first;
        await Promise.race([first.catch(() => anyTunnel), anyTunnel]);
      },
      refresh() { direct.refresh?.(); for (const t of tunnels.values()) t.refresh(); },
      async close() {
        closed = true;
        open.delete(entry);
        stop();
        await direct.close();
      }
    };
    const stop = () => { closed = true; unwatch?.(); clearTimeout(retry); for (const t of tunnels.values()) t.close(); tunnels.clear(); };
    const entry = { close: stop };
    open.add(entry);
    return server;
  };

  if (destroy) d.destroy = (...a: unknown[]) => { for (const s of open) s.close(); open.clear(); return destroy(...a); };
  return node;
}
