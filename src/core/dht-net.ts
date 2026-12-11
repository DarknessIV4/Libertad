// How every HyperDHT node in the app is started and kept healthy: friends, linked devices, pairing (and group calls, which ride the
// friend node). One place, so a fix reaches all of them. Pure, so Node tests can use it.
//
// About TCP: HyperDHT is a UDP-only network. Its lookups, its hole punching and the encrypted streams it opens (UDX) all run over UDP,
// and the library has no TCP transport to switch on. The only thing that can be done for connectivity is to make UDP work as well as
// it can, which is what this file is for. (Mumble voice has its own UDP-or-TCP fallback, and calls through WebRTC use TURN over UDP
// or TCP; neither goes through HyperDHT.)

// The DHT bootstrap nodes named in Settings, Advanced. One list for the whole app: a node made for friends, for a linked device or for a
// pairing starts from the same nodes. Empty means HyperDHT's public ones. A node keeps the list it started with.
let named: string[] = [];

export function setNamedBootstrap(list: string[]): void { named = [...list]; }
export function namedBootstrap(): string[] { return [...named]; }

// The options of a new node: the named bootstrap nodes (when there are any) over what the caller (tests: a local test network) gives
export function dhtOptions(base?: object): object | undefined {
  if (!named.length) return base;
  return { ...base, bootstrap: [...named] };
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
