// Page-side numbers for Settings > Developer. Two things must run from the start (they count what happens before the tab is opened):
// a note of every RTCPeerConnection, and a count of event listeners. Everything else only runs while the tab is open.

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
// One connection asks two STUN servers from the same local port. The same public address and port from both means the router keeps one
// mapping per local port ("cone": direct connections work); a different port per server means a new mapping per destination ("symmetric": a relay is needed).
export interface StunResult { ip: string; nat: string; seen: string[] }
export async function stunTest(first: string, ms = 4000): Promise<StunResult> {
  const urls = [first.startsWith('stun') ? first : `stun:${first}`, 'stun:stun.cloudflare.com:3478'];
  const pc = new Native({ iceServers: urls.map(u => ({ urls: u })) });
  pc.createDataChannel('x');
  const seen = new Set<string>();
  pc.onicecandidate = e => {
    const m = e.candidate && /(\d+\.\d+\.\d+\.\d+) (\d+) typ srflx/.exec(e.candidate.candidate);
    if (m) seen.add(`${m[1]}:${m[2]}`);
  };
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise<void>(res => { const t = setTimeout(res, ms); pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } }; });
  pc.close();
  const list = [...seen];
  if (!list.length) return { ip: '', nat: 'No answer from the STUN servers (blocked, or offline)', seen: list };
  const ips = new Set(list.map(s => s.slice(0, s.lastIndexOf(':'))));
  const nat = ips.size > 1 ? 'Several public addresses (VPN or load-balanced): direct connections may be unreliable'
    : list.length > 1 ? 'Symmetric NAT: the port changes per destination, so a relay is likely needed'
    : 'Cone NAT: direct connections should work';
  return { ip: [...ips][0], nat, seen: list };
}
