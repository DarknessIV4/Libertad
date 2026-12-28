import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';

// The soundboard's playlist: music files and folders of them on this computer. The app only keeps where they are; what a folder holds is
// read from the folder each time it is asked, so a file put into it shows up at once, and a folder that was moved or deleted is reported
// as gone (see src/lib/soundboard-library.svelte.ts).
const AUDIO = new Set(['.mp3', '.flac', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.wma', '.weba', '.webm', '.aiff', '.aif', '.mka']);
const MAX_FILES = 5000;
const MAX_DEPTH = 8;
const MAX_PATH = 4096;
const isAudio = (name: string) => AUDIO.has(path.extname(name).toLowerCase());
// The most one music file may be when it is read for playing (a long lossless album track is far under this)
const MAX_BYTES = 512 * 1024 * 1024;
const okPath = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_PATH && path.isAbsolute(v);

export interface SoundboardFile { path: string; name: string }
// A folder: the music directly in it, and the folders under it that hold music (somewhere inside them)
export interface SoundboardNode { path: string; name: string; files: SoundboardFile[]; folders: SoundboardNode[] }

// The folder and the folders under it as a tree; null when the folder is not there (or is not a folder). Folders with no music in
// them, however deep, are left out.
export async function scanFolder(root: string): Promise<SoundboardNode | null> {
  try { if (!(await fs.stat(root)).isDirectory()) return null; } catch { return null; }
  let count = 0;
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const walk = async (dir: string, depth: number): Promise<SoundboardNode> => {
    const node: SoundboardNode = { path: dir, name: path.basename(dir) || dir, files: [], folders: [] };
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return node; }
    entries.sort(byName);
    for (const e of entries) {
      if (count >= MAX_FILES) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth >= MAX_DEPTH) continue;
        const sub = await walk(full, depth + 1);
        if (sub.files.length || sub.folders.length) node.folders.push(sub);
      } else if (e.isFile() && isAudio(e.name)) {
        node.files.push({ path: full, name: path.basename(e.name, path.extname(e.name)) });
        count++;
      }
    }
    return node;
  };
  return walk(root, 0);
}

// ─── The Effects ────────────────────────────────────────────────────────────
// Sound effects are not kept where they were found: what the person adds is copied into the app's own data folder (userData/effects, which is
// the user's profile on Windows, ~/.config on Linux), so the original can be deleted and the effect stays. Files go straight into that folder
// (the Local section), and a folder goes in as a folder of its own, with the folders under it. Removing an effect deletes its copy.
const effectsRoot = () => path.join(app.getPath('userData'), 'effects');
// A path inside the effects folder (never the folder itself); null for anything else
const inEffects = (v: unknown): string | null => {
  if (!okPath(v)) return null;
  const root = effectsRoot();
  const r = path.resolve(v);
  return r.startsWith(root + path.sep) ? r : null;
};
const exists = (p: string) => fs.stat(p).then(() => true, () => false);
// `name` or, when that is taken in `dir`, "name (2)" (the extension stays last)
async function freeName(dir: string, name: string): Promise<string> {
  const ext = path.extname(name), stem = path.basename(name, ext);
  let out = name;
  for (let n = 2; await exists(path.join(dir, out)); n++) out = `${stem} (${n})${ext}`;
  return out;
}
// Copies the music files of a folder and of the folders under it (the folders that end up empty are not made); returns how many were copied
async function copyTree(src: string, dest: string, budget: { left: number }, depth: number): Promise<number> {
  let entries;
  try { entries = await fs.readdir(src, { withFileTypes: true }); } catch { return 0; }
  await fs.mkdir(dest, { recursive: true });
  let n = 0;
  for (const e of entries) {
    if (budget.left <= 0) break;
    const from = path.join(src, e.name);
    if (e.isDirectory()) {
      if (depth >= MAX_DEPTH) continue;
      n += await copyTree(from, path.join(dest, e.name), budget, depth + 1);
    } else if (e.isFile() && isAudio(e.name)) {
      try {
        if ((await fs.stat(from)).size > MAX_BYTES) continue;
        await fs.copyFile(from, path.join(dest, await freeName(dest, e.name)));
        budget.left--; n++;
      } catch { /* not readable: left out */ }
    }
  }
  if (!n) await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
  return n;
}

export function registerSoundboard(): void {
  // The person picks folders or sound files: they are copied into the app's data; how many files were added
  ipcMain.handle('effects:add', async (e, kind: unknown) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const folder = kind === 'folder';
    const opts = folder
      ? { title: 'Add a folder of effects', properties: ['openDirectory' as const, 'multiSelections' as const] }
      : { title: 'Add effects', properties: ['openFile' as const, 'multiSelections' as const], filters: [{ name: 'Sounds', extensions: [...AUDIO].map(x => x.slice(1)) }] };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths.length) return 0;
    const root = effectsRoot();
    await fs.mkdir(root, { recursive: true });
    let added = 0;
    const budget = { left: MAX_FILES };
    for (const p of r.filePaths.slice(0, 500)) {
      if (folder) added += await copyTree(p, path.join(root, await freeName(root, path.basename(p) || 'Effects')), budget, 0);
      else if (isAudio(p)) {
        try {
          if ((await fs.stat(p)).size > MAX_BYTES) continue;
          await fs.copyFile(p, path.join(root, await freeName(root, path.basename(p))));
          added++;
        } catch { /* not readable: left out */ }
      }
    }
    return added;
  });
  // What the app holds as effects now: the files in the folder itself (Local) and the folders (each a section), as a tree
  ipcMain.handle('effects:list', async () => {
    const root = effectsRoot();
    await fs.mkdir(root, { recursive: true }).catch(() => {});
    return (await scanFolder(root)) ?? { path: root, name: 'effects', files: [], folders: [] };
  });
  ipcMain.handle('effects:read', async (_e, file: unknown) => {
    const p = inEffects(file);
    if (!p || !isAudio(p)) throw new Error('Not a sound file');
    const st = await fs.stat(p);
    if (!st.isFile()) throw new Error('Not a file');
    if (st.size > MAX_BYTES) throw new Error('This file is too large to play');
    return new Uint8Array(await fs.readFile(p));
  });
  // Deletes an effect, or a whole folder of them, from the app's data (and the folders it leaves empty)
  ipcMain.handle('effects:remove', async (_e, target: unknown) => {
    const p = inEffects(target);
    if (!p) return;
    await fs.rm(p, { recursive: true, force: true });
    const root = effectsRoot();
    for (let dir = path.dirname(p); dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
      try { await fs.rmdir(dir); } catch { break; }
    }
  });

  // The person picks a folder or music files: the paths and names, or null when cancelled
  ipcMain.handle('soundboard:pick', async (e, kind: unknown) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const folder = kind === 'folder';
    const opts = folder
      ? { title: 'Add a music folder', properties: ['openDirectory' as const] }
      : { title: 'Add music', properties: ['openFile' as const, 'multiSelections' as const], filters: [{ name: 'Music', extensions: [...AUDIO].map(x => x.slice(1)) }] };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths.slice(0, 500).map(p => ({ path: p, name: folder ? path.basename(p) || p : path.basename(p, path.extname(p)) }));
  });
  // What is in each folder now (null for one that is gone), and which of these single files are still there
  ipcMain.handle('soundboard:scan', async (_e, folders: unknown) => {
    const list = Array.isArray(folders) ? folders.filter(okPath).slice(0, 200) : [];
    return Promise.all(list.map(async p => ({ path: p, tree: await scanFolder(p) })));
  });
  // The bytes of one music file, for the page to play (the page may not open a file:// address). Only music files, and only whole files that are not huge.
  ipcMain.handle('soundboard:read', async (_e, file: unknown) => {
    if (!okPath(file) || !isAudio(file)) throw new Error('Not a music file');
    const st = await fs.stat(file);
    if (!st.isFile()) throw new Error('Not a file');
    if (st.size > MAX_BYTES) throw new Error('This file is too large to play');
    return new Uint8Array(await fs.readFile(file));
  });
  // The tags of music files (title, artist, album), read from the start of each file only (no pictures, no length), a few files at a time
  ipcMain.handle('soundboard:meta', async (_e, files: unknown) => {
    const list = Array.isArray(files) ? files.filter(okPath).filter(isAudio).slice(0, 200) : [];
    const { parseFile } = await import('music-metadata');
    const out: { path: string; title?: string; artist?: string; album?: string; albumArtist?: string; genre?: string; year?: string }[] = new Array(list.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < list.length; i = next++) {
        const p = list[i];
        try {
          const c = (await parseFile(p, { duration: false, skipCovers: true, skipPostHeaders: true })).common;
          out[i] = { path: p, title: c.title, artist: c.artist, album: c.album, albumArtist: c.albumartist, genre: c.genre?.[0], year: c.year ? String(c.year) : undefined };
        } catch { out[i] = { path: p }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
    return out;
  });
  ipcMain.handle('soundboard:exist', async (_e, files: unknown) => {
    const list = Array.isArray(files) ? files.filter(okPath).slice(0, 5000) : [];
    return Promise.all(list.map(async p => ({ path: p, exists: await fs.stat(p).then(s => s.isFile(), () => false) })));
  });
}
