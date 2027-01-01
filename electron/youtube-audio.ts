// The audio of a YouTube video, for the soundboard's playlist. The watch-together player is YouTube's own embed, whose sound can not be taken out
// of its frame, so the audio is fetched as a file with yt-dlp (kept up to date by the app) and handed to the window as bytes, to play like any music file.
//
//   - a yt-dlp the person already has on the PATH is used; else the app downloads the official single-file build once into its data folder
//     (userData/bin) and keeps it there, updating it itself when YouTube has changed and a fetch fails
//   - one video at a time: asking for another stops the one still being fetched
//   - the file is fetched into a private temp folder, then kept in the app's data folder (userData/youtube-audio, named "<title> [<video id>].<ext>"):
//     a video that was fetched once plays from there next time, shows in the playlist's Youtube section, and is deleted from there by the person
//   - that folder has a size limit (1024 MB unless changed in Settings > Add-Ons): past it, the oldest downloads are deleted
import { app, BrowserWindow, ipcMain, net, shell } from 'electron';
import { execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanLimit, overLimit, type YtLimit } from '../src/core/yt-limit.ts';

const MAX_BYTES = 150 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 180_000;
const win = process.platform === 'win32';

const binDir = () => path.join(app.getPath('userData'), 'bin');
const localBin = () => path.join(binDir(), win ? 'yt-dlp.exe' : 'yt-dlp');

// The official release file for this system (null: none is built for it)
function asset(): string | null {
  if (win) return process.arch === 'arm64' ? null : 'yt-dlp.exe';
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : process.arch === 'x64' ? 'yt-dlp_linux' : null;
  return null;
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

// ─── The downloaded music ───────────────────────────────────────────────────
// Every video fetched is kept in userData/youtube-audio as "<title> [<id>].<ext>": the id at the end is how a file is known again (no list to keep
// in step with the folder), and the title is what the playlist shows.
const AUDIO_EXT = new Set(['webm', 'm4a', 'opus', 'ogg', 'oga', 'mp3', 'aac', 'flac', 'wav', 'weba', 'mka']);
const libDir = () => path.join(app.getPath('userData'), 'youtube-audio');
const SAVED = /^(.*) \[([\w-]{11})\]\.([a-z0-9]+)$/i;
// A title as a file name: nothing a file system refuses, no dots or spaces at the ends, not endless
const fileTitle = (title: string): string => {
  const t = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120).trim();
  return t || 'YouTube';
};
export interface SavedTrack { path: string; name: string; id: string }
async function listSaved(): Promise<SavedTrack[]> {
  let names: string[];
  try { names = await fs.readdir(libDir()); } catch { return []; }
  const out: SavedTrack[] = [];
  for (const f of names) {
    const m = SAVED.exec(f);
    if (m && AUDIO_EXT.has(m[3].toLowerCase())) out.push({ path: path.join(libDir(), f), name: m[1], id: m[2] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}
const savedOf = async (id: string): Promise<SavedTrack | null> => (await listSaved()).find(t => t.id === id) ?? null;
// A path that is a saved track inside the folder (never the folder itself, never anything outside it)
const inLibrary = (v: unknown): string | null => {
  if (typeof v !== 'string' || !v || v.length > 4096 || !path.isAbsolute(v)) return null;
  const r = path.resolve(v);
  return path.dirname(r) === libDir() && SAVED.test(path.basename(r)) ? r : null;
};

// ─── The size limit ─────────────────────────────────────────────────────────
const limitFile = () => path.join(app.getPath('userData'), 'youtube-audio-limit.json');
async function readLimit(): Promise<YtLimit> {
  try { return cleanLimit(JSON.parse(await fs.readFile(limitFile(), 'utf8'))); } catch { return cleanLimit(null); }
}
// The downloads with their size and when they were fetched (the file's own time)
async function sizes(): Promise<{ path: string; size: number; time: number }[]> {
  const all = await Promise.all((await listSaved()).map(t => fs.stat(t.path).then(s => ({ path: t.path, size: s.size, time: s.mtimeMs }), () => null)));
  return all.filter(f => f !== null);
}
// Deletes the oldest downloads while the folder is over the limit
async function trim(keep = ''): Promise<void> {
  const limit = await readLimit();
  if (!limit.on) return;
  for (const f of overLimit(await sizes(), limit.mb * 1024 * 1024, keep)) await fs.rm(f.path, { force: true }).catch(() => {});
}
async function storage(): Promise<YtLimit & { bytes: number; count: number }> {
  const files = await sizes();
  return { ...(await readLimit()), bytes: files.reduce((n, f) => n + f.size, 0), count: files.length };
}

function run(bin: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv; onChild?: (c: ChildProcess) => void } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise(resolve => {
    const child = execFile(bin, args, { timeout: opts.timeout ?? 30_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: opts.env ?? process.env }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0;
      resolve({ code, out: String(stdout), err: String(stderr) + (error && !stderr ? String(error.message) : '') });
    });
    opts.onChild?.(child);
  });
}

// Downloads the official build into the app's data folder (replacing the one there); `percent` is told how far it is
async function download(percent?: (pct: number) => void): Promise<void> {
  const name = asset();
  if (!name) throw new Error('YouTube audio is not available on this system.');
  const res = await net.fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${name}`);
  if (!res.ok || !res.body) throw new Error(`Could not download yt-dlp (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks: Uint8Array[] = [];
  let got = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (total) percent?.(Math.min(99, Math.floor((got / total) * 100)));
  }
  if (got < 1_000_000) throw new Error('The yt-dlp that came down is not complete.');
  await fs.mkdir(binDir(), { recursive: true });
  const tmp = `${localBin()}.part`;
  await fs.writeFile(tmp, Buffer.concat(chunks), { mode: 0o755 });
  await fs.rename(tmp, localBin());
  binPromise = null;
  percent?.(100);
}

export interface YtdlpStatus { state: 'missing' | 'app' | 'system'; version: string }
// Which yt-dlp is in use: the app's own copy, else one on the PATH, else none
async function status(): Promise<YtdlpStatus> {
  if (await exists(localBin())) {
    const r = await run(localBin(), ['--version'], { timeout: 15_000 });
    return { state: 'app', version: r.code === 0 ? r.out.trim() : '' };
  }
  const r = await run('yt-dlp', ['--version'], { timeout: 8000 });
  return r.code === 0 ? { state: 'system', version: r.out.trim() } : { state: 'missing', version: '' };
}

let binPromise: Promise<string> | null = null;
// The yt-dlp to use, fetching it when there is none
function ensureBinary(): Promise<string> {
  if (binPromise) return binPromise;
  const p = (async () => {
    if (await exists(localBin())) return localBin();
    if ((await run('yt-dlp', ['--version'], { timeout: 8000 })).code === 0) return 'yt-dlp';
    await download();
    return localBin();
  })();
  binPromise = p;
  p.catch(() => { if (binPromise === p) binPromise = null; });
  return p;
}

let current: ChildProcess | null = null;
let updatedOnce = false;

const lastLine = (text: string) => text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop()?.replace(/^ERROR:\s*/, '').slice(0, 200) ?? '';

// The audio of a video: from the app's data when it was fetched before, else fetched now and kept there. `path` is where it is kept ('' when it
// could not be kept: it still plays).
async function fetchAudio(id: string, title: string, percent?: (pct: number) => void): Promise<{ bytes: Uint8Array; ext: string; path: string }> {
  const kept = await savedOf(id);
  if (kept) {
    try { return { bytes: new Uint8Array(await fs.readFile(kept.path)), ext: path.extname(kept.path).slice(1).toLowerCase(), path: kept.path }; }
    catch { /* gone or unreadable: fetched again */ }
  }
  const bin = await ensureBinary();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'libertad-yt-'));
  try {
    const base = [
      '-f', 'bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio',
      '--no-playlist', '--no-warnings', '--no-part',
      // One line for each step of the download, read for the progress bar
      '--progress', '--newline', '--progress-template', 'download:PROGRESS %(progress._percent_str)s', '--no-mtime', '--no-cache-dir',
      '--max-filesize', `${MAX_BYTES}`, '--socket-timeout', '20',
      '-o', path.join(dir, 'audio.%(ext)s'),
      `https://www.youtube.com/watch?v=${id}`
    ];
    // YouTube's checks need a JavaScript runtime: this app's own (Electron run as plain Node) serves
    const withRuntime = ['--js-runtimes', `node:${process.execPath}`, ...base];
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    const attempt = async (args: string[]) => {
      current?.kill();
      return run(bin, args, { timeout: FETCH_TIMEOUT_MS, env, onChild: c => {
        current = c;
        // A line can arrive in two pieces: the unfinished end waits for the next one
        let rest = '', last = -1;
        c.stdout?.on('data', chunk => {
          const lines = (rest + String(chunk)).split(/[\r\n]+/);
          rest = lines.pop() ?? '';
          for (const line of lines) {
            const m = /^PROGRESS\s+([\d.]+)%/.exec(line);
            const pct = m ? Math.min(100, Math.floor(Number(m[1]))) : last;
            if (pct !== last) { last = pct; percent?.(pct); }
          }
        });
      } });
    };
    let r = await attempt(withRuntime);
    // A yt-dlp too old to know that option
    if (r.code !== 0 && /no such option|unrecognized arguments|--js-runtimes/i.test(r.err)) r = await attempt(base);
    // YouTube changed under it: the app's own copy updates itself once, then tries again
    if (r.code !== 0 && !updatedOnce && bin === localBin() && !/Video unavailable|Private video|members-only|age/i.test(r.err)) {
      updatedOnce = true;
      await run(bin, ['-U'], { timeout: 90_000 });
      r = await attempt(withRuntime);
    }
    if (r.code !== 0) throw new Error(lastLine(r.err) || 'Could not get the audio of this video.');
    const file = (await fs.readdir(dir)).find(f => f.startsWith('audio.'));
    if (!file) throw new Error('Could not get the audio of this video.');
    const full = path.join(dir, file);
    if ((await fs.stat(full)).size > MAX_BYTES) throw new Error('This video is too long to play.');
    const bytes = new Uint8Array(await fs.readFile(full));
    let ext = path.extname(file).slice(1).toLowerCase();
    if (ext === 'mp4') ext = 'm4a';
    // Kept in the app's data (written whole under another name first, so a half-written file is never taken for a track)
    let saved = '';
    if (AUDIO_EXT.has(ext)) {
      try {
        await fs.mkdir(libDir(), { recursive: true });
        const target = path.join(libDir(), `${fileTitle(title)} [${id}].${ext}`);
        await fs.writeFile(`${target}.part`, bytes);
        await fs.rename(`${target}.part`, target);
        saved = target;
        await trim(target);
      } catch { /* the folder can not be written: the sound still plays */ }
    }
    return { bytes, ext, path: saved };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const tell = (pct: number) => { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('youtube:ytdlpProgress', pct); };
let working = false;

export function registerYoutubeAudio(): void {
  ipcMain.handle('youtube:ytdlpStatus', () => status());
  ipcMain.handle('youtube:ytdlpDownload', async () => {
    if (working) throw new Error('Already busy with yt-dlp.');
    working = true;
    try { await download(tell); return await status(); } finally { working = false; }
  });
  // Looks at the latest release; the app's own copy is replaced when a newer one is out (a copy on the PATH belongs to the system)
  ipcMain.handle('youtube:ytdlpCheck', async () => {
    if (working) throw new Error('Already busy with yt-dlp.');
    working = true;
    try {
      const before = await status();
      if (before.state !== 'app') return { status: before, result: 'unavailable' as const, latest: '' };
      const res = await net.fetch('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', { headers: { 'User-Agent': 'Libertad', Accept: 'application/vnd.github+json' } });
      if (!res.ok) throw new Error(`Could not look for updates (${res.status}).`);
      const latest = String(((await res.json()) as { tag_name?: unknown }).tag_name ?? '').trim();
      if (!latest) throw new Error('Could not tell what the latest version is.');
      if (!before.version || before.version < latest) {
        await download(tell);
        return { status: await status(), result: 'updated' as const, latest };
      }
      return { status: before, result: 'current' as const, latest };
    } finally { working = false; }
  });
  // Takes out the app's own copy (one on the PATH is not the app's to remove); what was downloaded as music stays
  ipcMain.handle('youtube:ytdlpRemove', async () => {
    if (working) throw new Error('Already busy with yt-dlp.');
    if (current && current.exitCode === null && current.signalCode === null) throw new Error('A video is being fetched. Try again when it is done.');
    working = true;
    try {
      try {
        await fs.rm(localBin(), { force: true });
        await fs.rm(`${localBin()}.part`, { force: true });
      } catch (e) { throw new Error(`Could not remove yt-dlp: ${(e as Error).message}`); }
      binPromise = null;
      updatedOnce = false;
      return await status();
    } finally { working = false; }
  });
  ipcMain.handle('youtube:audio', async (e, id: unknown, title: unknown) => {
    if (typeof id !== 'string' || !/^[\w-]{11}$/.test(id)) throw new Error('Not a YouTube video.');
    return fetchAudio(id, typeof title === 'string' ? title.slice(0, 500) : '', pct => {
      if (!e.sender.isDestroyed()) e.sender.send('youtube:audioProgress', id, pct);
    });
  });
  ipcMain.handle('youtube:storage', () => storage());
  // A new limit applies at once
  ipcMain.handle('youtube:setLimit', async (_e, on: unknown, mb: unknown) => {
    await fs.writeFile(limitFile(), JSON.stringify(cleanLimit({ on, mb })));
    await trim();
    return storage();
  });
  // The music kept so far, for the playlist's Youtube section
  ipcMain.handle('youtube:libraryList', () => listSaved());
  // Deletes one track from the app's data
  ipcMain.handle('youtube:libraryRemove', async (_e, file: unknown) => {
    const p = inLibrary(file);
    if (!p) throw new Error('Not a downloaded track.');
    await fs.rm(p, { force: true });
  });
  // Shows the folder the music is kept in (made first, so it opens even before the first download)
  ipcMain.handle('youtube:libraryOpen', async () => {
    const dir = libDir();
    await fs.mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return dir;
  });
}
