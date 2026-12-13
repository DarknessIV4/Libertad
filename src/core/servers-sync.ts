// Saved servers between the person's own devices (Settings > Devices > Sync "Servers and groups", and the QR code's WebRTC option).
// The same idea as the add-ons (src/core/addons.ts): every server carries the time it was last saved (`at`), a removal is remembered with its
// time, and when two devices meet the newest change of each server wins. A server is the same on both devices by its id; one that was added
// by hand on both (same host, port and user) is kept once. The certificate (identityId) is a local name, so it travels as the identity's
// fingerprint and is turned back into the local identity on arrival (none: this device's default identity connects).
// Pure functions: the page keeps the lists (lib/settings.svelte.ts) and the other device's text is checked here before it is used.

export interface SyncServer {
  id: string;
  label: string;
  host: string;
  port: number;
  username: string;
  password: string;
  identityId?: string;
  icon?: string;
  at?: number;
}
// On the wire: the identity is its fingerprint
export interface WireServer extends Omit<SyncServer, 'identityId'> { fingerprint?: string; at: number }
export interface ServersWire { servers: WireServer[]; gone: { id: string; at: number }[] }
export interface ServersChange { added: number; updated: number; removed: number }
export const noServersChange = (c: ServersChange): boolean => !c.added && !c.updated && !c.removed;
export const serversCount = (c: ServersChange): number => c.added + c.updated + c.removed;

export const MAX_SERVERS = 200;
const MAX_GONE = 500;
const MAX_ICON = 300_000;
const ID = /^[\w-]{1,64}$/;
const FINGERPRINT = /^[0-9a-fA-F:]{20,200}$/;
const ICON = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

// A device whose clock is ahead cannot win forever: a time more than a day in the future counts as a day from now
const clampTime = (v: unknown, now: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), now + 86_400_000) : 0);
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const sameServer = (a: { host: string; port: number; username: string }, b: { host: string; port: number; username: string }) =>
  a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.username === b.username;

export function cleanGone(raw: unknown, now = Date.now()): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, at] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_GONE * 2)) {
      const t = clampTime(at, now);
      if (ID.test(id) && t) out[id] = t;
    }
  }
  return out;
}

// What this device sends. fingerprintOf turns a local identity id into its fingerprint ('' when it has none).
export function serversToWire(servers: readonly SyncServer[], gone: Record<string, number>, fingerprintOf: (identityId: string) => string): ServersWire {
  return {
    servers: servers.slice(0, MAX_SERVERS).map(s => {
      const fingerprint = s.identityId ? fingerprintOf(s.identityId) : '';
      return {
        id: s.id, label: s.label, host: s.host, port: s.port, username: s.username, password: s.password,
        ...(fingerprint && { fingerprint }), ...(s.icon && { icon: s.icon }), at: s.at ?? 0
      };
    }),
    gone: Object.entries(gone).map(([id, at]) => ({ id, at }))
  };
}

// What the other device sent, made safe to use; null when it is not that
export function serversFromWire(raw: unknown, now = Date.now()): ServersWire | null {
  const w = raw as { servers?: unknown; gone?: unknown } | null;
  if (!w || typeof w !== 'object' || !Array.isArray(w.servers)) return null;
  const servers: WireServer[] = [];
  for (const x of w.servers.slice(0, MAX_SERVERS)) {
    const e = x as Record<string, unknown> | null;
    if (!e || typeof e.id !== 'string' || !ID.test(e.id)) continue;
    const host = text(e.host, 255).trim(), port = Number(e.port);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const label = text(e.label, 120).trim() || host;
    const icon = typeof e.icon === 'string' && e.icon.length <= MAX_ICON && ICON.test(e.icon) ? e.icon : undefined;
    const fingerprint = typeof e.fingerprint === 'string' && FINGERPRINT.test(e.fingerprint) ? e.fingerprint : undefined;
    servers.push({ id: e.id, label, host, port, username: text(e.username, 200), password: text(e.password, 500), ...(fingerprint && { fingerprint }), ...(icon && { icon }), at: clampTime(e.at, now) });
  }
  const gone: ServersWire['gone'] = [];
  for (const g of Array.isArray(w.gone) ? w.gone.slice(0, MAX_GONE) : []) {
    const e = g as { id?: unknown; at?: unknown } | null;
    const at = clampTime(e?.at, now);
    if (e && typeof e.id === 'string' && ID.test(e.id) && at) gone.push({ id: e.id, at });
  }
  return { servers, gone };
}

// This device's servers and removals, and the other one's: the newest change of each server wins.
//  - a server only the other device has is added, unless it was removed here later than it was saved there
//  - a server both have is replaced when the other one's is newer (the order here stays)
//  - a removal there later than the server was saved here removes it here; a server saved here after the removal stays, and the other device learns that
//  - resolve turns a fingerprint into the local identity id (undefined: not on this device)
export function mergeServers(mine: readonly SyncServer[], mineGone: Record<string, number>, theirs: ServersWire, resolve: (fingerprint: string) => string | undefined): { servers: SyncServer[]; gone: Record<string, number>; change: ServersChange } {
  const servers = mine.map(s => ({ ...s }));
  const gone = { ...mineGone };
  const change: ServersChange = { added: 0, updated: 0, removed: 0 };
  const local = (w: WireServer): SyncServer['identityId'] => (w.fingerprint ? resolve(w.fingerprint) : undefined);
  const make = (w: WireServer, keep?: SyncServer): SyncServer => ({
    id: w.id, label: w.label, host: w.host, port: w.port, username: w.username, password: w.password, at: w.at,
    // An identity this device does not have: the one it had stays, or the default connects
    ...((local(w) ?? keep?.identityId) && { identityId: local(w) ?? keep?.identityId }),
    ...(w.icon && { icon: w.icon })
  });
  for (const g of theirs.gone) {
    const i = servers.findIndex(s => s.id === g.id);
    if (i >= 0) {
      if ((servers[i].at ?? 0) >= g.at) continue;
      servers.splice(i, 1);
      change.removed++;
    }
    gone[g.id] = Math.max(gone[g.id] ?? 0, g.at);
  }
  for (const w of theirs.servers) {
    const i = servers.findIndex(s => s.id === w.id);
    if (i >= 0) {
      if (w.at > (servers[i].at ?? 0)) { servers[i] = make(w, servers[i]); change.updated++; }
      continue;
    }
    // Added by hand on both devices: it is one server
    if (servers.some(s => sameServer(s, w))) continue;
    if (gone[w.id] && gone[w.id] >= w.at) continue;
    if (servers.length >= MAX_SERVERS) continue;
    servers.push(make(w));
    delete gone[w.id];
    change.added++;
  }
  // Only the newest removals are remembered
  const kept = Object.entries(gone).filter(([id]) => !servers.some(s => s.id === id)).sort((a, b) => b[1] - a[1]).slice(0, MAX_GONE);
  return { servers, gone: Object.fromEntries(kept), change };
}
