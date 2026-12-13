// Page-side numbers for Settings > Developer. Two things must run from the start (they count what happens before the tab is opened):
// a note of every RTCPeerConnection, and a count of event listeners. Everything else only runs while the tab is open.

import { parseCandidate, judge, normalizeStun, type NatKind, type Probe, type Failure } from '../core/ice-diagnose.ts';

// ─── From the start ───
const pcs = new Set<WeakRef<RTCPeerConnection>>();
const Native = globalThis.RTCPeerConnection;
if (Native) {
  globalThis.RTCPeerConnection = class extends Native {
    constructor(...a: ConstructorParameters<typeof Native>) { super(...a); pcs.add(new WeakRef(this)); }
  };
}

let listeners = 0;
{
  const add = EventTarget.prototype.addEventListener, rem = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (this: EventTarget, ...a: Parameters<typeof add>) { listeners++; return add.apply(this, a); };
  EventTarget.prototype.removeEventListener = function (this: EventTarget, ...a: Parameters<typeof rem>) { listeners = Math.max(0, listeners - 1); return rem.apply(this, a); };
}

let hiddenSince = document.hidden ? performance.now() : 0;
let hiddenTotal = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenSince = performance.now();
  else if (hiddenSince) { hiddenTotal += performance.now() - hiddenSince; hiddenSince = 0; }
});
let errors = 0;
addEventListener('error', () => { errors++; });
addEventListener('unhandledrejection', () => { errors++; });

// ─── Meters (only while the tab is open) ───
export interface Meters { fps: number; longTasks: number; longTaskMs: number; lagMs: number; lagMax: number; heap: number[] }
const meters: Meters = { fps: 0, longTasks: 0, longTaskMs: 0, lagMs: 0, lagMax: 0, heap: [] };
export function startMeters(): () => void {
  let frames = 0, last = performance.now(), raf = 0, expected = performance.now() + 100;
  const tick = () => { frames++; raf = requestAnimationFrame(tick); };
  raf = requestAnimationFrame(tick);
  const lag = setInterval(() => {
    const now = performance.now(), d = Math.max(0, now - expected);
    meters.lagMs = Math.round(d); meters.lagMax = Math.max(meters.lagMax, meters.lagMs); expected = now + 100;
  }, 100);
  const sample = setInterval(() => {
    const now = performance.now();
    meters.fps = Math.round(frames * 1000 / (now - last)); frames = 0; last = now;
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    if (m) { meters.heap.push(m.usedJSHeapSize); if (meters.heap.length > 90) meters.heap.shift(); }
  }, 2000);
  let po: PerformanceObserver | null = null;
  try {
    po = new PerformanceObserver(l => { for (const e of l.getEntries()) { meters.longTasks++; meters.longTaskMs += e.duration; } });
    po.observe({ entryTypes: ['longtask'] });
  } catch { /* not offered */ }
  return () => { cancelAnimationFrame(raf); clearInterval(lag); clearInterval(sample); po?.disconnect(); };
}
export const readMeters = (): Meters => ({ ...meters, heap: [...meters.heap] });
export function resetMeters(): void { meters.longTasks = 0; meters.longTaskMs = 0; meters.lagMax = 0; meters.heap = []; }

export function pageCounts() {
  const imgs = [...document.images];
  return {
    dom: document.getElementsByTagName('*').length,
    listeners,
    images: imgs.filter(i => i.complete && i.naturalWidth > 0).length,
    gifs: imgs.filter(i => /\.gif(\?|$)|^data:image\/gif/i.test(i.currentSrc || i.src)).length,
    hidden: document.hidden,
    hiddenSeconds: Math.round((hiddenTotal + (hiddenSince ? performance.now() - hiddenSince : 0)) / 1000),
    errors
  };
}

// Page storage: how much localStorage holds (UTF-16: 2 bytes a character) and what is in it
export function localStorageInfo() {
  let chars = 0;
  const keys: { key: string; bytes: number }[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!, v = localStorage.getItem(k) ?? '';
      keys.push({ key: k, bytes: (k.length + v.length) * 2 }); chars += k.length + v.length;
    }
  } catch { /* unavailable */ }
  return { bytes: chars * 2, keys: keys.sort((a, b) => b.bytes - a.bytes) };
}

// ─── WebRTC: every connection that is open, with the path it uses and what flows over it ───
export interface RtcRow {
  state: string; path: 'direct' | 'STUN' | 'relay' | 'unknown'; local: string; remote: string;
  rtt: number; jitter: number; lost: number; inKbps: number; outKbps: number;
  video: { encoder: string; fps: number; kbps: number; dropped: number; limited: string; size: string } | null;
  channels: { label: string; state: string; sent: number; received: number }[];
}
const prev = new Map<RTCPeerConnection, { t: number; bin: number; bout: number; vout: number }>();
export const dataTotals = { sent: 0, received: 0, open: 0 };

export async function rtcSnapshot(): Promise<RtcRow[]> {
  const rows: RtcRow[] = [];
  let sent = 0, received = 0, open = 0;
  for (const ref of [...pcs]) {
    const pc = ref.deref();
    if (!pc) { pcs.delete(ref); continue; }
    if (pc.connectionState === 'closed') { pcs.delete(ref); prev.delete(pc); continue; }
    let report: RTCStatsReport;
    try { report = await pc.getStats(); } catch { continue; }
    const all = [...report.values()] as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    const byId = new Map(all.map(s => [s.id as string, s]));
    const pair = all.find(s => s.type === 'transport' && s.selectedCandidatePairId) ? byId.get(all.find(s => s.type === 'transport' && s.selectedCandidatePairId)!.selectedCandidatePairId)
      : all.find(s => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
    const lc = pair ? byId.get(pair.localCandidateId) : undefined, rc = pair ? byId.get(pair.remoteCandidateId) : undefined;
    const kinds = [lc?.candidateType, rc?.candidateType];
    const path = !pair ? 'unknown' : kinds.includes('relay') ? 'relay' : kinds.includes('srflx') || kinds.includes('prflx') ? 'STUN' : 'direct';
    const inb = all.filter(s => s.type === 'inbound-rtp'), out = all.filter(s => s.type === 'outbound-rtp');
    const bin = inb.reduce((n, s) => n + (s.bytesReceived ?? 0), 0), bout = out.reduce((n, s) => n + (s.bytesSent ?? 0), 0);
    const chans = all.filter(s => s.type === 'data-channel');
    const dcSent = chans.reduce((n, s) => n + (s.bytesSent ?? 0), 0), dcRecv = chans.reduce((n, s) => n + (s.bytesReceived ?? 0), 0);
    sent += dcSent; received += dcRecv; open += chans.filter(c => c.state === 'open').length;
    const now = performance.now(), p = prev.get(pc);
    const vo = out.find(s => s.kind === 'video');
    const voBytes = vo?.bytesSent ?? 0;
    const dt = p ? (now - p.t) / 1000 : 0;
    const kbps = (a: number, b: number) => (dt > 0 ? Math.max(0, Math.round((a - b) * 8 / dt / 1000)) : 0);
    prev.set(pc, { t: now, bin, bout, vout: voBytes });
    const dropped = inb.reduce((n, s) => n + (s.framesDropped ?? 0), 0);
    rows.push({
      state: pc.connectionState, path, local: lc ? `${lc.candidateType} ${lc.address ?? lc.ip ?? ''}` : '', remote: rc ? `${rc.candidateType} ${rc.address ?? rc.ip ?? ''}` : '',
      rtt: Math.round((pair?.currentRoundTripTime ?? 0) * 1000),
      jitter: Math.round(Math.max(0, ...inb.map(s => s.jitter ?? 0)) * 1000),
      lost: inb.reduce((n, s) => n + (s.packetsLost ?? 0), 0),
      inKbps: p ? kbps(bin, p.bin) : 0, outKbps: p ? kbps(bout, p.bout) : 0,
      video: vo ? { encoder: vo.encoderImplementation ?? '', fps: Math.round(vo.framesPerSecond ?? 0), kbps: p ? kbps(voBytes, p.vout) : 0, dropped, limited: vo.qualityLimitationReason && vo.qualityLimitationReason !== 'none' ? vo.qualityLimitationReason : '', size: vo.frameWidth ? `${vo.frameWidth}x${vo.frameHeight}` : '' } : null,
      channels: chans.map(c => ({ label: String(c.label ?? ''), state: String(c.state ?? ''), sent: c.bytesSent ?? 0, received: c.bytesReceived ?? 0 }))
    });
  }
  Object.assign(dataTotals, { sent, received, open });
  return rows;
}

// ─── STUN: the public address and what kind of NAT is in the way ───
// One connection asks every server from the same local sockets and notes which server answered with which public address (the event names
// the server). The same address and port from all of them means the router keeps one mapping per socket ("cone": direct connections
// work); a different port per server means a new mapping per destination ("symmetric": a relay is needed). Servers that did not answer, and
// a relay (TURN) that is set, are reported by name with the error the browser gave, and everything is written to `log`.
export interface StunServerRow { server: string; status: 'answered' | 'same' | 'failed'; mapped: string; ms: number; note: string }
export interface StunResult {
  ip: string;            // the public address, '' when none was found
  nat: string;           // what the router does, in words
  kind: NatKind;
  advice: string;        // what to do about it
  seen: string[];        // every public address:port reported
  servers: StunServerRow[];
  relay: string;         // '' when no relay is set, else whether it works
  ipv6: boolean;
  log: string[];         // timestamped lines, also written to the console
}

const errorWords = (code: number, text: string): string =>
  code === 401 ? 'wrong user or password (the relay refused the login)'
  : code === 403 ? 'the relay forbids this request'
  : code === 438 ? 'the relay credentials have expired'
  : code === 701 ? 'the server did not answer (UDP blocked, wrong address or port, or the server is down)'
  : code === 300 ? 'the server redirected the request'
  : `${text || 'error'} (code ${code})`;

// One STUN server asked on its own. In the combined run a server that reports the same public address as another is not shown (the browser lists one
// candidate for both), and when others stay silent the test ends before it is known whether it answered. On its own it is certain.
export async function askAlone(url: string, ms: number): Promise<{ mapped: string; ms: number } | { code: number; text: string }> {
  const t0 = performance.now();
  const pc = new Native({ iceServers: [{ urls: url }] });
  pc.createDataChannel('x');
  try {
    return await new Promise(resolve => {
      const t = setTimeout(() => resolve({ code: 0, text: '' }), ms);
      let err = { code: 0, text: '' };
      pc.addEventListener('icecandidate', e => {
        const c = e.candidate && parseCandidate(e.candidate.candidate);
        if (c?.type === 'srflx') { clearTimeout(t); resolve({ mapped: `${c.ip}:${c.port}`, ms: Math.round(performance.now() - t0) }); }
      });
      pc.addEventListener('icecandidateerror', ev => { const e = ev as RTCPeerConnectionIceErrorEvent; if (e.url) err = { code: e.errorCode, text: e.errorText ?? '' }; });
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(err); } });
      pc.setLocalDescription().catch(() => { clearTimeout(t); resolve(err); });
    });
  } finally { pc.close(); }
}

export async function stunTest(servers: RTCIceServer[], ms = 6000): Promise<StunResult> {
  const t0 = performance.now();
  const log: string[] = [];
  const say = (line: string) => { const l = `[+${((performance.now() - t0) / 1000).toFixed(2)}s] ${line}`; log.push(l); console.info('[stun-test]', l); };
  const clean = (u: string) => u.replace(/\?.*$/, "");
  const stunUrls: string[] = [], turnUrls: string[] = [];
  const list: RTCIceServer[] = servers.map(s => ({ ...s, urls: [s.urls].flat().map(u => (/^(stuns?|turns?):/i.test(u) ? u : normalizeStun(u))) }));
  for (const s of list) for (const u of s.urls as string[]) { if (/^turns?:/i.test(u)) turnUrls.push(u); else stunUrls.push(clean(u)); }
  const uniqueStun = [...new Set(stunUrls)];
  say(`Asking ${uniqueStun.length} STUN server${uniqueStun.length === 1 ? '' : 's'}${turnUrls.length ? ` and ${turnUrls.length} relay address${turnUrls.length === 1 ? '' : 'es'}` : ''}: ${[...uniqueStun, ...turnUrls.map(clean)].join(', ')}`);

  const probes: Probe[] = [];
  const errors: { server: string; code: number; text: string; address: string }[] = [];
  const relays: string[] = [];
  const hosts: string[] = [];
  let ipv6 = false, hidden = false;
  const pc = new Native({ iceServers: list });
  pc.createDataChannel('x');
  pc.addEventListener('icecandidate', e => {
    const c = e.candidate && parseCandidate(e.candidate.candidate);
    if (!c) return;
    const url = clean((e as RTCPeerConnectionIceEvent & { url?: string }).url ?? (e.candidate as RTCIceCandidate & { url?: string }).url ?? '');
    const at = Math.round(performance.now() - t0);
    if (c.ip.endsWith('.local')) hidden = true;
    else if (c.ip.includes(':')) ipv6 = true;
    if (c.type === 'host') { hosts.push(`${c.ip}:${c.port}`); say(`local address ${c.ip}:${c.port} (${c.proto})`); }
    else if (c.type === 'srflx') {
      const base = `${c.raddr ?? '?'}:${c.rport ?? 0}`;
      probes.push({ server: url || 'a server', base, mapped: `${c.ip}:${c.port}`, ms: at });
      say(`public address ${c.ip}:${c.port} from ${url || 'a server'} (local socket ${base}, ${at} ms)`);
    } else if (c.type === 'relay') { relays.push(`${c.ip}:${c.port}`); say(`relay address ${c.ip}:${c.port} from ${url || 'the relay'} (${at} ms)`); }
  });
  pc.addEventListener('icecandidateerror', ev => {
    const e = ev as RTCPeerConnectionIceErrorEvent;
    const server = clean(e.url ?? '');
    const bits = `${e.errorCode} ${e.errorText ?? ''}`.trim();
    // An error with no server named is about one local address (a VPN or virtual adapter that cannot reach out); it says nothing about a server
    if (!server) { say(`local address ${e.address ?? '?'} could not reach the network (${bits})`); return; }
    errors.push({ server, code: e.errorCode, text: e.errorText ?? '', address: e.address ?? '' });
    say(`${server}: ${errorWords(e.errorCode, e.errorText ?? '')}${e.address ? ` [from local ${e.address}]` : ''}`);
  });
  const done = new Promise<boolean>(res => {
    const t = setTimeout(() => res(false), ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(true); } });
  });
  try {
    await pc.setLocalDescription(await pc.createOffer());
  } catch (e) {
    pc.close();
    say(`The test could not start: ${e instanceof Error ? e.message : String(e)}`);
    return { ip: '', nat: 'The test could not start', kind: 'unknown', advice: 'See the log.', seen: [], servers: [], relay: '', ipv6, log };
  }
  const finished = await done;
  pc.close();
  say(finished ? 'Gathering finished' : `Stopped after ${ms / 1000} s (slow or silent servers are counted as not answering)`);

  const rows: StunServerRow[] = [];
  let silent = 0;
  const failed: Failure[] = [];
  // Every server that the combined run did not show an answer for is asked on its own, all at once, so each one is really tested
  const missing = uniqueStun.filter(s => !probes.some(x => x.server === s));
  if (missing.length) say(`Asking ${missing.length} server${missing.length === 1 ? '' : 's'} on ${missing.length === 1 ? 'its' : 'their'} own, to be sure: ${missing.join(', ')}`);
  const alone = new Map(await Promise.all(missing.map(async s => [s, await askAlone(s, 4000)] as const)));
  for (const server of uniqueStun) {
    const p = probes.find(x => x.server === server);
    const errs = errors.filter(x => x.server === server);
    const a = alone.get(server);
    if (p) rows.push({ server, status: 'answered', mapped: p.mapped, ms: p.ms, note: '' });
    else if (a && 'mapped' in a) {
      silent++;
      say(`${server}: answered on its own with ${a.mapped} (${a.ms} ms)`);
      rows.push({ server, status: 'answered', mapped: a.mapped, ms: a.ms, note: 'answered when asked on its own (in the combined run another server had reported the same address first)' });
    } else {
      const e = errs[0] ?? (a && 'code' in a && a.code ? a : undefined);
      failed.push({ server, code: e?.code ?? 0, text: e?.text ?? '' });
      rows.push({ server, status: 'failed', mapped: '', ms: 0, note: e ? errorWords(e.code, e.text) : 'no answer, also when asked on its own (UDP to it is blocked, or the server is down)' });
    }
  }
  const verdict = judge(probes, failed, silent, uniqueStun.length);
  say(`Result: ${verdict.text}`);
  let relay = '';
  if (turnUrls.length) {
    if (relays.length) relay = `Relay works (it allocated ${relays[0]}).`;
    else {
      const e = errors.find(x => turnUrls.some(u => clean(u) === x.server));
      relay = `Relay did not give an address: ${e ? errorWords(e.code, e.text) : 'no answer before the test ended'}.`;
    }
    say(relay);
  }
  if (!hosts.length && !hidden) say('No local address was found: the browser may be hiding them or has no network.');
  const seen = [...new Set(probes.map(p => p.mapped))];
  const ips = [...new Set(seen.map(a => a.slice(0, a.lastIndexOf(':'))))];
  return { ip: ips[0] ?? '', nat: verdict.text, kind: verdict.kind, advice: verdict.advice, seen, servers: rows, relay, ipv6, log };
}
