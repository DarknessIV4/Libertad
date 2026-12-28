// The DHT bootstrap nodes a person may name instead of the public ones (Settings, Advanced: "DHT bootstrap nodes"). Friends and group
// calls need some node to start from; the default list is HyperDHT's own. Naming your own makes the serverless claim true for someone
// whose network blocks the default ones, and lets a test run on a local network. Pure, so Node tests can use it.

export const MAX_BOOTSTRAP = 16;

// "host:port" with a name, an IPv4 address or an IPv6 address in brackets, and a port from 1 to 65535
const HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/i;

// "relay:<64 hex digits>" names a blind relay (scripts/relay.mjs) instead of a bootstrap node
export const RELAY_ENTRY = /^relay:([0-9a-f]{64})$/i;

export function cleanBootstrapEntry(v: string): string | null {
  const relay = RELAY_ENTRY.exec(v.trim());
  if (relay) return `relay:${relay[1]!.toLowerCase()}`;
  // "direct:on" or "direct:PORT": connect without a server (electron/dht-direct.ts). "tracker:URL": where addresses are looked up.
  const direct = /^direct:(on|\d{1,5})$/i.exec(v.trim());
  if (direct) return Number(direct[1]) > 65535 || Number(direct[1]) === 0 ? null : `direct:${direct[1]!.toLowerCase()}`;
  const tracker = /^tracker:(https?:\/\/[^\s?#@]+)$/i.exec(v.trim());
  if (tracker) return `tracker:${tracker[1]}`;
  // A TLS tunnel (scripts/tunnel.mjs) is a web address
  if (/^wss?:\/\//i.test(v.trim())) {
    try {
      const u = new URL(v.trim());
      return u.username || u.password || u.hash || v.trim().length > 200 ? null : u.href.replace(/\/$/, '');
    } catch { return null; }
  }
  const t = v.trim().replace(/^[a-z]+:\/\//i, '');
  const at = t.lastIndexOf(':');
  if (at < 1) return null;
  const host = t.slice(0, at), port = t.slice(at + 1);
  if (!HOST.test(host) || !/^\d{1,5}$/.test(port)) return null;
  const n = Number(port);
  return n >= 1 && n <= 65535 ? `${host.toLowerCase()}:${n}` : null;
}

// What was typed (one per line, or separated by commas, semicolons or spaces): the entries that are fine, in order and without repeats,
// and the ones that are not (so the person can be told which)
export function parseBootstrap(text: string): { list: string[]; bad: string[] } {
  const list: string[] = [], bad: string[] = [];
  for (const raw of String(text ?? '').split(/[\s,;]+/)) {
    if (!raw) continue;
    const e = cleanBootstrapEntry(raw);
    if (!e) bad.push(raw.slice(0, 80));
    else if (!list.includes(e)) list.push(e);
  }
  if (list.length > MAX_BOOTSTRAP) { bad.push(...list.splice(MAX_BOOTSTRAP)); }
  return { list, bad };
}
