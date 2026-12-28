// Connecting without a server of anyone's (on with "direct:on"). The computer that can be reached does the tunnel's job
// itself (scripts/tunnel-server.mjs): it listens for TLS connections and asks the router to forward a port (UPnP). Whoever
// is on a network that blocks UDP only has to connect out. A friend of both can stand in the middle the same way.
//
// Finding the address cannot use HyperDHT (UDP), so public BitTorrent trackers over HTTPS serve as an address book: each
// reachable person announces under a hash of their friend key, and friends ask for that hash. Trackers never carry calls.
// A wrong or planted address does no harm, since a link only comes up after the friend proves their key.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dgram from 'node:dgram';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import forge from 'node-forge';
import { startTunnel } from '../scripts/tunnel-server.mjs';
import { directConfig, setFoundHubs } from '../src/core/dht-net.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const EVERY_MS = 3 * 60_000, FIRST_MS = 500, MAX_HUBS = 8;

// A certificate nobody signed: it only keeps the connection looking and behaving like HTTPS
function certificate(): { cert: string; key: string } {
  const k = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const c = forge.pki.createCertificate();
  c.publicKey = forge.pki.publicKeyFromPem(k.publicKey);
  c.serialNumber = '01' + randomBytes(8).toString('hex');
  c.validity.notBefore = new Date(Date.now() - 86_400_000);
  c.validity.notAfter = new Date(Date.now() + 3650 * 86_400_000);
  const name = [{ name: 'commonName', value: randomBytes(6).toString('hex') }];
  c.setSubject(name); c.setIssuer(name);
  c.sign(forge.pki.privateKeyFromPem(k.privateKey), forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(c), key: k.privateKey };
}

// ─── The address book ─────────────────────────────────────────────────────────

const bin = (b: Uint8Array) => Array.from(b, x => '%' + x.toString(16).padStart(2, '0')).join('');

// The addresses in a tracker's answer. It is bencoded; only the two compact lists are read (6 bytes per IPv4, 18 per IPv6).
export function trackerPeers(body: Buffer): string[] {
  const out: string[] = [];
  for (const [field, size] of [['5:peers', 6], ['6:peers6', 18]] as const) {
    const at = body.indexOf(field);
    if (at < 0) continue;
    const m = /^(\d+):/.exec(body.subarray(at + field.length, at + field.length + 12).toString('latin1'));
    if (!m) continue;
    const start = at + field.length + m[0].length, list = body.subarray(start, start + Number(m[1]));
    for (let i = 0; i + size <= list.length; i += size) {
      const port = list.readUInt16BE(i + size - 2);
      if (port <= 1) continue;   // someone only looking
      const ip = size === 6 ? list.subarray(i, i + 4).join('.')
        : `[${Array.from({ length: 8 }, (_, n) => list.readUInt16BE(i + n * 2).toString(16)).join(':')}]`;
      out.push(`${ip}:${port}`);
    }
  }
  return out;
}

function announce(tracker: string, key: Uint8Array, peerId: Buffer, port: number, family: 4 | 6): Promise<string[]> {
  const hash = createHash('sha1').update('libertad-direct/v1').update(key).digest();
  const url = `${tracker}?info_hash=${bin(hash)}&peer_id=${bin(peerId)}&port=${port}&uploaded=0&downloaded=0&left=1&compact=1&numwant=30`;
  return new Promise(resolve => {
    try {
      const req = (url.startsWith('https:') ? https : http).get(url, { family, timeout: 8000 }, res => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on('data', (d: Buffer) => { if ((size += d.length) > 65536) req.destroy(); else parts.push(d); });
        res.on('end', () => resolve(trackerPeers(Buffer.concat(parts))));
        res.on('error', () => resolve([]));
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve([]));
    } catch { resolve([]); }
  });
}

// ─── Opening the router's port (UPnP) ─────────────────────────────────────────

const get = (url: string, opts: http.RequestOptions = {}, body = ''): Promise<{ status: number; text: string; local: string }> => new Promise((resolve, reject) => {
  const req = http.request(url, { timeout: 4000, ...opts }, res => {
    const local = res.socket.localAddress ?? '';
    let text = '';
    res.on('data', d => { if (text.length < 200_000) text += d; });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, text, local }));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', reject);
  req.end(body);
});

// Asks the local network for its router; answers the addresses of the routers' descriptions
function findRouters(): Promise<string[]> {
  return new Promise(resolve => {
    const found = new Set<string>();
    const sock = dgram.createSocket('udp4');
    const done = () => { try { sock.close(); } catch { /* closed */ } resolve([...found]); };
    sock.on('error', done);
    sock.on('message', m => { const l = /^location:\s*(http:\S+)/im.exec(m.toString()); if (l) found.add(l[1]!); });
    for (const st of ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2'])
      sock.send(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`, 1900, '239.255.255.250', () => {});
    setTimeout(done, 2500);
  });
}

// Forwards an outside port to `inside` here. 443 is asked for first, since strict networks let little else out. Answers the
// outside port, or 0 when no router agreed.
export async function mapPort(inside: number, routers?: string[]): Promise<{ port: number; close: () => Promise<void> }> {
  const none = { port: 0, close: async () => {} };
  for (const location of routers ?? await findRouters()) {
    try {
      const d = await get(location);
      const service = /<serviceType>(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d)<\/serviceType>[\s\S]*?<controlURL>([^<]+)<\/controlURL>/.exec(d.text);
      if (!service) continue;
      const [, type, path] = service, control = new URL(path!, location).href;
      const call = (action: string, args: string) => {
        const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${type}">${args}</u:${action}></s:Body></s:Envelope>`;
        return get(control, { method: 'POST', headers: { 'content-type': 'text/xml; charset="utf-8"', 'content-length': Buffer.byteLength(body), soapaction: `"${type}#${action}"` } }, body);
      };
      for (const outside of [443, inside]) {
        const which = `<NewRemoteHost></NewRemoteHost><NewExternalPort>${outside}</NewExternalPort><NewProtocol>TCP</NewProtocol>`;
        // A port another program or computer already has is left alone
        const taken = await call('GetSpecificPortMappingEntry', which);
        if (taken.status === 200 && !taken.text.includes(`<NewInternalClient>${d.local}<`)) continue;
        const r = await call('AddPortMapping', `${which}<NewInternalPort>${inside}</NewInternalPort><NewInternalClient>${d.local}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>Libertad</NewPortMappingDescription><NewLeaseDuration>0</NewLeaseDuration>`);
        if (r.status === 200) return { port: outside, close: async () => { await call('DeletePortMapping', which).catch(() => {}); } };
      }
    } catch { /* this router does not answer: the next */ }
  }
  return none;
}

// ─── Running it ───────────────────────────────────────────────────────────────

export interface DirectOptions {
  self: Uint8Array[];                                        // my friend key and call key
  friends: () => { key: string; callKey?: string; status: string }[];
  found: () => void;                                         // a new meeting point: try the friends again
  log?: (line: string) => void;
  // For tests
  routers?: string[];
  everyMs?: number;
  listen?: boolean;
  port?: () => Promise<number>;                              // the port of Settings > Developer
  listening?: (port: number) => void;                        // 0 = closed
}

// Answers what stops it. Does nothing unless "direct:" is set.
export function startDirect(o: DirectOptions): () => Promise<void> {
  const config = directConfig();
  if (!config) return async () => {};
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
  let server: { port: number; close: () => Promise<void> } | undefined;
  let mapped = { port: 0, close: async () => {} };
  const peerId = Buffer.concat([Buffer.from('-LB0001-'), randomBytes(12)]);
  const hubs = new Map<string, number>();                    // address -> when a tracker last named it
  const trusted = new Set<string>();                         // addresses that showed a friend's key
  const mine = new Set(o.self.map(hex));
  // Also those I added who have not accepted yet, so that the request can reach them
  const friendKeys = () => o.friends().filter(f => f.status === 'friend' || f.status === 'pending');

  // Only friends may wait here to be called: this computer is not a relay for strangers. A friend's group doors have keys I
  // cannot know, so they are let in from an address that already showed a friend's key.
  const allow = (key: string, from = '') => {
    if (mine.has(key) || from === '127.0.0.1' || from === '::ffff:127.0.0.1' || from === '::1') return true;
    if (friendKeys().some(f => f.key === key || f.callKey === key)) { trusted.add(from); return true; }
    return trusted.has(from);
  };

  const publish = (own: string) => setFoundHubs([own, ...[...hubs.keys()].map(a => `wss://${a}/direct`)].filter(Boolean));

  async function round(own: string): Promise<void> {
    const cutoff = Date.now() - 4 * EVERY_MS;
    for (const [a, at] of hubs) if (at < cutoff) hubs.delete(a);
    const before = hubs.size;
    const jobs: Promise<void>[] = [];
    for (const tracker of config!.trackers) for (const family of [4, 6] as const) {
      // Where I can be reached, under my friend key
      if (server) jobs.push(announce(tracker, o.self[0]!, peerId, mapped.port || server.port, family).then(() => {}));
      // Where my friends can be reached. Port 1 marks a lookup, so it is not mistaken for an address.
      for (const f of friendKeys()) jobs.push(announce(tracker, Buffer.from(f.key, 'hex'), peerId, 1, family).then(list => {
        for (const a of list) if (hubs.has(a) || hubs.size < MAX_HUBS) hubs.set(a, Date.now());
      }));
    }
    await Promise.all(jobs);
    if (stopped) return;
    publish(own);
    if (hubs.size > before) { o.log?.(`direct: ${hubs.size} friend address(es) found`); o.found(); }
  }

  const started = (async () => {
    let own = '';
    if (o.listen !== false) try {
      const tlsKeys = certificate();
      // The next port when the first is taken
      const first = (await o.port?.()) || config.port;
      for (let port = first, tries = 0; !server && tries < 3; port++, tries++) server = await startTunnel({ port, ...tlsKeys, allow, udp: true }).catch(() => undefined);
      if (server) {
        o.listening?.(server.port);
        own = `wss://127.0.0.1:${server.port}/direct`;
        publish(own);
        mapped = await mapPort(server.port, o.routers);
        o.log?.(`direct: listening on TCP ${server.port}; ${mapped.port ? `router forwards ${mapped.port}` : 'the router did not open a port (UPnP)'}`);
      }
    } catch (e) { o.log?.(`direct: cannot take connections (${(e as Error).message}); only looking for friends`); }
    const loop = async () => {
      if (stopped) return;
      await round(own).catch(() => {});
      if (stopped) return;
      // Quicker until somebody is found
      timer = setTimeout(loop, o.everyMs ?? (hubs.size ? EVERY_MS : 30_000));
      timer.unref?.();
    };
    timer = setTimeout(loop, FIRST_MS);
  })();

  return async () => {
    stopped = true;
    await started.catch(() => {});
    clearTimeout(timer);
    setFoundHubs([]);
    await mapped.close();
    await server?.close();
    o.listening?.(0);
  };
}
