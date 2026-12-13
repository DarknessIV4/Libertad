// Saved groups between the person's own devices (Settings > Devices > Sync "Servers and groups", and the QR code's WebRTC option).
// A group is its secret, so what is handed over is what the other device needs to be a member of it too: name, secret, people, roles, owner.
// Messages are not part of it (the members share history with each other as before). Used by the desktop app and the phone's backend.
//   { v: 1, groups: [the groups], gone?: [{ id, at }]  (a sync between devices passes removals on, the first transfer by QR code does not) }
// A group is added when this device does not have it and did not remove it later than the other device joined it. A group removed on the other
// device later than it was joined here is removed here too. Nothing else about a group is changed by a sync.
import { cleanGroupRecord, type GroupRecord, type GroupStore } from './group-store.ts';
import { cleanGroupId } from '../src/core/group-wire.ts';

const MAX_GROUPS = 200;

export interface GroupsResult { added: number; removed: number }

export function exportGroupsText(store: GroupStore, withRemoved = false): string {
  const groups = [...store.groups.values()].map(g => ({ id: g.id, name: g.name, secret: g.secret, createdAt: g.createdAt, people: g.people, ...(g.roles?.length && { roles: g.roles }), ...(g.owner && { owner: g.owner }) }));
  return JSON.stringify({ v: 1, groups, ...(withRemoved && { gone: [...store.gone.entries()].map(([id, at]) => ({ id, at })) }) });
}

// forget: how a group is left while the network is on (the others are told); without it the group is just taken off this device.
export async function importGroupsText(store: GroupStore, text: string, forget?: (id: string) => Promise<unknown>): Promise<GroupsResult & { records: GroupRecord[] }> {
  let pack: { groups?: unknown; gone?: unknown } | null;
  try { pack = JSON.parse(text); } catch { throw new Error('The groups did not arrive correctly.'); }
  if (!pack || typeof pack !== 'object' || !Array.isArray(pack.groups)) throw new Error('The groups did not arrive correctly.');
  let removed = 0;
  // Removed there later than joined here
  for (const e of Array.isArray(pack.gone) ? pack.gone.slice(0, 500) : []) {
    const id = cleanGroupId((e as { id?: unknown })?.id), at = Number((e as { at?: unknown })?.at);
    if (!id || !(at > 0)) continue;
    const mine = store.groups.get(id);
    if (mine) {
      if (mine.createdAt >= at) continue;
      if (forget) await forget(id).catch(() => {});
      // The removal keeps the time it was made on the other device
      if (store.groups.has(id)) await store.remove(id, at);
      await store.markGone(id, at, true);
      removed++;
    } else await store.markGone(id, at);
  }
  const records: GroupRecord[] = [];
  for (const v of pack.groups.slice(0, MAX_GROUPS)) {
    const rec = cleanGroupRecord(v);
    if (!rec || store.groups.has(rec.id)) continue;
    const goneAt = store.gone.get(rec.id);
    if (goneAt && goneAt >= rec.createdAt) continue;
    // Nothing is unread: the messages do not come with it
    rec.readAt = Date.now();
    store.put(rec);
    records.push(rec);
  }
  return { added: records.length, removed, records };
}
