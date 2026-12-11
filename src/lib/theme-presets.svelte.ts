import { store, normalizeTheme, type Settings, type ThemeId } from './settings.svelte.ts';
import { customBg, SLOTS, type Slot } from './custom-bg.svelte.ts';
import { cleanColors, isHex, type CustomColors } from './theme.ts';
import { getBlob, putBlob, deleteBlob } from './blobstore.ts';
import { loadList, save } from './storage.ts';
import type { Crop } from './image-edit.ts';
import { cleanPresetName, defaultPresetName, newPresetId } from './presets.ts';

// Theme presets (Settings > Appearance): the color scheme, its colors, the backgrounds, the see-through
// settings and the rounded edges under a name, to bring back later in one step. Kept on this computer only.
// The list is small and lives in localStorage; the pictures, GIFs and videos of the backgrounds are copied into
// IndexedDB under the preset's own id (the files the app is showing now stay where they are).

const KEY = 'libertad.themePresets';
const ALL: Slot[] = [...SLOTS, 'home'];
const presetKey = (id: string, slot: Slot) => `theme-preset-${id}-${slot}`;
// Where custom-bg.svelte.ts keeps the file a slot shows now
const liveKey = (slot: Slot) => `custom-bg-${slot}`;

// The see-through settings that are numbers, with their top value (the same limits Settings keeps)
const GLASS = [
  ['windowTransparency', 100], ['windowDarkness', 95], ['windowBlurPx', 40],
  ['buttonTransparency', 100], ['buttonDarkness', 95], ['buttonBlurPx', 40],
  ['panelTransparency', 100], ['panelDarkness', 95], ['panelBlurPx', 40]
] as const;
type GlassKey = typeof GLASS[number][0];

// A background file of a preset, as an address the previews can draw (see ThemePresetCard.svelte; the caller revokes it)
export interface PresetMediaItem { url: string; kind: 'image' | 'video'; size: number }
export type PresetMedia = Partial<Record<Slot, PresetMediaItem>>;

export interface PresetBg { kind: 'image' | 'video'; mime: string; darkness: number; blur: number; crop: Crop | null }
export interface ThemePreset {
  id: string;
  name: string;
  savedAt: number;
  theme: ThemeId;
  // Only a preset made on the custom scheme has its colors (a built-in scheme brings its own)
  custom: { colors: CustomColors; panelColors: Settings['panelColors'] } | null;
  rounded: boolean;
  roundness: number;
  glassSync: boolean;
  glass: Record<GlassKey, number>;
  bgs: Partial<Record<Slot, PresetBg>>;
  homeColor: string | null;
}

const num = (v: unknown, max: number, d = 0) => Math.min(max, Math.max(0, Math.round(Number(v)) || d));

function cleanCrop(c: unknown): Crop | null {
  const o = c as Partial<Crop> | null | undefined;
  if (!o || ![o.x, o.y, o.w, o.h].every(n => typeof n === 'number' && Number.isFinite(n))) return null;
  const { x, y, w, h } = o as Crop;
  return x < 0 || y < 0 || w < 0.01 || h < 0.01 || x + w > 1.0001 || y + h > 1.0001 ? null : { x, y, w, h };
}

function cleanPanelColors(raw: unknown): Settings['panelColors'] {
  const out: Settings['panelColors'] = {};
  if (raw && typeof raw === 'object') for (const k of ['left', 'middle', 'right'] as const) {
    const v = (raw as Record<string, unknown>)[k];
    if (isHex(v)) out[k] = v.toLowerCase();
  }
  return out;
}

// What was kept, checked: anything that is not valid is left out, a list entry without an id or a name is dropped
function clean(raw: unknown): ThemePreset | null {
  const r = raw as Partial<ThemePreset> | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) return null;
  const name = cleanPresetName(r.name);
  if (!name) return null;
  const glass = {} as Record<GlassKey, number>;
  for (const [k, max] of GLASS) glass[k] = num(r.glass?.[k], max);
  const bgs: ThemePreset['bgs'] = {};
  for (const s of ALL) {
    const b = r.bgs?.[s];
    if (b && (b.kind === 'image' || b.kind === 'video') && typeof b.mime === 'string' && b.mime) {
      bgs[s] = { kind: b.kind, mime: b.mime, darkness: num(b.darkness, 95), blur: num(b.blur, 40), crop: cleanCrop(b.crop) };
    }
  }
  return {
    id: r.id, name, savedAt: Number(r.savedAt) || 0,
    theme: normalizeTheme(r.theme),
    custom: r.custom ? { colors: cleanColors(r.custom.colors), panelColors: cleanPanelColors(r.custom.panelColors) } : null,
    rounded: !!r.rounded, roundness: num(r.roundness, 200, 50),
    glassSync: !!r.glassSync, glass, bgs,
    homeColor: isHex(r.homeColor) ? r.homeColor.toLowerCase() : null
  };
}

type Snapshot = Omit<ThemePreset, 'id' | 'name' | 'savedAt'>;

class ThemePresets {
  list = $state<ThemePreset[]>(loadList<unknown>(KEY).map(clean).filter((p): p is ThemePreset => !!p));

  private persist(): void { save(KEY, $state.snapshot(this.list)); }

  get(id: string): ThemePreset | undefined { return this.list.find(p => p.id === id); }
  suggestName(): string { return defaultPresetName(this.list.map(p => p.name)); }

  private async dropFiles(id: string): Promise<void> {
    for (const s of ALL) await deleteBlob(presetKey(id, s)).catch(() => {});
  }

  // Everything the app looks like now. The background files are copied under `id`. Returns what went wrong, or ''.
  private async snapshot(id: string): Promise<{ data: Snapshot | null; error: string }> {
    await customBg.loaded;
    const s = $state.snapshot(store.settings);
    const bgs: ThemePreset['bgs'] = {};
    try {
      for (const slot of ALL) {
        const e = customBg.slots[slot];
        if (e.kind === 'none') continue;
        const blob = await getBlob(liveKey(slot));
        if (!blob || !blob.type) continue;
        await putBlob(presetKey(id, slot), blob);
        bgs[slot] = { kind: e.kind, mime: blob.type, darkness: e.darkness, blur: e.blur, crop: e.crop ? { ...e.crop } : null };
      }
    } catch {
      await this.dropFiles(id);
      return { data: null, error: 'This computer could not keep the background files.' };
    }
    const glass = {} as Record<GlassKey, number>;
    for (const [k, max] of GLASS) glass[k] = num(s[k], max);
    return {
      error: '',
      data: {
        theme: normalizeTheme(s.theme),
        custom: s.theme === 'custom' ? { colors: cleanColors(s.customColors), panelColors: cleanPanelColors(s.panelColors) } : null,
        rounded: !!s.rounded, roundness: num(s.roundness, 200, 50),
        glassSync: !!s.glassSync, glass, bgs,
        homeColor: customBg.homeColor
      }
    };
  }

  // Saves what the app looks like now under a name. Returns what went wrong, or ''.
  async add(name: string): Promise<string> {
    const id = newPresetId();
    const { data, error } = await this.snapshot(id);
    if (!data) return error;
    this.list.push({ id, name: cleanPresetName(name) || this.suggestName(), savedAt: Date.now(), ...data });
    this.persist();
    return '';
  }

  // Replaces what a preset holds with what the app looks like now (it keeps its name and its place in the list).
  // The new files are kept first: if that fails, the preset is as it was.
  async update(id: string): Promise<string> {
    const old = this.get(id);
    if (!old) return 'This preset is gone.';
    const fresh = newPresetId();
    const { data, error } = await this.snapshot(fresh);
    if (!data) return error;
    const i = this.list.findIndex(p => p.id === id);
    if (i < 0) { await this.dropFiles(fresh); return 'This preset is gone.'; }
    this.list[i] = { ...data, id: fresh, name: old.name, savedAt: Date.now() };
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

  // The background files of a preset for showing in its previews; `revokeMedia` gives the addresses back
  async media(id: string): Promise<PresetMedia> {
    const p = this.get(id);
    const out: PresetMedia = {};
    if (!p) return out;
    for (const slot of ALL) {
      const b = p.bgs[slot];
      if (!b) continue;
      const blob = await getBlob(presetKey(id, slot)).catch(() => undefined);
      if (blob) out[slot] = { url: URL.createObjectURL(blob), kind: b.kind, size: blob.size };
    }
    return out;
  }
  revokeMedia(m: PresetMedia): void {
    for (const v of Object.values(m)) if (v) URL.revokeObjectURL(v.url);
  }

  // Puts a preset's look on the app. Returns what went wrong (a background that could not be put back), or ''.
  async apply(id: string): Promise<string> {
    const p = this.get(id);
    if (!p) return 'This preset is gone.';
    await customBg.loaded;
    // The files first: nothing is changed when one of them cannot be read
    const blobs: Partial<Record<Slot, Blob>> = {};
    for (const slot of ALL) {
      if (!p.bgs[slot]) continue;
      const blob = await getBlob(presetKey(id, slot)).catch(() => undefined);
      if (!blob) return 'A background file of this preset is missing, so it was not applied. Update the preset to save it again.';
      blobs[slot] = blob;
    }

    const s = store.settings;
    s.theme = p.theme;
    if (p.custom) {
      s.customColors = { ...p.custom.colors };
      s.panelColors = { ...p.custom.panelColors };
    }
    s.rounded = p.rounded;
    s.roundness = p.roundness;
    s.glassSync = p.glassSync;
    for (const [k] of GLASS) s[k] = p.glass[k];
    store.saveSettings();

    let problem = '';
    for (const slot of ALL) {
      const b = p.bgs[slot], blob = blobs[slot];
      if (!b || !blob) { await customBg.clear(slot); continue; }
      const error = await customBg.setFile(slot, new File([blob], `preset-${slot}`, { type: b.mime }), b.crop);
      if (error) { problem = error; await customBg.clear(slot); continue; }
      customBg.setDarkness(slot, b.darkness);
      customBg.setBlur(slot, b.blur);
    }
    customBg.setHomeColor(p.homeColor);
    return problem;
  }
}

export const themePresets = new ThemePresets();
