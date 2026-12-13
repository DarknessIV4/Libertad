// Saved servers and groups carried between linked devices: with the QR code that links them, and in every Sync after that (lib/pair.ts,
// lib/device-sync.ts). Servers are merged by time on this page (src/core/servers-sync.ts); the saved groups live in the backend, which merges
// them (electron/group-sync.ts). The person chooses both with one option: "Servers and groups".
import { store } from './settings.svelte.ts';
import { native } from './native.ts';
import { serversFromWire, serversToWire, serversCount, type ServersChange } from '../core/servers-sync.ts';

export interface ServersGroups { servers: unknown; groups: string }
export interface ServersGroupsChange { servers: number; groups: number }

// What this device has to give. withRemoved: also the removals (a sync between linked devices; the first transfer by QR code leaves them out)
export async function collectServersGroups(identityId: string, withRemoved: boolean): Promise<ServersGroups> {
  const list = (await native!.identities.list()).identities;
  const fingerprintOf = (id: string) => list.find(i => i.id === id)?.fingerprint ?? '';
  const servers = serversToWire(store.servers, withRemoved ? store.serversGone : {}, fingerprintOf);
  return { servers, groups: await native!.identities.exportGroups(identityId, withRemoved) };
}

// Merges what the other device sent. The two parts are independent: what is missing in the message is left as it is.
export async function applyServersGroups(identityId: string, p: { servers?: unknown; groups?: unknown }): Promise<ServersGroupsChange> {
  const out: ServersGroupsChange = { servers: 0, groups: 0 };
  if (p.servers !== undefined) {
    const wire = serversFromWire(p.servers);
    if (!wire) throw new Error('The servers did not arrive correctly.');
    const list = (await native!.identities.list()).identities;
    const change: ServersChange = store.mergeServers(wire, fp => list.find(i => i.fingerprint === fp)?.id);
    out.servers = serversCount(change);
  }
  if (typeof p.groups === 'string') {
    const r = await native!.identities.importGroups(identityId, p.groups);
    out.groups = r.added + r.removed;
  }
  return out;
}
