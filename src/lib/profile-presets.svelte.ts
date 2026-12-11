import { sessions } from './session.svelte.ts';
import { OWN, cardSource, type CardFrom, type OwnBannerInput } from './banner.svelte.ts';
import { SLOTS, isBannerColor, dataMime, MEDIA_MIME, type CardScope, type Slot } from '../core/banner.ts';
import { getBlob, putBlob, deleteBlob } from './blobstore.ts';
import { loadList, save } from './storage.ts';
import { cleanPresetName, defaultPresetName, newPresetId } from './presets.ts';

// Profile presets (right-click on your profile card): your avatar, banner, profile card background and tile
// background under a name, to bring back later in one step. Kept on this computer only; the description and the
// name are not part of it (each server keeps those). The list lives in localStorage, the pictures, GIFs and videos
// in IndexedDB under the preset's own id.

const KEY = 'libertad.profilePresets';
const fileKey = (id: string, slot: Slot) => `profile-preset-${id}-${slot}`;

// A color, or a file kept under the preset's id; a scope is where the profile card background goes (see core/banner.ts)
export type PresetSlot =
  | { kind: 'color'; color: string; scope?: CardScope }
  | { kind: 'file'; mime: string; scope?: CardScope };

export interface ProfilePreset {
  id: string;
  name: string;
  savedAt: number;
  slots: Partial<Record<Slot, PresetSlot>>;
  // What the tile behind you follows while it has no background of its own
  cardFrom: CardFrom;
}

const scopeOf = (v: unknown): CardScope | undefined => (v === 'under' || v === 'whole' ? v : undefined);

function clean(raw: unknown): ProfilePreset | null {
  const r = raw as Partial<ProfilePreset> | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) return null;
  const name = cleanPresetName(r.name);
  if (!name) return null;
  const slots: ProfilePreset['slots'] = {};
  for (const slot of SLOTS) {
    const v = r.slots?.[slot] as Partial<PresetSlot> | undefined;
    const scope = scopeOf(v?.scope);
    if (v?.kind === 'color' && isBannerColor(v.color)) slots[slot] = { kind: 'color', color: v.color.toLowerCase(), ...(scope && { scope }) };
    else if (v?.kind === 'file' && typeof v.mime === 'string' && MEDIA_MIME.test(v.mime)) slots[slot] = { kind: 'file', mime: v.mime, ...(scope && { scope }) };
  }
  const cardFrom: CardFrom = r.cardFrom === 'under' || r.cardFrom === 'whole' ? r.cardFrom : 'banner';
  return { id: r.id, name, savedAt: Number(r.savedAt) || 0, slots, cardFrom };
}

class ProfilePresets {
  list = $state<ProfilePreset[]>(loadList<unknown>(KEY).map(clean).filter((p): p is ProfilePreset => !!p));

  private persist(): void { save(KEY, $state.snapshot(this.list)); }

  get(id: string): ProfilePreset | undefined { return this.list.find(p => p.id === id); }
  suggestName(): string { return defaultPresetName(this.list.map(p => p.name), 'Profile'); }

  private async dropFiles(id: string): Promise<void> {
    for (const s of SLOTS) await deleteBlob(fileKey(id, s)).catch(() => {});
  }

  // What your profile looks like now, its files copied under `id`
  private async snapshot(id: string): Promise<{ slots: ProfilePreset['slots']; cardFrom: CardFrom; error: string }> {
    await Promise.all(SLOTS.map(s => OWN[s].loaded));
    const slots: ProfilePreset['slots'] = {};
    try {
      for (const slot of SLOTS) {
        const v = OWN[slot].value;
        if (!v) continue;
        const scope = v.scope ? { scope: v.scope } : {};
        if (v.kind === 'color') { slots[slot] = { kind: 'color', color: v.color, ...scope }; continue; }
        // Older versions kept a small picture inline: it becomes a file here
        const blob = v.kind === 'file' ? v.blob : await (await fetch(v.src)).blob();
        const mime = v.kind === 'file' ? v.mime : dataMime(v.src);
        await putBlob(fileKey(id, slot), blob);
        slots[slot] = { kind: 'file', mime, ...scope };
      }
    } catch {
      await this.dropFiles(id);
      return { slots: {}, cardFrom: 'banner', error: 'This computer could not keep the picture files.' };
    }
    return { slots, cardFrom: cardSource.from, error: '' };
  }

  // Saves your profile as it is now under a name. Returns what went wrong, or ''.
  async add(name: string): Promise<string> {
    const id = newPresetId();
    const s = await this.snapshot(id);
    if (s.error) return s.error;
    this.list.push({ id, name: cleanPresetName(name) || this.suggestName(), savedAt: Date.now(), slots: s.slots, cardFrom: s.cardFrom });
    this.persist();
    return '';
  }

  // Replaces what a preset holds with your profile as it is now (same name, same place in the list)
  async update(id: string): Promise<string> {
    const old = this.get(id);
    if (!old) return 'This preset is gone.';
    const fresh = newPresetId();
    const s = await this.snapshot(fresh);
    if (s.error) return s.error;
    const i = this.list.findIndex(p => p.id === id);
    if (i < 0) { await this.dropFiles(fresh); return 'This preset is gone.'; }
    this.list[i] = { id: fresh, name: old.name, savedAt: Date.now(), slots: s.slots, cardFrom: s.cardFrom };
    this.persist();
    await this.dropFiles(id);
    return '';
  }

  rename(id: string, name: string): void {
    const p = this.get(id);
    const n = cleanPresetName(name);
    if (!p || !n) return;
    p.name = n;
    this.persist();
  }

  async remove(id: string): Promise<void> {
    this.list = this.list.filter(p => p.id !== id);
    this.persist();
    await this.dropFiles(id);
  }

  // Puts a preset on your profile: what it does not have is taken off, so the profile is exactly the preset.
  // Everybody gets one update with all of it, never one that is half the old profile. Returns what went wrong, or ''.
  async apply(id: string): Promise<string> {
    const p = this.get(id);
    if (!p) return 'This preset is gone.';
    // The files first: nothing is changed when one of them cannot be read
    const inputs: Partial<Record<Slot, OwnBannerInput>> = {};
    for (const slot of SLOTS) {
      const v = p.slots[slot];
      if (!v) continue;
      const scope = v.scope ? { scope: v.scope } : {};
      if (v.kind === 'color') { inputs[slot] = { kind: 'color', color: v.color, ...scope }; continue; }
      const blob = await getBlob(fileKey(id, slot)).catch(() => undefined);
      if (!blob) return 'A picture of this preset is missing, so it was not applied. Update the preset to save it again.';
      inputs[slot] = { kind: 'file', blob, mime: v.mime, ...scope };
    }
    for (const slot of SLOTS) await OWN[slot].set(inputs[slot] ?? null);
    // A background of its own for the tile replaces "same as ...", as when it is set by hand
    cardSource.set(inputs.card ? 'banner' : p.cardFrom);
    for (const s of sessions.list) if (s.status === 'connected') s.syncBanner();
    return '';
  }
}

export const profilePresets = new ProfilePresets();
