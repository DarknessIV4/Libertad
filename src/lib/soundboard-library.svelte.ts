// The soundboard's playlist, kept like a music player keeps its library: only where the music is is saved (a folder, or single files), never
// a list of what the folder holds. The sections shown are read from the disk again and again while the menu is open, so a file put into a
// folder is there at once, and a folder that was moved or deleted shows as missing (and is fine again if it comes back to the same place).
import type { SoundboardNode } from './native.ts';
import { soundboardApi } from './soundboard-source.ts';
import { youtubeLibrary } from './youtube-audio.ts';
import { load, save } from './storage.ts';

const KEY = 'libertad.soundboard.library';
const EFFECTS_KEY = 'libertad.soundboard.effects';

// youtube: a video downloaded from YouTube, kept in the app's data (it can be deleted from the playlist, which deletes the file)
export interface SoundboardSong { path: string; name: string; missing?: boolean; youtube?: boolean }
export interface SoundboardSection {
  // 'local' holds the single music files; a folder is a section of its own named after the folder
  id: string;
  // The folder (empty for Local) and the saved folder it hangs under (the folder itself for a main section)
  path: string;
  root: string;
  // 'group': a section made by the grouping chosen in the soundboard's settings (an album, an artist ...), not a place on the disk
  // 'youtube': the videos downloaded from YouTube, kept in the app's data; it is there once there is a download and gone when the last is deleted
  kind: 'local' | 'folder' | 'group' | 'youtube';
  name: string;
  // folder: false when the folder is gone (from where it was saved)
  found: boolean;
  // The music directly in it, and the folders under it (each a section inside this one, with their own)
  songs: SoundboardSong[];
  sections: SoundboardSection[];
  // The music in it and in everything under it
  total: number;
}
// A saved folder. nested false: the folders under it are not shown inside it (the ones wanted are saved as folders of their own);
// excluded: folders under it that were left out or removed
interface SavedFolder { path: string; name: string; nested?: boolean; excluded?: string[] }
// A folder just picked that has folders under it: the person chooses which of them to add (see SoundboardAddDialog)
export interface PendingFolder { path: string; name: string; folders: { path: string; name: string; total: number }[] }
// How the playlist is shown (soundboard settings): the order of the songs inside a section, grouping by what the songs' tags say instead of by
// folder, and the order of the sections (kept for each way of grouping)
export type SortKey = 'name' | 'title' | 'artist' | 'album';
export type GroupKey = 'album' | 'artist' | 'genre' | 'folder' | 'year';
export interface SoundboardView { sort: SortKey; desc: boolean; group: boolean; groupBy: GroupKey; orders: Record<string, string[]> }
const SORTS: SortKey[] = ['name', 'title', 'artist', 'album'];
const GROUPS: GroupKey[] = ['album', 'artist', 'genre', 'folder', 'year'];
const cleanView = (v: unknown): SoundboardView => {
  const x = (v && typeof v === 'object' ? v : {}) as Partial<SoundboardView>;
  const orders: Record<string, string[]> = {};
  if (x.orders && typeof x.orders === 'object') for (const [k, list] of Object.entries(x.orders)) if (Array.isArray(list)) orders[k] = list.filter((i): i is string => typeof i === 'string');
  return { sort: SORTS.includes(x.sort as SortKey) ? x.sort as SortKey : 'name', desc: x.desc === true, group: x.group === true, groupBy: GROUPS.includes(x.groupBy as GroupKey) ? x.groupBy as GroupKey : 'album', orders };
};
export interface SongTags { title?: string; artist?: string; album?: string; albumArtist?: string; genre?: string; year?: string }
const TAGS_KEY = 'libertad.soundboard.tags';
const UNSPECIFIED = 'Unspecified';
const byText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
interface Saved { folders: SavedFolder[]; files: { path: string; name: string }[]; collapsed: string[]; view: SoundboardView }

const clean = (v: unknown): { path: string; name: string }[] =>
  Array.isArray(v) ? v.filter((x): x is { path: string; name: string } => !!x && typeof x.path === 'string' && typeof x.name === 'string' && x.path.length > 0) : [];

const cleanFolders = (v: unknown): SavedFolder[] => clean(v).map((f): SavedFolder => {
  const x = f as SavedFolder;
  return { path: x.path, name: x.name, ...(x.nested === false ? { nested: false } : {}), ...(Array.isArray(x.excluded) && x.excluded.length ? { excluded: x.excluded.filter(e => typeof e === 'string') } : {}) };
});
const countOf = (n: SoundboardNode): number => n.files.length + n.folders.reduce((t, f) => t + countOf(f), 0);

const readSaved = (key: string): Saved => {
  const s = load<Partial<Saved>>(key, {});
  return { folders: cleanFolders(s.folders), files: clean(s.files), collapsed: Array.isArray(s.collapsed) ? s.collapsed.filter((x): x is string => typeof x === 'string') : [], view: cleanView(s.view) };
};

// One library of sounds kept by where they are. The playlist is one (its music); the Effects tab holds another of its own, kept apart
export class SoundboardLibrary {
  private readonly key: string;
  // Whether the songs downloaded from YouTube are a section of this library (the playlist's; the effects have none)
  private readonly withYoutube: boolean;
  private saved = $state<Saved>({ folders: [], files: [], collapsed: [], view: cleanView(null) });
  constructor(key: string, withYoutube = false) {
    this.key = key;
    this.withYoutube = withYoutube;
    this.saved = readSaved(key);
  }
  // What the last look at the disk found
  private seen = $state<Record<string, SoundboardNode | null>>({});
  private gone = $state<Set<string>>(new Set());
  // What the app's data holds of YouTube downloads (read from the folder, like the others)
  private ytSongs = $state<{ path: string; name: string }[]>([]);
  // Music was added or looked at at least once since the app started (before that the sections show what was last saved)
  loaded = $state(false);
  busy = false;
  // Folders waiting for the person to choose their subfolders, one window at a time
  pending = $state<PendingFolder[]>([]);

  readonly supported = !!soundboardApi;
  // Folders can be added (the desktop app); the phone takes music files only
  readonly folders = !!soundboardApi?.folders;

  private section(n: SoundboardNode, root: string, skip: Set<string>): SoundboardSection {
    const sections = n.folders.filter(f => !skip.has(f.path)).map(f => this.section(f, root, skip));
    return {
      id: `folder:${n.path}`, kind: 'folder', name: n.name, path: n.path, root, found: true, songs: n.files.map(s => ({ path: s.path, name: s.name })), sections,
      total: n.files.length + sections.reduce((t, x) => t + x.total, 0)
    };
  }
  // The sections as the disk has them: a section for each saved folder (with the folders under it), and Local
  private folderSections = $derived.by((): SoundboardSection[] => {
    const out: SoundboardSection[] = this.saved.folders.map(f => {
      const tree = this.seen[f.path];
      // A folder that is not there is a section with nothing in it
      if (!tree) return { id: `folder:${f.path}`, kind: 'folder', name: f.name, path: f.path, root: f.path, found: false, songs: [], sections: [], total: 0 };
      const shown = f.nested === false ? { ...tree, folders: [] } : tree;
      return { ...this.section(shown, f.path, new Set(f.excluded ?? [])), name: f.name };
    });
    if (this.saved.files.length) {
      out.push({ id: 'local', kind: 'local', name: 'Local', path: '', root: '', found: true, sections: [], total: this.saved.files.length,
        songs: this.saved.files.map(f => ({ path: f.path, name: f.name, missing: this.gone.has(f.path) })) });
    }
    if (this.ytSongs.length) {
      out.push({ id: 'youtube', kind: 'youtube', name: 'Youtube', path: '', root: '', found: true, sections: [], total: this.ytSongs.length,
        songs: this.ytSongs.map(f => ({ path: f.path, name: f.name, youtube: true })) });
    }
    return out;
  });

  get view(): SoundboardView { return this.saved.view; }
  setView(patch: Partial<Omit<SoundboardView, 'orders'>>): void {
    this.saved.view = { ...this.saved.view, ...patch };
    this.persist();
  }
  // Which way the top sections are grouped now (the order of the sections is kept for each)
  get mode(): string { return this.saved.view.group && this.saved.view.groupBy !== 'folder' ? this.saved.view.groupBy : 'folder'; }
  // The tags are needed for a sort by title, artist or album, and for any grouping by what the tags say
  get needsTags(): boolean { return this.saved.view.sort !== 'name' || this.mode !== 'folder'; }

  // The tags of the songs as far as they were read (kept between runs; a song is read once)
  tags = $state<Record<string, SongTags>>(load<Record<string, SongTags>>(TAGS_KEY, {}));
  private asked = new Set<string>(Object.keys(load<Record<string, SongTags>>(TAGS_KEY, {})));
  async loadTags(paths: string[]): Promise<void> {
    const api = soundboardApi;
    if (!api) return;
    const todo = paths.filter(p => !this.asked.has(p));
    for (const p of todo) this.asked.add(p);
    for (let i = 0; i < todo.length; i += 50) {
      try {
        const got = await api.meta(todo.slice(i, i + 50));
        const next = { ...this.tags };
        for (const g of got) next[g.path] = { title: g.title, artist: g.artist, album: g.album, albumArtist: g.albumArtist, genre: g.genre, year: g.year };
        this.tags = next;
      } catch { for (const p of todo.slice(i, i + 50)) this.asked.delete(p); }
    }
    save(TAGS_KEY, this.tags);
  }
  // Every song that is there to be played, whatever the grouping (for reading their tags)
  get allPaths(): string[] {
    const out: string[] = [];
    const walk = (sec: SoundboardSection): void => { if (!sec.found) return; for (const s of sec.songs) if (!s.missing) out.push(s.path); sec.sections.forEach(walk); };
    this.folderSections.forEach(walk);
    return out;
  }

  private sortSongs(songs: SoundboardSong[]): SoundboardSong[] {
    const { sort, desc } = this.saved.view;
    const t = this.tags;
    const key = (s: SoundboardSong): string => sort === 'title' ? (t[s.path]?.title || s.name) : sort === 'artist' ? (t[s.path]?.artist || t[s.path]?.albumArtist || '') : sort === 'album' ? (t[s.path]?.album || '') : s.name;
    return [...songs].sort((a, b) => {
      const x = key(a), y = key(b);
      // Songs without that tag go last, whichever way it is sorted
      if (!x !== !y) return x ? -1 : 1;
      return (desc ? -1 : 1) * byText(x, y) || byText(a.name, b.name);
    });
  }
  private applySort(sec: SoundboardSection): SoundboardSection {
    return { ...sec, songs: this.sortSongs(sec.songs), sections: sec.sections.map(s => this.applySort(s)) };
  }

  // The sections made by grouping every song by one of its tags; songs without it are in "Unspecified", which is last
  private grouped = $derived.by((): SoundboardSection[] => {
    const by = this.saved.view.groupBy;
    const seen = new Set<string>();
    const groups = new Map<string, SoundboardSong[]>();
    const walk = (sec: SoundboardSection): void => {
      if (!sec.found) return;
      for (const s of sec.songs) {
        if (s.missing || seen.has(s.path)) continue;
        seen.add(s.path);
        const t = this.tags[s.path];
        const v = (by === 'album' ? t?.album : by === 'artist' ? (t?.artist || t?.albumArtist) : by === 'genre' ? t?.genre : t?.year)?.trim() || '';
        (groups.get(v) ?? groups.set(v, []).get(v)!).push(s);
      }
      sec.sections.forEach(walk);
    };
    this.folderSections.forEach(walk);
    const names = [...groups.keys()].filter(Boolean).sort(byText);
    if (groups.has('')) names.push('');
    return names.map((v): SoundboardSection => ({ id: `group:${by}:${v}`, kind: 'group', name: v || UNSPECIFIED, path: '', root: '', found: true, songs: groups.get(v)!, sections: [], total: groups.get(v)!.length }));
  });

  // What the playlist shows: the sections as grouped, their songs in the sort chosen, and the sections in the order the person gave them
  // (the ones they have not placed, such as a new folder, follow in the usual order)
  sections = $derived.by((): SoundboardSection[] => {
    const base = (this.mode === 'folder' ? this.folderSections : this.grouped).map(s => this.applySort(s));
    const order = this.saved.view.orders[this.mode] ?? [];
    const rank = (id: string) => { const i = order.indexOf(id); return i < 0 ? Infinity : i; };
    return base.sort((a, b) => { const x = rank(a.id), y = rank(b.id); return x === y ? 0 : x < y ? -1 : 1; });
  });
  // Moves a top section one place up or down in the order of the current grouping
  moveSection(id: string, by: -1 | 1): void {
    const ids = this.sections.map(s => s.id);
    const i = ids.indexOf(id), j = i + by;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    this.saved.view = { ...this.saved.view, orders: { ...this.saved.view.orders, [this.mode]: ids } };
    this.persist();
  }
  resetOrder(): void {
    const { [this.mode]: _gone, ...rest } = this.saved.view.orders;
    this.saved.view = { ...this.saved.view, orders: rest };
    this.persist();
  }

  // Every song that can be played, in the order the playlist shows them (a section's own music, then the sections inside it): what Next,
  // Previous and shuffle go through. Songs that are gone, and folders that are not found, are left out.
  queue = $derived.by((): SoundboardSong[] => {
    const out: SoundboardSong[] = [];
    const seen = new Set<string>();
    const walk = (sec: SoundboardSection): void => {
      if (!sec.found) return;
      for (const s of sec.songs) if (!s.missing && !seen.has(s.path)) { seen.add(s.path); out.push(s); }
      for (const sub of sec.sections) walk(sub);
    };
    for (const sec of this.sections) walk(sec);
    return out;
  });

  isCollapsed(id: string): boolean { return this.saved.collapsed.includes(id); }
  toggle(id: string): void {
    this.saved.collapsed = this.isCollapsed(id) ? this.saved.collapsed.filter(x => x !== id) : [...this.saved.collapsed, id];
    this.persist();
  }

  private persist(): void { save(this.key, this.saved); }

  // Asks for a folder. One without folders under it is added at once; one with them first asks which of them to add (see confirm)
  async addFolder(): Promise<number> {
    const api = soundboardApi;
    const picked = await api?.pick('folder');
    if (!api || !picked) return 0;
    let added = 0;
    for (const p of picked) {
      if (this.saved.folders.some(f => f.path === p.path) || this.pending.some(x => x.path === p.path)) continue;
      const tree = (await api.scan([p.path]).catch(() => []))[0]?.tree ?? null;
      if (tree?.folders.length) {
        this.pending = [...this.pending, { path: p.path, name: p.name, folders: tree.folders.map(f => ({ path: f.path, name: f.name, total: countOf(f) })) }];
      } else {
        this.saved.folders = [...this.saved.folders, { path: p.path, name: p.name }];
        added++;
      }
    }
    if (added) { this.persist(); await this.refresh(); }
    return added;
  }

  // The answer of the window of the folder first in line: the folders under it that are wanted, and whether they are shown inside it (on) or
  // each as a section of its own beside it (off). Not given: nothing is added.
  async confirm(chosen: string[] | null, nested: boolean): Promise<void> {
    const item = this.pending[0];
    if (!item) return;
    this.pending = this.pending.slice(1);
    if (!chosen) return;
    const all = item.folders.map(f => f.path);
    const entry: SavedFolder = nested ? { path: item.path, name: item.name, ...(all.length > chosen.length ? { excluded: all.filter(p => !chosen.includes(p)) } : {}) }
      : { path: item.path, name: item.name, nested: false };
    const extra = nested ? [] : item.folders.filter(f => chosen.includes(f.path) && !this.saved.folders.some(x => x.path === f.path)).map(f => ({ path: f.path, name: f.name }));
    this.saved.folders = [...this.saved.folders, entry, ...extra];
    this.persist();
    await this.refresh();
  }

  // Takes a section out of the playlist: a folder added by itself goes, a folder inside another is left out of it from now on, and Local
  // lets go of its files. Nothing on the disk is touched.
  remove(sec: SoundboardSection): void {
    // A group made by the settings is not a place of its own, and the Youtube section is the app's own downloads (its songs are deleted one by one): nothing to take out
    if (sec.kind === 'group' || sec.kind === 'youtube') return;
    if (sec.kind === 'local') { for (const f of this.saved.files) void soundboardApi?.forget?.(f.path); this.saved.files = []; }
    else if (this.saved.folders.some(f => f.path === sec.path)) this.saved.folders = this.saved.folders.filter(f => f.path !== sec.path);
    else this.saved.folders = this.saved.folders.map(f => f.path === sec.root ? { ...f, excluded: [...(f.excluded ?? []), sec.path] } : f);
    this.saved.collapsed = this.saved.collapsed.filter(id => id !== sec.id);
    this.persist();
  }

  // Asks for music files and adds them to the Local section
  async addFiles(): Promise<number> {
    const picked = await soundboardApi?.pick('file');
    if (!picked) return 0;
    const fresh = picked.filter(p => !this.saved.files.some(f => f.path === p.path));
    if (fresh.length) {
      this.saved.files = [...this.saved.files, ...fresh];
      this.persist();
      await this.refresh();
    }
    return fresh.length;
  }

  // Reads the folder of YouTube downloads (a new download is in the Youtube section at once, a deleted file is gone from it)
  async refreshYoutube(): Promise<void> {
    const api = this.withYoutube ? youtubeLibrary : null;
    if (!api) return;
    try {
      const list = (await api.list()).map(t => ({ path: t.path, name: t.name }));
      if (JSON.stringify(list) !== JSON.stringify(this.ytSongs)) this.ytSongs = list;
    } catch { /* the folder could not be read now: what was shown stays */ }
  }
  // Deletes a downloaded song from the app's files, and from the playlist
  async deleteYoutube(song: SoundboardSong): Promise<void> {
    const api = this.withYoutube ? youtubeLibrary : null;
    if (!api || !song.youtube) return;
    try { await api.remove(song.path); } catch { /* already gone: the list below is read again */ }
    this.ytSongs = this.ytSongs.filter(s => s.path !== song.path);
    if (song.path in this.tags) {
      const { [song.path]: _gone, ...rest } = this.tags;
      this.tags = rest;
      save(TAGS_KEY, this.tags);
    }
    this.asked.delete(song.path);
    await this.refreshYoutube();
  }

  // Looks at the disk: what each folder holds now, and which single files are still there
  async refresh(): Promise<void> {
    const api = soundboardApi;
    if (!api) return;
    void this.refreshYoutube();
    if (this.busy) return;
    this.busy = true;
    try {
      const [folders, files] = await Promise.all([
        api.scan(this.saved.folders.map(f => f.path)),
        api.exist(this.saved.files.map(f => f.path))
      ]);
      const next: Record<string, SoundboardNode | null> = {};
      for (const r of folders) next[r.path] = r.tree;
      // Only touch the state when something differs, so an idle menu does not redraw
      if (JSON.stringify(next) !== JSON.stringify(this.seen)) this.seen = next;
      const missing = files.filter(f => !f.exists).map(f => f.path);
      if (missing.length !== this.gone.size || missing.some(p => !this.gone.has(p))) this.gone = new Set(missing);
      this.loaded = true;
    } catch { /* the disk could not be read now: what was shown stays */ }
    finally { this.busy = false; }
  }
}

export const soundboardLibrary = new SoundboardLibrary(KEY, true);
// The effects: short sounds played once, added from the Effects tab of the soundboard menu
export const effectsLibrary = new SoundboardLibrary(EFFECTS_KEY);
