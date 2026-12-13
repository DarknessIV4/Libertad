// What the page and the backends say about linked devices (Settings > Devices). The logic is in electron/devices-core.ts.

export interface DeviceInfo { key: string; name: string; platform: string }
// fingerprint: the identity (certificate) this device was linked for, so that a sync knows whose friends and profile to merge
export interface PairedDevice extends DeviceInfo { fingerprint: string; pairedAt: number; lastSeen: number | null }
export interface DeviceView extends PairedDevice { online: boolean }
export interface DevicesState { self: DeviceInfo | null; devices: DeviceView[]; running: boolean; error: string }

// What a sync takes part in, chosen on each device (Settings > Devices). What is really synced is what both devices have on: each sends only
// what it has on, and uses only what it has on. enabled: off, and this device neither starts a sync nor answers one.
// servers: the saved servers and the saved groups together (one option)
export interface SyncOptions { enabled: boolean; profile: boolean; friends: boolean; friendCards: boolean; addons: boolean; servers: boolean }
export const defaultSyncOptions = (): SyncOptions => ({ enabled: true, profile: true, friends: true, friendCards: true, addons: true, servers: true });
// A saved or received value is only used where it is exactly a true or false
export function cleanSyncOptions(v: unknown): SyncOptions {
  const d = defaultSyncOptions(), o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  for (const k of Object.keys(d) as (keyof SyncOptions)[]) if (typeof o[k] === 'boolean') d[k] = o[k] as boolean;
  // The pictures and cards of friends belong to the friends: without them there is nothing to put them on
  if (!d.friends) d.friendCards = false;
  return d;
}

export const emptyDevicesState = (): DevicesState => ({ self: null, devices: [], running: false, error: '' });

// The setup lines the two pages swap through the permanent connection to start a sync (one JSON object per line):
//   { sync: 'offer', id, sdp }   the page that pressed Sync, with its WebRTC description
//   { sync: 'answer', id, sdp }  the other page's answer
//   { sync: 'busy' | 'no', id }  the other page can not take part now (it is syncing already, or the identity is not on it)
// The data itself goes over the WebRTC connection that these set up.
export type SyncLine =
  | { sync: 'offer' | 'answer'; id: string; sdp: string }
  | { sync: 'busy' | 'no'; id: string; why?: string };

export function parseSyncLine(raw: string): SyncLine | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  const m = v as { sync?: unknown; id?: unknown; sdp?: unknown; why?: unknown } | null;
  if (!m || typeof m !== 'object' || typeof m.id !== 'string' || m.id.length < 1 || m.id.length > 64) return null;
  if ((m.sync === 'offer' || m.sync === 'answer') && typeof m.sdp === 'string' && m.sdp.length < 40_000) return { sync: m.sync, id: m.id, sdp: m.sdp };
  if (m.sync === 'busy' || m.sync === 'no') return { sync: m.sync, id: m.id, ...(typeof m.why === 'string' && { why: m.why.slice(0, 120) }) };
  return null;
}

// A sync of your own profile pictures and cards between two devices: a slot of the other device is taken when it was changed there later than
// it was changed here. A slot that neither ever changed (time 0) is taken when this device has nothing in it. A removal (the other device
// emptied the slot on purpose) is only taken when it is later; it never fills an empty slot of the same age.
export function takesRemote(remoteAt: number, localAt: number, localHasValue: boolean, remoteIsRemoval: boolean): boolean {
  if (remoteAt > localAt) return true;
  return remoteAt === localAt && !localHasValue && !remoteIsRemoval;
}
