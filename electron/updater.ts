// Updates from the latest release of the updates provider chosen in Settings > Add-Ons (the GitHub release page of
// DarknessIV4/Libertad unless it was changed; see src/core/addons.ts for which links work).
//  - AppImage: the new AppImage is downloaded next to the running one and replaces it, in the same
//    place, then Libertad starts again from it.
//  - Windows: the release's installer (.exe) is downloaded and opened, so the user can reinstall.
//  - Anything else (deb, tar.gz, macOS, a development run): only reports the new version and opens the release page.
// No electron-updater: it needs latest.yml files that a hand-made release does not have.
import { app, shell, type BrowserWindow } from 'electron';
import { promises as fs, createWriteStream, createReadStream, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { resolveUpdateSource } from '../src/core/addons.ts';

export interface UpdateInfo {
  available: boolean;
  current: string;
  latest: string;
  // 'appimage' and 'windows' can be installed from here; 'manual' means the release page
  kind: 'appimage' | 'windows' | 'manual';
  page: string;
  size: number;
  // The release's title and description (as on the release page), for the Changelog button of the update popup
  name?: string;
  body?: string;
}
interface Asset { name: string; size: number; browser_download_url: string; digest?: string }
// The SHA-256 GitHub shows for every release file is what decides: an update is offered when the
// release's file differs from the one in use, even if the version number is the same.
//  - AppImage: the running file is hashed.
//  - Windows: the installer's hash is remembered in system.json when it is fetched (the installed
//    program is not that file, so it cannot be hashed).
const systemFile = () => path.join(app.getPath('userData'), 'system.json');
const readSystem = (): Record<string, unknown> => { try { return JSON.parse(readFileSync(systemFile(), 'utf8')); } catch { return {}; } };
const rememberDigest = (hex: string) => fs.writeFile(systemFile(), JSON.stringify({ ...readSystem(), updateDigest: hex }));
// Kept in system.json so the check at start-up, before the window is there, knows it. '' is the default.
export const setUpdateSource = (link: string) => fs.writeFile(systemFile(), JSON.stringify({ ...readSystem(), updateSource: link }));
function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', c => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}
async function localDigest(): Promise<string> {
  try {
    if (process.platform === 'linux' && process.env.APPIMAGE) return await hashFile(process.env.APPIMAGE);
    if (process.platform === 'win32') return String(readSystem().updateDigest ?? '');
  } catch { /* unreadable: fall back to the version */ }
  return '';
}

let found: (UpdateInfo & { asset: Asset | null }) | null = null;
let busy = false;

const parts = (v: string) => v.replace(/^v/i, '').split(/[-+]/)[0].split('.').map(n => parseInt(n, 10) || 0);
export function isNewer(latest: string, current: string): boolean {
  const a = parts(latest), b = parts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

export function pickAsset(assets: Asset[], platform: string, appImage: boolean): Asset | null {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const rank = (a: Asset) => (a.name.toLowerCase().includes(arch) ? 0 : 1);
  const list = assets.filter(a => !/\.blockmap$|\.yml$|\.sha/i.test(a.name));
  if (platform === 'linux' && appImage) return list.filter(a => /\.AppImage$/i.test(a.name)).sort((a, b) => rank(a) - rank(b))[0] ?? null;
  if (platform === 'win32') return list.filter(a => /\.exe$/i.test(a.name) && !/uninstall/i.test(a.name)).sort((a, b) => rank(a) - rank(b))[0] ?? null;
  return null;
}

export async function checkForUpdate(): Promise<UpdateInfo> {
  const source = resolveUpdateSource(readSystem().updateSource);
  if (!source) throw new Error('the updates provider link in Settings > Add-Ons is not a usable link');
  const host = new URL(source).hostname;
  const res = await fetch(source, {
    headers: { 'User-Agent': 'Libertad-updater', Accept: 'application/vnd.github+json, application/json' },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(res.status === 404 ? `no release found at ${host} yet` : `${host} answered ${res.status}`);
  const rel = await res.json() as { tag_name: string; name?: string; body?: string; html_url: string; assets: Asset[] };
  const current = app.getVersion();
  const latest = String(rel.tag_name).replace(/^v/i, '');
  const asset = pickAsset(rel.assets ?? [], process.platform, !!process.env.APPIMAGE);
  const kind = asset ? (process.platform === 'win32' ? 'windows' : 'appimage') : 'manual';
  const remote = asset?.digest?.startsWith('sha256:') ? asset.digest.slice(7).toLowerCase() : '';
  const local = remote ? await localDigest() : '';
  const differs = !!remote && !!local && remote !== local;
  found = { available: isNewer(latest, current) || (differs && !isNewer(current, latest)), current, latest, kind, page: rel.html_url, size: asset?.size ?? 0, name: String(rel.name || `Libertad ${latest}`), body: String(rel.body ?? ''), asset };
  const { asset: _a, ...info } = found;
  return info;
}

// What the release of the version in use says (its title and description, as on the release page), for the Announcements tab
// after an update. null when it cannot be found or reached; the page then tries again at the next start.
export interface ReleaseNotes { version: string; name: string; body: string; page: string }
export async function currentReleaseNotes(): Promise<ReleaseNotes | null> {
  const source = resolveUpdateSource(readSystem().updateSource);
  if (!source) return null;
  const version = app.getVersion();
  const base = source.replace(/\/releases\/latest$/, '');
  const urls = base !== source ? [`${base}/releases/tags/v${version}`, `${base}/releases/tags/${version}`, source] : [source];
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Libertad-updater', Accept: 'application/vnd.github+json, application/json' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const rel = await res.json() as { tag_name?: string; name?: string; body?: string; html_url?: string };
      // Only the release of this very version (the latest one may already be a newer one)
      if (String(rel.tag_name ?? '').replace(/^v/i, '') !== version) continue;
      return { version, name: String(rel.name || `Libertad ${version}`), body: String(rel.body ?? ''), page: String(rel.html_url ?? '') };
    } catch { /* try the next address */ }
  }
  return null;
}

async function download(asset: Asset, to: string, progress: (done: number, total: number) => void): Promise<void> {
  const res = await fetch(asset.browser_download_url, { headers: { 'User-Agent': 'Libertad-updater' } });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
  const total = asset.size || Number(res.headers.get('content-length')) || 0;
  const hash = createHash('sha256');
  const out = createWriteStream(to);
  let done = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise<void>(r => out.once('drain', () => r()));
      done += chunk.length;
      progress(done, total);
    }
    await new Promise<void>((resolve, reject) => { out.once('error', reject); out.end(resolve); });
  } catch (e) { out.destroy(); await fs.rm(to, { force: true }); throw e; }
  if (total && done !== total) { await fs.rm(to, { force: true }); throw new Error('the download was cut off'); }
  const want = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7) : '';
  if (want && hash.digest('hex') !== want) { await fs.rm(to, { force: true }); throw new Error('the download does not match its checksum'); }
}

// Downloads the update found by checkForUpdate and installs it. Resolves when the app is about to exit.
export async function installUpdate(progress: (done: number, total: number) => void): Promise<void> {
  if (!found?.available) throw new Error('no update to install');
  await installAsset(found.asset, found.page, progress);
}

// Older releases, for the Downgrade button of Settings. Only GitHub release links can be listed (the list lives next to .../releases/latest).
export interface ReleaseEntry { tag: string; version: string; name: string; body: string; date: string; prerelease: boolean; page: string; size: number; kind: 'appimage' | 'windows' | 'manual' }
function releasesBase(): string {
  const source = resolveUpdateSource(readSystem().updateSource);
  if (!source) throw new Error('the updates provider link in Settings > Add-Ons is not a usable link');
  const base = source.replace(/\/releases\/latest$/, '');
  if (base === source) throw new Error('this updates provider cannot list older versions (only GitHub release links can)');
  return base;
}
const GH_HEADERS = { 'User-Agent': 'Libertad-updater', Accept: 'application/vnd.github+json' };
export async function listReleases(): Promise<{ current: string; releases: ReleaseEntry[] }> {
  const base = releasesBase();
  const res = await fetch(`${base}/releases?per_page=50`, { headers: GH_HEADERS, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(res.status === 404 ? `no releases found at ${new URL(base).hostname} yet` : `${new URL(base).hostname} answered ${res.status}`);
  const list = await res.json() as { tag_name: string; name?: string; body?: string; html_url: string; published_at?: string; prerelease?: boolean; draft?: boolean; assets?: Asset[] }[];
  const current = app.getVersion();
  const releases: ReleaseEntry[] = [];
  for (const r of list) {
    const version = String(r.tag_name).replace(/^v/i, '');
    if (r.draft || !isNewer(current, version)) continue; // only versions older than the one in use
    const asset = pickAsset(r.assets ?? [], process.platform, !!process.env.APPIMAGE);
    const kind = asset ? (process.platform === 'win32' ? 'windows' : 'appimage') : 'manual';
    // Where the app can install by itself, a release without its file cannot be offered
    if ((process.platform === 'win32' || (process.platform === 'linux' && process.env.APPIMAGE)) && !asset) continue;
    releases.push({ tag: String(r.tag_name), version, name: String(r.name || `Libertad ${version}`), body: String(r.body ?? ''), date: String(r.published_at ?? ''), prerelease: !!r.prerelease, page: r.html_url, size: asset?.size ?? 0, kind });
  }
  return { current, releases };
}

// Downloads and installs one chosen release (the same way as an update)
export async function installVersion(tag: string, progress: (done: number, total: number) => void): Promise<void> {
  if (!/^[\w.+-]{1,64}$/.test(tag)) throw new Error('not a release name');
  const base = releasesBase();
  const res = await fetch(`${base}/releases/tags/${encodeURIComponent(tag)}`, { headers: GH_HEADERS, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`release ${tag} not found (${res.status})`);
  const rel = await res.json() as { html_url: string; assets?: Asset[] };
  await installAsset(pickAsset(rel.assets ?? [], process.platform, !!process.env.APPIMAGE), rel.html_url, progress);
}

async function installAsset(asset: Asset | null, page: string, progress: (done: number, total: number) => void): Promise<void> {
  if (busy) throw new Error('an update is already running');
  if (!app.isPackaged) throw new Error('updates install only in the packaged app');
  if (!asset) { await shell.openExternal(page); return; }
  busy = true;
  try {
    if (process.platform === 'linux' && process.env.APPIMAGE) {
      const target = process.env.APPIMAGE;
      const tmp = `${target}.update`;
      try { await fs.access(path.dirname(target), (await import('node:fs')).constants.W_OK); }
      catch { throw new Error(`no permission to write in ${path.dirname(target)}`); }
      await download(asset, tmp, progress);
      await fs.chmod(tmp, 0o755);
      // Renaming over the running file is fine on Linux: the old copy stays mounted until it exits
      await fs.rename(tmp, target);
      if (asset.digest?.startsWith('sha256:')) await rememberDigest(asset.digest.slice(7).toLowerCase()).catch(() => {});
      spawn('sh', ['-c', 'sleep 1; exec "$0"', target], { detached: true, stdio: 'ignore' }).unref();
      app.exit(0);
    } else if (process.platform === 'win32') {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'libertad-update-'));
      const file = path.join(dir, asset.name);
      await download(asset, file, progress);
      if (asset.digest?.startsWith('sha256:')) await rememberDigest(asset.digest.slice(7).toLowerCase()).catch(() => {});
      // Opened normally, so the installer's own wizard asks and reinstalls
      spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
      setTimeout(() => app.exit(0), 800);
    } else {
      await shell.openExternal(page);
    }
  } finally { busy = false; }
}

// At start-up: check, and tell the window, which asks (UpdateDialog.svelte, in the app's own look) before
// anything is fetched. The window answers through update:install, and shows the progress it is sent.
export async function checkOnStartup(win: () => BrowserWindow | null, _progress: (done: number, total: number) => void): Promise<void> {
  if (!app.isPackaged) return;
  let info: UpdateInfo;
  try { info = await checkForUpdate(); } catch { return; }
  if (!info.available) return;
  const w = win();
  if (!w || w.isDestroyed()) return;
  // The old popup showed even with the window hidden in the tray, so the window is shown for the question
  if (!w.isVisible()) w.show();
  const send = () => { if (!w.isDestroyed()) w.webContents.send('update:available', info); };
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send); else send();
}
