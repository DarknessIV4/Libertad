// Add-ons (Settings > Add-Ons) carried between linked devices: with the QR code that links them, and in every Sync after that
// (lib/pair.ts, lib/device-sync.ts). Each provider and the updates link travel with the time of their last change, removals included,
// and the newest change of each wins (src/core/addons.ts).
import { store } from './settings.svelte.ts';
import { desktop } from './native.ts';
import { addonsFromWire, addonsToWire, DEFAULT_UPDATE_URL, noAddonsChange, type AddonsChange } from '../core/addons.ts';

export const collectAddons = () => addonsToWire(store.addons);

// The desktop app also checks for updates at start-up, before any page is open, so it keeps its own copy of the link ('' is the default)
export async function pushUpdateSource(): Promise<void> {
  try { await desktop?.update.setSource(store.settings.updatesUrl === DEFAULT_UPDATE_URL ? '' : store.settings.updatesUrl); } catch { /* sent again on the next change */ }
}

// Merges what the other device sent. Answers what changed here.
export async function applyAddons(raw: unknown): Promise<AddonsChange> {
  const theirs = addonsFromWire(raw);
  if (!theirs) throw new Error('The add-ons did not arrive correctly.');
  const change = store.mergeAddons(theirs);
  if (change.updates) await pushUpdateSource();
  return change;
}
export const addonsCount = (c: AddonsChange): number => (noAddonsChange(c) ? 0 : c.added + c.removed + (c.updates ? 1 : 0));
