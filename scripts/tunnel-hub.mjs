// What a tunnel does, shared by scripts/tunnel.mjs (your own server) and scripts/tunnel-worker (Cloudflare).
// It pairs a connection that dials a public key with one opened by the owner of that key, then passes messages on.
// The content is encrypted between the two computers (electron/dht-tunnel.ts); the tunnel cannot read it.
const HEX32 = /^[0-9a-f]{64}$/;
const bytes = h => Uint8Array.from(h.match(/../g), b => parseInt(b, 16));
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('');

export function createHub(verify, { pairMs = 10_000, maxPending = 500, allow = () => true, udp } = {} = {}) {
  const listeners = new Map();   // public key -> its connections, newest last
  const pending = new Map();     // id -> the dialer waiting for the other side
  // conn: { send(data), close() }. Returns what to call for each message and at the end.
  return function join(conn) {
    const nonce = random();
    let peer = null, key = null, id = null, timer = setTimeout(() => conn.close(), pairMs), over = false, relay = null;
    const say = m => conn.send(JSON.stringify(m));
    const settle = () => { clearTimeout(timer); timer = null; };
    const self = { say, conn, pair: other => { peer = other; settle(); } };
    say({ t: 'hello', nonce });
    return {
      async message(data, isText) {
        if (peer) return peer.conn.send(data);
        if (relay) return isText ? conn.close() : relay.send(data);
        if (!isText || key || id) return conn.close();
        let m;
        try { m = JSON.parse(data); } catch { return conn.close(); }
        if (m?.t === 'listen' && HEX32.test(m.key) && /^[0-9a-f]{128}$/.test(m.sig)) {
          // Only the holder of the secret key can register it
          if (!await verify(bytes(m.key), bytes(m.sig), new TextEncoder().encode('libertad-tunnel/listen' + nonce)) || over || !allow(m.key, conn.from)) return conn.close();
          key = m.key;
          settle();
          if (!listeners.has(key)) listeners.set(key, []);
          listeners.get(key).push(self);
          say({ t: 'ok' });
        } else if (m?.t === 'udp' && udp && HEX32.test(m.key) && /^[0-9a-f]{128}$/.test(m.sig)) {
          // HyperDHT over TCP (electron/dht-tcp.ts): this connection's datagrams are sent on as UDP
          key = '';
          if (!await verify(bytes(m.key), bytes(m.sig), new TextEncoder().encode('libertad-tunnel/udp' + nonce)) || over || !allow(m.key, conn.from)) return conn.close();
          if (!(relay = udp(conn))) return conn.close();
          settle();
          say({ t: 'ok' });
        } else if (m?.t === 'dial' && HEX32.test(m.key)) {
          const to = listeners.get(m.key)?.at(-1);
          if (!to || pending.size >= maxPending) return say({ t: 'no' });
          id = random();
          pending.set(id, self);
          to.say({ t: 'incoming', id });
        } else if (m?.t === 'accept' && pending.has(m.id)) {
          const other = pending.get(m.id);
          pending.delete(m.id);
          self.pair(other);
          other.pair(self);
          other.say({ t: 'ok' });
          say({ t: 'ok' });
        } else conn.close();
      },
      peer: () => peer?.conn,
      end() {
        over = true;
        settle();
        if (id) pending.delete(id);
        if (key) {
          const left = (listeners.get(key) ?? []).filter(l => l !== self);
          if (left.length) listeners.set(key, left); else listeners.delete(key);
        }
        peer?.conn.close();
        relay?.close();
      }
    };
  };
}
