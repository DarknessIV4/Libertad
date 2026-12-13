// No imports and no browser objects (test/ice-diagnose.test.ts).
// Pure helpers for connecting through routers: how a STUN address is written, the backup STUN servers, what a STUN test
// found out about the router, and a plain-words reason when a connection failed.

// "stun.example.com:3478" and "stun:stun.example.com:3478" both mean the same. A name that merely STARTS with "stun" (every
// public STUN server does) is not a URL yet: only the scheme "stun:" or "stuns:" counts.
export function normalizeStun(s: string): string {
  const t = s.trim();
  return /^stuns?:/i.test(t) ? t : `stun:${t}`;
}

const hostOf = (u: string) => normalizeStun(u).replace(/^stuns?:/i, '').replace(/\?.*$/, '').toLowerCase();

// Public servers run by different companies, on different ports. A client that asks all of them keeps a public address when some are
// blocked on its network (some countries and companies block one and not the other; ports 53 and 443 pass where 3478 does not).
// The Snowflake ones (Telnyx, m-online, hot-chilli, fitauto) are the ones the Tor Project tested for NAT type discovery. The same list is
// what Settings offers and what the STUN test asks.
export const PUBLIC_STUN: { name: string; url: string }[] = [
  { name: 'Cloudflare', url: 'stun.cloudflare.com:3478' },
  { name: 'Google', url: 'stun.l.google.com:19302' },
  { name: 'Cloudflare (port 53)', url: 'stun.cloudflare.com:53' },
  { name: 'Telnyx', url: 'stun.telnyx.com:3478' },
  { name: 'm-online', url: 'stun.m-online.net:3478' },
  { name: 'hot-chilli', url: 'stun.hot-chilli.net:3478' },
  { name: 'fitauto', url: 'stun.fitauto.ru:3478' },
  { name: 'STUN Protocol', url: 'stun.stunprotocol.org:3478' },
  { name: 'Nextcloud', url: 'stun.nextcloud.com:3478' },
  { name: 'Nextcloud (port 443)', url: 'stun.nextcloud.com:443' }
];
export const BACKUP_STUN = PUBLIC_STUN.map(p => `stun:${p.url}`);

// The chosen server first, then all the backups that are not the same server (a server that does not answer costs no time: the first
// answer is what a connection goes on with)
export function stunList(chosen: string, backup: boolean): string[] {
  const first = chosen.trim();
  if (!first) return [];
  const out = [normalizeStun(first)];
  if (backup) for (const b of BACKUP_STUN) if (!out.some(o => hostOf(o) === hostOf(b))) out.push(b);
  return out;
}

// The fastest server among those that answered (undefined when none did). Used to pick a replacement for a STUN server that does not answer.
export function fastestAnswer<T extends { ok: boolean; ms?: number }>(rows: T[]): T | undefined {
  let best: T | undefined;
  for (const r of rows) if (r.ok && (!best || (r.ms ?? Infinity) < (best.ms ?? Infinity))) best = r;
  return best;
}

// ─── Candidates ──────────────────────────────────────────────────────────────

export interface Cand { type: string; ip: string; port: number; proto: string; raddr?: string; rport?: number }

export function parseCandidate(line: string): Cand | null {
  const m = /candidate:\S+ \d+ (\w+) \d+ (\S+) (\d+) typ (\w+)(?: raddr (\S+) rport (\d+))?/i.exec(line);
  if (!m) return null;
  return { type: m[4].toLowerCase(), ip: m[2], port: Number(m[3]), proto: m[1].toLowerCase(), raddr: m[5], rport: m[6] ? Number(m[6]) : undefined };
}

export interface Counts { host: number; srflx: number; relay: number; hidden: boolean; ipv6: boolean }

export function countCandidates(sdp: string): Counts {
  const c: Counts = { host: 0, srflx: 0, relay: 0, hidden: false, ipv6: false };
  for (const line of sdp.split(/\r?\n/)) {
    const k = parseCandidate(line);
    if (!k) continue;
    if (k.type === 'host' || k.type === 'srflx' || k.type === 'relay') c[k.type]++;
    if (k.ip.endsWith('.local')) c.hidden = true;
    if (k.ip.includes(':') && !k.ip.endsWith('.local')) c.ipv6 = true;
  }
  return c;
}

// ─── What a STUN test found ──────────────────────────────────────────────────

// One answer: which server told which public address for which local socket (base = the local ip:port it was sent from)
export interface Probe { server: string; base: string; mapped: string; ms: number }
export interface Failure { server: string; code: number; text: string }

export type NatKind = 'cone' | 'symmetric' | 'unknown' | 'blocked' | 'multi-ip';
export interface Verdict { kind: NatKind; text: string; advice: string }

const ipOf = (a: string) => a.slice(0, a.lastIndexOf(':'));

// Same socket, two servers: the same public address and port from both means the router keeps one mapping per socket (cone, direct
// connections can work); a different port per server means a new mapping per destination (symmetric, a relay is needed).
// `answered` counts servers that answered with the same address as another one (a browser lists one candidate for those).
export function judge(probes: Probe[], failures: Failure[], answeredSilently: number, tried: number): Verdict {
  if (!probes.length) {
    return failures.length >= tried || !tried
      ? { kind: 'blocked', text: 'No STUN server answered: UDP to the STUN servers is blocked, or there is no internet.',
          advice: 'Screen sharing cannot find a public address from here. Try another network, or ask for a TURN relay (Settings, Voice, Relay). Mumble still works because it falls back to TCP.' }
      : { kind: 'unknown', text: 'No public address was reported before the test ended.', advice: 'Run the test again.' };
  }
  const byBase = new Map<string, Probe[]>();
  for (const p of probes) byBase.set(p.base, [...(byBase.get(p.base) ?? []), p]);
  // An IPv4 and an IPv6 address are not two routers: a phone on a dual-stack network has both. Only two addresses of the SAME family
  // (a VPN, a load-balanced connection) are a problem, so the families are told apart before they are counted.
  const family = (a: string) => ipOf(a).includes(':') ? 6 : 4;
  const ips = new Set(probes.filter(p => family(p.mapped) === 4).map(p => ipOf(p.mapped)));
  const ips6 = new Set(probes.filter(p => family(p.mapped) === 6).map(p => ipOf(p.mapped)));
  if (!ips.size) for (const a of ips6) ips.add(a);
  let symmetric = false, compared = false, multiIp = false;
  for (const list of byBase.values()) {
    const mapped = new Set(list.map(p => p.mapped));
    if (mapped.size > 1) {
      compared = true;
      if (new Set(list.map(p => ipOf(p.mapped))).size > 1) multiIp = true; else symmetric = true;
    } else if (answeredSilently > 0 || list.length > 1) compared = true;
  }
  if (symmetric) return { kind: 'symmetric', text: 'Symmetric NAT: the router gives a different public port to every destination.',
    advice: 'Two computers that both have this cannot connect directly, and neither can one with a strict mobile or carrier-grade NAT. A TURN relay is the only fix; the swarm can also route around it through a third viewer who can reach both.' };
  if (multiIp || ips.size > 1 || ips6.size > 1) return { kind: 'multi-ip', text: 'Several public addresses (a VPN, or a connection that is load-balanced).',
    advice: 'Direct connections may be unreliable. Turn the VPN off for screen sharing, or use a relay.' };
  if (!compared) return { kind: 'unknown', text: `Public address ${[...ips][0]}, but only one STUN server answered, so the NAT type cannot be told.`,
    advice: failures.length ? `The other server did not answer (${failures.map(f => f.server).join(', ')}): UDP to it may be blocked, which is why backup STUN servers are asked too.` : 'Run the test again.' };
  return { kind: 'cone', text: 'Cone NAT: the router keeps one public port per socket.',
    advice: 'Direct connections work with other cone NATs and public addresses. Against a symmetric or carrier-grade NAT on the other side they still fail and need a relay.' };
}

// ─── Why a connection failed ─────────────────────────────────────────────────

// What the connection's own statistics say: how many checks went out and how many answers came back
export interface IceNumbers { pairs: number; sent: number; received: number }

export function diagnoseFailure(local: Counts, remote: Counts, n?: IceNumbers): string {
  const why: string[] = [];
  if (!local.srflx && !local.relay) why.push('we offered no public address (STUN is blocked, not set, or did not answer on this network)');
  if (!remote.srflx && !remote.relay) why.push('they offered no public address (their STUN is blocked or not set: ask them to run the STUN test)');
  if (n && n.sent > 0 && n.received === 0) why.push(`${n.sent} connectivity checks were sent and none was answered: the routers or firewalls between you drop UDP (symmetric or carrier-grade NAT, or UDP blocked)`);
  else if (n && n.pairs === 0) why.push('no address pair could be tried (for example one side is IPv6 only and the other IPv4 only)');
  if (!local.relay && !remote.relay) why.push('neither side has a relay, which is the only thing that helps when both routers refuse direct traffic');
  return why.length ? why.join('; ') : 'no single cause found in the candidates';
}
