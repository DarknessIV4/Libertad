// The connection settings every direct connection uses (screen sharing, watch together, file
// sharing), so that the STUN and relay servers chosen in Settings apply to all of them alike.
import { store } from './settings.svelte.ts';
import { native } from './native.ts';
import { withoutRelay, parseTurn } from '../core/ice-filter.ts';
import { stunList, countCandidates, diagnoseFailure, type IceNumbers } from '../core/ice-diagnose.ts';

export { withoutRelay };

// The Android WebView hides the phone's addresses behind random "<uuid>.local" names (mDNS), which the
// other device usually cannot resolve, so on the same network neither side finds the other and the stream
// "could not connect". The backend knows the real addresses: they replace the names in the description we
// send. Only candidates with such a name are touched, so desktop (which never hides them) is unaffected.
let known: string[] = [];
let askedAt = 0;
// Fresh addresses are asked for before each connection is made (rtcConfig), at most every 10 seconds
async function refreshAddresses(): Promise<void> {
  const ask = native?.localAddresses;
  if (!ask || Date.now() - askedAt < 10_000) return;
  askedAt = Date.now();
  try { known = await ask.call(native); } catch { askedAt = 0; /* the names stay as they are; asked again next time */ }
}
function unmaskWith(sdp: string, ips: string[]): string {
  if (!ips.length || !/ [0-9a-f-]{36}\.local /i.test(sdp)) return sdp;
  const out: string[] = [];
  for (const line of sdp.split('\r\n')) {
    const m = /^(a=candidate:)(\S+)( \d+ \w+ \d+ )[0-9a-f-]{36}\.local( \d+ typ host.*)$/i.exec(line);
    if (!m) { out.push(line); continue; }
    ips.forEach((ip, i) => out.push(`${m[1]}${m[2]}${i ? 'x' + i : ''}${m[3]}${ip}${m[4]}`));
  }
  return out.join('\r\n');
}
export async function unmaskLocal(sdp: string): Promise<string> {
  await refreshAddresses();
  return unmaskWith(sdp, known);
}

// Every connection of the app (streams, cameras, profile pictures, files, friends, watch together) reads its
// description from pc.localDescription before sending it, so that is where the names are replaced: one place
// instead of one per feature. Only where the backend knows the addresses (the Android app).
if (native?.localAddresses && typeof RTCPeerConnection !== 'undefined') {
  const proto = RTCPeerConnection.prototype;
  const get = Object.getOwnPropertyDescriptor(proto, 'localDescription')?.get;
  if (get) {
    Object.defineProperty(proto, 'localDescription', {
      configurable: true,
      enumerable: true,
      get(this: RTCPeerConnection) {
        const d = get.call(this) as RTCSessionDescription | null;
        if (!d?.sdp) return d;
        const sdp = unmaskWith(d.sdp, known);
        return sdp === d.sdp ? d : { type: d.type, sdp, toJSON: () => ({ type: d.type, sdp }) } as RTCSessionDescription;
      }
    });
  }
  void refreshAddresses();
}

// What a connection found out, for the message when it fails (so a failure says why)
export function describeIce(pc: RTCPeerConnection, local: string, remote: string): string {
  const types = (sdp: string) => {
    const t = [...sdp.matchAll(/a=candidate:\S+ \d+ \w+ \d+ (\S+) \d+ typ (\w+)/g)];
    const kinds = ['host', 'srflx', 'relay'].map(k => `${t.filter(x => x[2] === k).length} ${k}`).join(', ');
    return `${kinds}${t.some(x => x[1].endsWith('.local')) ? ' (hidden .local names)' : ''}`;
  };
  return `ICE ${pc.iceConnectionState}, we offered [${types(local)}], they offered [${types(remote)}]`;
}

// What the connection's own statistics say, for the message when it fails: how many checks went out, how many came back
export async function iceNumbers(pc: RTCPeerConnection): Promise<IceNumbers | undefined> {
  try {
    const n: IceNumbers = { pairs: 0, sent: 0, received: 0 };
    (await pc.getStats()).forEach((r: Record<string, unknown>) => {
      if (r.type !== 'candidate-pair') return;
      n.pairs++;
      n.sent += Number(r.requestsSent) || 0;
      n.received += Number(r.responsesReceived) || 0;
    });
    return n;
  } catch { return undefined; }
}

// The reason in plain words, from what both sides offered and what the checks did
export async function explainFailure(pc: RTCPeerConnection, local: string, remote: string): Promise<string> {
  const n = await iceNumbers(pc);
  return `${diagnoseFailure(countCandidates(local), countCandidates(remote), n)}${n ? ` [${n.pairs} pairs, ${n.sent} checks sent, ${n.received} answered]` : ''}`;
}

// One line in the console for a connection that did not come up, whatever feature made it (files, watch together, ...):
// what each side offered and the reason in words
export async function logIceFailure(tag: string, pc: RTCPeerConnection, what = ''): Promise<void> {
  const local = pc.localDescription?.sdp ?? '', remote = pc.remoteDescription?.sdp ?? '';
  try { console.warn(`${tag} no direct connection${what ? ` (${what})` : ''}:`, describeIce(pc, local, remote), '| why:', await explainFailure(pc, local, remote)); } catch { /* nothing more to say */ }
}

// STUN and the relay of a Libertad relay server, for screen sharing. The relay needs credentials,
// which the server hands out for a few hours at a time.
const relays = new Map<string, { servers: RTCIceServer[]; until: number }>();
const relayBusy = new Map<string, Promise<RTCIceServer[]>>();
// A relay server that did not answer is not asked again for a while: every connection used to wait for the full timeout first
const relayDown = new Map<string, number>();
const RELAY_FETCH_MS = 3000;
const RELAY_DOWN_MS = 60_000;

function relayRoot(address: string): { url: URL; root: string } | null {
  try {
    const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
    return { url, root: url.href.replace(/\/*$/, '/') };
  } catch { return null; }
}

async function fetchRelay(url: URL, root: string): Promise<RTCIceServer[]> {
  try {
    const res = await fetch(`${root}api/relay`, { signal: AbortSignal.timeout(RELAY_FETCH_MS) });
    if (!res.ok) throw new Error(String(res.status));
    const c = await res.json() as { port: number; username?: string; credential?: string; ttl?: number; urls?: string[] };
    const servers: RTCIceServer[] = [{ urls: `stun:${url.hostname}:${c.port}` }];
    // UDP where it is allowed, TCP for networks that forbid it; the operator may name other ways in,
    // such as a TLS front on port 443 for networks that allow nothing else
    const direct = [`turn:${url.hostname}:${c.port}?transport=udp`, `turn:${url.hostname}:${c.port}?transport=tcp`];
    if (c.username) servers.push({ urls: [...direct, ...(c.urls ?? [])], username: c.username, credential: c.credential });
    // refreshed well before the credentials run out
    relays.set(root, { servers, until: Date.now() + Math.max(60, (c.ttl ?? 3600) * 0.7) * 1000 });
    relayDown.delete(root);
    return servers;
  } catch {
    relayDown.set(root, Date.now() + RELAY_DOWN_MS);
    return relays.get(root)?.servers ?? [];
  }
}

// wait: false never waits for the network (the swarm links, which only want the STUN part): what is known is returned
// and a refresh runs in the background
export async function relayIce(address: string, wait = true): Promise<RTCIceServer[]> {
  // A plain TURN server (coturn) named directly, with its user and password
  const turn = parseTurn(address);
  if (turn) return turn as RTCIceServer[];
  const r = relayRoot(address);
  if (!r) return [];
  const known = relays.get(r.root);
  const fresh = !!known && known.until > Date.now();
  if (fresh) return known!.servers;
  if ((relayDown.get(r.root) ?? 0) > Date.now()) return known?.servers ?? [];
  let job = relayBusy.get(r.root);
  if (!job) {
    job = fetchRelay(r.url, r.root).finally(() => relayBusy.delete(r.root));
    relayBusy.set(r.root, job);
  }
  // Credentials that are a little old still work for a while: use them and refresh in the background
  if (!wait || (known && known.until + 600_000 > Date.now())) return known?.servers ?? [];
  return job;
}

export async function iceServers(wait = true): Promise<RTCIceServer[]> {
  const stun = store.settings.stunServer.trim();
  // Empty contacts nobody, as the setting says. Connections ask only the chosen server: behind a router that gives every
  // destination its own port (symmetric NAT) a connection that asks many STUN servers at once reports no public address at all,
  // while one server alone does (seen with 10 servers: 0 srflx candidates, so nothing connected). The backup servers are only
  // used by the STUN test (Settings, Developer), to say which ones this network lets through.
  const chosen: RTCIceServer[] = stunList(stun, false).map(urls => ({ urls }));
  // A Libertad relay server adds its STUN and its relay, which takes over by itself when no direct
  // connection comes up (mobile and company networks). It is the one set in Settings.
  const relay = store.settings.relayServer.trim();
  return [...chosen, ...(relay ? await relayIce(relay, wait) : [])];
}

// For testing the relay: localStorage libertad.iceDebug = "relay" uses only relayed routes,
// "relay-tcp" only the relay reached over TCP (what a browser without direct UDP is left with)
export async function rtcConfig(opts: { relay?: boolean } = {}): Promise<RTCConfiguration> {
  await refreshAddresses();
  const servers = opts.relay === false ? withoutRelay(await iceServers(false)) : await iceServers();
  // A swarm link never asks for relayed routes, even when the relay is being tested for the other connections
  if (opts.relay === false) return { iceServers: servers };
  let debug = '';
  try { debug = localStorage.getItem('libertad.iceDebug') ?? ''; } catch { /* storage unavailable */ }
  if (!debug.startsWith('relay')) return { iceServers: servers };
  const tcpOnly = (urls: string | string[]) => [urls].flat().filter(u => !u.startsWith('turn') || u.includes('transport=tcp'));
  return { iceTransportPolicy: 'relay', iceServers: debug === 'relay-tcp' ? servers.map(s => ({ ...s, urls: tcpOnly(s.urls) })) : servers };
}

// Candidates travel inside the description, so wait for them instead of sending each one. Too
// short a wait sends a description without the addresses the STUN server reported, and then
// only the slow way through the server is left.
export const GATHER_MS = 3000;
// Once the STUN or relay server has answered (the address it reports is the one that matters), a
// short grace period catches the other routes, and then the description goes out. Waiting for
// gathering to be complete can take the whole GATHER_MS when one server or network interface is
// slow, and that wait happens twice (offer and answer) before any picture is sent.
export const GRACE_MS = 350;
// Candidates are not trickled: whatever has not been found when the description goes out is lost for the whole connection. A relay
// (TURN) address takes a round trip or two to allocate, much longer than a STUN answer, so after the first public address the
// description waited only 350 ms and the relay route was missing whenever the STUN server answered first. Which of the two came first
// was a matter of luck, so a connection that needed the relay (a router that gives each destination its own port) came up "sometimes".
// With a relay server in the settings the description now waits for its address as well, up to this long.
export const RELAY_GRACE_MS = 1800;
const usesTurn = (pc: RTCPeerConnection) => (pc.getConfiguration().iceServers ?? []).some(s => [s.urls].flat().some(u => /^turns?:/i.test(u)));
// How long the STUN server took to report an address in earlier gatherings (smoothed), and how many gatherings in a row got no
// public address at all. A network where STUN works answers in tens of milliseconds; waiting the full GATHER_MS on one where it
// never does cost every connection 3 seconds on each side for nothing.
let srflxEma = 0;
let noSrflxRuns = 0;
function waitFor(ms: number, wantRelay: boolean): number {
  if (wantRelay) return Math.max(ms, RELAY_GRACE_MS + 1000);
  if (noSrflxRuns >= 2) return Math.min(ms, 1200);
  if (srflxEma > 0) return Math.min(ms, Math.max(1500, Math.round(srflxEma * 4 + 600)));
  return ms;
}
export function gathered(pc: RTCPeerConnection, ms = GATHER_MS): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  const relayOnly = pc.getConfiguration().iceTransportPolicy === 'relay';
  const wantRelay = usesTurn(pc);
  const t0 = performance.now();
  let sawPublic = false;
  return new Promise(resolve => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer); clearTimeout(grace);
      pc.removeEventListener('icegatheringstatechange', check);
      pc.removeEventListener('icecandidate', onCandidate);
      if (!relayOnly) noSrflxRuns = sawPublic ? 0 : Math.min(noSrflxRuns + 1, 5);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const onCandidate = (e: RTCPeerConnectionIceEvent) => {
      const type = e.candidate?.type;
      if (type === 'srflx' || type === 'relay') {
        if (!sawPublic) { sawPublic = true; if (type === 'srflx') { const took = performance.now() - t0; srflxEma = srflxEma ? srflxEma * 0.6 + took * 0.4 : took; } }
      }
      if (type === 'relay') {
        // The slowest address has come: only a moment for the rest
        clearTimeout(grace);
        grace = setTimeout(done, GRACE_MS);
        return;
      }
      if (grace || !(type === 'srflx' && !relayOnly)) return;
      grace = setTimeout(done, wantRelay ? RELAY_GRACE_MS : GRACE_MS);
    };
    const timer = setTimeout(done, waitFor(ms, wantRelay));
    pc.addEventListener('icegatheringstatechange', check);
    pc.addEventListener('icecandidate', onCandidate);
  });
}
