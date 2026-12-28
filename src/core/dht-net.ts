// How every HyperDHT node in the app is started and kept healthy: friends, linked devices, pairing (and group calls, which ride the
// friend node). One place, so a fix reaches all of them. Pure, so Node tests can use it.
//
// About TCP: HyperDHT is a UDP-only network. Its lookups, its hole punching and the encrypted streams it opens (UDX) all run over UDP,
// and the library has no TCP transport to switch on. This file makes UDP work as well as it can; for networks that block it,
// electron/dht-tunnel.ts carries the same links over TLS through a tunnel server.

// The DHT bootstrap nodes named in Settings, Advanced. One list for the whole app: a node made for friends, for a linked device or for a
// pairing starts from the same nodes. Empty means HyperDHT's public ones. A node keeps the list it started with.
let named: string[] = [];
let tunnels: string[] = [];
// Tunnels every copy of the app uses without anything being typed in Settings (electron/dht-tunnel.ts). Put yours here before
// building, for example 'wss://libertad-tunnel.example.workers.dev'. Both people need the same one.
export const DEFAULT_TUNNELS: string[] = [];
export const tunnelUrls = (): string[] => [...new Set([...tunnels, ...DEFAULT_TUNNELS, ...found])];
// Friends' computers found to take connections (electron/dht-direct.ts)
let found: string[] = [];
const watchers = new Set<() => void>();
export function onTunnels(fn: () => void): () => void { watchers.add(fn); return () => { watchers.delete(fn); }; }
export function setFoundHubs(list: string[]): void {
  if (list.join(' ') === found.join(' ')) return;
  found = [...list];
  for (const fn of watchers) fn();
}

// Public BitTorrent trackers reached over HTTPS, used only as an address book, and only when "direct:" is set
export const PUBLIC_TRACKERS = ['https://tracker.pmman.tech:443/announce', 'https://tracker.zhuqiy.com:443/announce',
  'https://open.ftorrent.com:443/announce', 'https://tr.nyacat.pw:443/announce', 'https://t.213891.xyz:443/announce'];
let direct: { port: number; trackers: string[] } | null = null;
export const directConfig = () => direct;
let relays: Uint8Array[] = [];
const unhex = (h: string) => Uint8Array.from(h.match(/../g)!, b => parseInt(b, 16));

// The list from Settings: host:port entries are bootstrap nodes, relay:<key> entries are blind relays, wss:// entries tunnels
export function setNamedBootstrap(list: string[]): void {
  named = list.filter(e => !/^(relay|direct|tracker|wss?):/.test(e));
  const on = list.find(e => e.startsWith('direct:')), own = list.filter(e => e.startsWith('tracker:')).map(e => e.slice(8));
  direct = on ? { port: Number(on.slice(7)) || 8443, trackers: own.length ? own : PUBLIC_TRACKERS } : null;
  tunnels = list.filter(e => /^wss?:/.test(e));
  relays = list.filter(e => e.startsWith('relay:')).map(e => unhex(e.slice(6)));
}

// HyperDHT cannot punch between two routers that both pick random ports (usual on mobile data) and never relays by
// itself. With a relay named, it is used when this node's router is like that, or after a direct try to that peer failed.
// Without one, nothing changes.
const PUNCH_FAILED = /HOLEPUNCH|CONNECTION_FAILED|REMOTE_ABORTED/;
// Every link to a friend, a group call, a saved group or a linked device gives up when nothing at all arrives on it for this long. The
// links keep each other alive with a message every 5 s, so a link that works never reaches it; one that died without a close (the
// network changed, a VPN, a Wi-Fi that dropped) would otherwise stay "connected" for good, and nothing would dial again. Closing it
// is what starts the redial of each part.
export const LINK_TIMEOUT_MS = 15_000;
// After a network change a link is held to a shorter limit for a moment, so that a dead one is found in seconds
export const PROBE_TIMEOUT_MS = 8_000;
interface Timed { destroyed?: boolean; setTimeout?(ms: number): void }
export function probeLink(socket: Timed | undefined | null): void {
  if (!socket || socket.destroyed || !socket.setTimeout) return;
  socket.setTimeout(PROBE_TIMEOUT_MS);
  const t = setTimeout(() => { if (!socket.destroyed) socket.setTimeout?.(LINK_TIMEOUT_MS); }, PROBE_TIMEOUT_MS + 4000);
  t.unref?.();
}

export function withRelay<T>(node: T): T {
  const d = node as any;
  const connect = d.connect.bind(d), createServer = d.createServer.bind(d);
  const failed = new Set<string>();
  const pick = () => relays.length ? relays[Math.floor(Math.random() * relays.length)]! : null;
  d.connect = (key: Uint8Array, opts: object = {}) => {
    // HyperDHT reaches the relay itself through this same function: that connection is made as it is, never through a relay
    if (relays.some(r => r.join(',') === key.join(','))) return connect(key, opts);
    const id = key.join(',');
    const socket = connect(key, { relayThrough: () => d.randomized || failed.has(id) ? pick() : null, ...opts });
    socket.setTimeout?.(LINK_TIMEOUT_MS);   // starts when the link opens
    socket.on?.('error', (e: { code?: string }) => { if (PUNCH_FAILED.test(e?.code ?? '')) failed.add(id); });
    socket.once?.('open', () => failed.delete(id));
    return socket;
  };
  d.createServer = (opts: object, onconnection: (s: Timed) => void) =>
    createServer({ relayThrough: () => d.randomized ? pick() : null, ...opts }, (socket: Timed) => { socket.setTimeout?.(LINK_TIMEOUT_MS); onconnection(socket); });
  return node;
}
export function namedBootstrap(): string[] { return [...named]; }

// The options of a new node: the named bootstrap nodes (when there are any) over what the caller (tests: a local test network) gives
export function dhtOptions(base?: object): object | undefined {
  if (!named.length) return base;
  return { ...base, bootstrap: [...named] };
}

// The options of a node that stays up (friends, calls, linked devices): the above, and a shorter wait between the "random" punches.
//
// A phone on mobile data, or behind a carrier or a strict router, has a "randomized" NAT: it gives each destination a different port, and a
// friend can only get through by trying many ports at once (a random punch). HyperDHT allows one of these at a time and, by default, not
// more than one in 20 seconds. The retries of a friend that is away come after 5, 15, 30 and 60 seconds, so the second try (and the first
// try of another friend, or of a call) was held back until the 20 s were over and then often given up as HOLEPUNCH_ABORTED. 8 seconds lets
// the retries use their turn; it is still a bounded number of sockets (one punch at a time). A caller's own value wins (pairing sets 1).
export const RANDOM_PUNCH_MS = 8000;
export function nodeOptions(base?: object): object {
  return { randomPunchInterval: RANDOM_PUNCH_MS, ...dhtOptions(base) };
}

export interface WarmTarget {
  fullyBootstrapped?: () => Promise<void>;
  nodes?: { length: number };
  lookup?: (target: Uint8Array) => AsyncIterable<unknown>;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const random32 = (): Uint8Array => { const b = new Uint8Array(32); for (let i = 0; i < 32; i++) b[i] = Math.floor(Math.random() * 256); return b; };

// A node is ready when it has joined the network AND knows enough other nodes. The second part matters for hole punching: a node works
// out what its router does (NAT type) by pinging at least four nodes of its table. A new node that connects at once has too few, cannot
// tell, and hyperdht then gives up the punch at once ("HOLEPUNCH_ABORTED") where the friend's node, which has been up for a while and
// knows dozens of nodes, punches without trouble. That is why a friend on the same Wi-Fi (no punch needed) shows as online on a phone
// that has just started, and one over the internet does not. So a new node first looks up a few random keys, which fills its table.
//
// A short limit: the node works without, only less often.
export const WARM_NODES = 12;
export interface WarmOptions { joinMs?: number; lookupMs?: number; nodes?: number }

export async function warmUp(d: unknown, o: WarmOptions = {}): Promise<void> {
  const x = d as WarmTarget;
  const want = o.nodes ?? WARM_NODES;
  if (x.fullyBootstrapped) await Promise.race([x.fullyBootstrapped.call(d), sleep(o.joinMs ?? 10_000)]).catch(() => {});
  if (!x.lookup || !x.nodes) return;
  const until = Date.now() + (o.lookupMs ?? 8_000);
  for (let round = 0; round < 4 && Date.now() < until && x.nodes.length < want; round++) {
    const before = x.nodes.length;
    try {
      const walk = (async () => { for await (const _ of x.lookup!(random32())) { if (x.nodes!.length >= want) break; } })();
      await Promise.race([walk, sleep(Math.max(500, Math.min(3_000, until - Date.now())))]);
    } catch { /* a lookup that fails is only a smaller table */ }
    if (x.nodes.length === before) break;   // the network has no more to tell (a small test network)
  }
}

// The network under the node changed (Wi-Fi to mobile data and back, a new Wi-Fi, the phone woke up): the router's mapping for the node's UDP
// port is gone or different, so what the node told the DHT about itself is stale. Asks the node to look again and the servers to announce
// again. Everything is optional: an older hyperdht, or a test double, simply lacks a method.
export function refreshNode(d: unknown, servers: Iterable<unknown> = []): void {
  try { (d as { refresh?: () => void }).refresh?.(); } catch { /* a node that is closing */ }
  for (const s of servers) { try { (s as { refresh?: () => void }).refresh?.(); } catch { /* closing */ } }
}
