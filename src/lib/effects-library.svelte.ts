// The Effects tab's sounds, as the app holds them (see effects-source.ts): they were copied into the app when added, so there is no "not found" and
// nothing to look at on the disk again and again. A folder that was added is a section named after it (the folders under it are sections inside it),
// and the single files are the Local section. Removing a section or a sound deletes it from the app.
import { effectsApi } from './effects-source.ts';
import { soundboard } from './soundboard.svelte.ts';
import { load, save } from './storage.ts';
import type { SoundboardNode } from './native.ts';

const KEY = 'libertad.effects.collapsed';

export interface EffectSound { path: string; name: string }
export interface EffectSection {
  id: string;
  // The folder in the app's data ('' for Local), which is what removing it deletes
  path: string;
  kind: 'local' | 'folder';
  name: string;
  sounds: EffectSound[];
  sections: EffectSection[];
  // The sounds in it and in everything under it
  total: number;
}

const section = (n: SoundboardNode): EffectSection => {
  const sections = n.folders.map(section);
  return { id: `folder:${n.path}`, path: n.path, kind: 'folder', name: n.name, sounds: n.files.map(f => ({ path: f.path, name: f.name })), sections, total: n.files.length + sections.reduce((t, x) => t + x.total, 0) };
};

class EffectsLibrary {
  readonly supported = !!effectsApi;
  // Folders can be added (the desktop app); the phone takes sound files only
  readonly folders = !!effectsApi?.folders;
  sections = $state<EffectSection[]>([]);
  loaded = $state(false);
  private collapsed = $state<string[]>((() => { const v = load<unknown>(KEY, []); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; })());
  private busy = false;

  async refresh(): Promise<void> {
    const api = effectsApi;
    if (!api || this.busy) return;
    this.busy = true;
    try {
      const root = await api.list();
      const next = root.folders.map(section);
      if (root.files.length) next.push({ id: 'local', path: '', kind: 'local', name: 'Local', sounds: root.files.map(f => ({ path: f.path, name: f.name })), sections: [], total: root.files.length });
      if (JSON.stringify(next) !== JSON.stringify(this.sections)) this.sections = next;
      this.loaded = true;
    } catch { /* what was shown stays */ }
    finally { this.busy = false; }
  }

  // Asks for a folder or for sound files and copies them into the app; how many were added
  async add(kind: 'folder' | 'file'): Promise<number> {
    const added = await effectsApi?.add(kind).catch(() => 0) ?? 0;
    if (added) await this.refresh();
    return added;
  }

  // Deletes one sound from the app
  async removeSound(s: EffectSound): Promise<void> {
    soundboard.dropEffect(s.path);
    await effectsApi?.remove(s.path).catch(() => {});
    await this.refresh();
  }
  // Deletes a folder of sounds (with the folders under it), or all of Local, from the app
  async removeSection(sec: EffectSection): Promise<void> {
    const gone = (x: EffectSection): string[] => [...x.sounds.map(s => s.path), ...x.sections.flatMap(gone)];
    for (const p of gone(sec)) soundboard.dropEffect(p);
    if (sec.kind === 'local') for (const s of sec.sounds) await effectsApi?.remove(s.path).catch(() => {});
    else await effectsApi?.remove(sec.path).catch(() => {});
    this.collapsed = this.collapsed.filter(id => id !== sec.id);
    save(KEY, this.collapsed);
    await this.refresh();
  }

  isCollapsed(id: string): boolean { return this.collapsed.includes(id); }
  toggle(id: string): void {
    this.collapsed = this.isCollapsed(id) ? this.collapsed.filter(x => x !== id) : [...this.collapsed, id];
    save(KEY, this.collapsed);
  }
}

export const effects = new EffectsLibrary();
