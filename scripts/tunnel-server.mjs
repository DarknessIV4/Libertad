// The tunnel's server, used by scripts/tunnel.mjs and by the app itself when a friend's computer is the meeting
// point (electron/dht-direct.ts). No packages are needed.
import http from 'node:http';
import https from 'node:https';
import dgram from 'node:dgram';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createHub } from './tunnel-hub.mjs';

const MAX = 128 * 1024, MAX_CONNECTIONS = 4000, PER_ADDRESS = 200;

const MAX_RELAYS = 16, MAX_UDP = 64;
// Never into this computer or its own network
const local = ([a, b]) => a === 0 || a === 10 || a === 127 || a >= 224 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32) || (a === 169 && b === 254);

// The UDP side of one {t:'udp'} connection. A frame is: socket id (2), IPv4 (4), port (2), datagram. Port 0 closes the socket.
function udpRelay(conn, anywhere, done) {
  const open = new Map();
  return {
    send(data) {
      if (data.length < 8) return;
      const id = data.readUInt16BE(0), ip = data.subarray(2, 6), port = data.readUInt16BE(6);
      let sock = open.get(id);
      if (!port) { sock?.close(); open.delete(id); return; }
      if (!anywhere && local(ip)) return;
      if (!sock) {
        if (open.size >= MAX_UDP) return;
        sock = dgram.createSocket('udp4');
        sock.on('error', () => {});
        sock.on('message', (msg, from) => {
          if (conn.socket.writableLength > 4 << 20) return;
          const head = Buffer.alloc(8);
          head.writeUInt16BE(id, 0);
          from.address.split('.').forEach((n, i) => { head[2 + i] = Number(n); });
          head.writeUInt16BE(from.port, 6);
          conn.send(Buffer.concat([head, msg]));
        });
        open.set(id, sock);
      }
      sock.send(data.subarray(8), port, ip.join('.'), () => {});
    },
    close() { for (const s of open.values()) s.close(); open.clear(); done(); }
  };
}

const check = (pub, sig, msg) => {
  try { return verify(null, msg, createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]), format: 'der', type: 'spki' }), sig); }
  catch { return false; }
};

export function startTunnel({ port = 0, cert, key, udp = false, udpAnywhere = false, ...hub } = {}) {
  let relays = 0;
  const join = createHub(check, {
    ...hub,
    ...(udp && { udp: conn => relays >= MAX_RELAYS ? null : (relays++, udpRelay(conn, udpAnywhere, () => { relays--; })) })
  });
  const handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok\n'); };
  const server = cert ? https.createServer({ cert, key }, handler) : http.createServer(handler);
  const sockets = new Set(), perAddress = new Map();

  server.on('upgrade', (req, socket, head) => {
    const nonce = req.headers['sec-websocket-key'];
    const from = socket.remoteAddress ?? '';
    // Behind a proxy every connection comes from the proxy, so the per address limit is for direct use only
    const many = !from.endsWith('127.0.0.1') && from !== '::1' && (perAddress.get(from) ?? 0) >= PER_ADDRESS;
    socket.on('error', () => {});
    if (!nonce || many || sockets.size >= MAX_CONNECTIONS) return socket.destroy();
    sockets.add(socket);
    perAddress.set(from, (perAddress.get(from) ?? 0) + 1);
    socket.setNoDelay(true);
    socket.setTimeout(90_000, () => socket.destroy());
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(nonce + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')}\r\n\r\n`);

    const frame = (op, body) => {
      if (socket.destroyed) return;
      const n = body.length;
      const h = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
      h[0] = 0x80 | op;
      if (n < 126) h[1] = n;
      else if (n < 65536) { h[1] = 126; h.writeUInt16BE(n, 2); }
      else { h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
      return socket.write(Buffer.concat([h, body]));
    };
    const conn = {
      socket,
      from,
      send(data) { return typeof data === 'string' ? frame(1, Buffer.from(data)) : frame(2, data); },
      close() { socket.destroy(); }
    };
    const link = join(conn);
    let buf = head, parts = [], size = 0, text = false;
    const feed = () => {
      while (!socket.destroyed && buf.length >= 2) {
        const fin = buf[0] & 0x80, op = buf[0] & 15;
        let len = buf[1] & 127, at = 2;
        if (!(buf[1] & 128)) return socket.destroy();
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
        if (len > MAX) return socket.destroy();
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4), body = Buffer.from(buf.subarray(at + 4, at + 4 + len));
        for (let i = 0; i < len; i++) body[i] ^= mask[i & 3];
        buf = buf.subarray(at + 4 + len);
        if (op === 8) return socket.destroy();
        if (op === 9) { frame(10, body); continue; }
        if (op === 10) continue;
        if (op !== 0) { parts = []; size = 0; text = op === 1; }
        parts.push(body);
        if ((size += len) > MAX) return socket.destroy();
        if (!fin) continue;
        const whole = Buffer.concat(parts);
        parts = []; size = 0;
        void link.message(text ? whole.toString() : whole, text);
        // A slow receiver slows its sender down instead of filling this computer's memory
        const to = link.peer()?.socket;
        if (to?.writableNeedDrain && !socket.isPaused()) {
          socket.pause();
          const go = () => { to.off('drain', go); to.off('close', go); socket.resume(); };
          to.on('drain', go); to.on('close', go);
        }
      }
    };
    socket.on('data', d => { buf = buf.length ? Buffer.concat([buf, d]) : d; feed(); });
    // An upgraded socket stays half open after the other side hangs up unless it is closed here
    socket.on('end', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      const left = perAddress.get(from) - 1;
      if (left) perAddress.set(from, left); else perAddress.delete(from);
      link.end();
    });
    feed();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve({
      port: server.address().port,
      close: () => new Promise(done => { for (const s of sockets) s.destroy(); server.closeAllConnections(); server.close(() => done()); })
    }));
  });
}

