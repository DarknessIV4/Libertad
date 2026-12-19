// App updates on Android, the same way electron/updater.ts does them on the desktop: the latest release of the updates provider
// (Settings > Add-Ons; GitHub by default) is compared with the
// installed app (version, and the SHA-256 of the file when the same version was published again), the APK of the same build as the
// installed one is downloaded (universal, arm64-v8a or armeabi-v7a), its size and SHA-256 are checked, and Android's installer opens.
// The native side is LibertadUpdatePlugin (mobile/android/templates).
import { loadPlugin } from './capacitor-plugin.ts';
import { load, save } from './storage.ts';

import { resolveUpdateSource } from '../core/addons.ts';

interface UpdatePlugin {
  info(): Promise<{ version: string; flavor: string; sha256: string }>;
  download(o: { url: string; sha256: string; size: number }): Promise<{ path: string }>;
  install(o: { path: string }): Promise<void>;
  addListener(event: 'progress', cb: (e: { done: number; total: number }) => void): Promise<{ remove(): Promise<void> }>;
}
const plugin = () => loadPlugin<UpdatePlugin>('LibertadUpdate');

export interface AndroidUpdate {
  available: boolean;
  current: string;
  latest: string;
  flavor: string;
  size: number;
  page: string;
  url: string;
  sha256: string;
  name?: string;
  body?: string;
}
interface Asset { name: string; size: number; browser_download_url: string; digest?: string }

const parts = (v: string) => v.replace(/^v/i, '').split(/[-+]/)[0].split('.').map(n => parseInt(n, 10) || 0);
function isNewer(latest: string, current: string): boolean {
  const a = parts(latest), b = parts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

// Files are named Libertad-<version>-<build type>-<universal | arm64-v8a | armeabi-v7a>.apk
function pick(assets: Asset[], flavor: string): Asset | null {
  const apks = assets.filter(a => /\.apk$/i.test(a.name));
  return apks.find(a => a.name.includes(flavor)) ?? apks.find(a => /universal/i.test(a.name)) ?? null;
}

// The installed app, without asking the updates provider (Settings > Developer)
export async function androidAppInfo(): Promise<{ version: string; flavor: string }> {
  const me = await (await plugin()).info();
  return { version: me.version, flavor: me.flavor };
}

// The title and description of the release of the installed version, for the Announcements tab after an update (null: not found or not reachable)
export async function androidReleaseNotes(): Promise<{ version: string; name: string; body: string; page: string } | null> {
  const me = await (await plugin()).info();
  const source = resolveUpdateSource(load<{ updatesUrl?: string }>('libertad.settings', {}).updatesUrl);
  if (!source) return null;
  const base = source.replace(/\/releases\/latest$/, '');
  for (const url of base !== source ? [`${base}/releases/tags/v${me.version}`, `${base}/releases/tags/${me.version}`, source] : [source]) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json, application/json' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const rel = await res.json() as { tag_name?: string; name?: string; body?: string; html_url?: string };
      if (String(rel.tag_name ?? '').replace(/^v/i, '') !== me.version) continue;
      return { version: me.version, name: String(rel.name || `Libertad ${me.version}`), body: String(rel.body ?? ''), page: String(rel.html_url ?? '') };
    } catch { /* try the next address */ }
  }
  return null;
}

export async function checkAndroidUpdate(): Promise<AndroidUpdate> {
  const me = await (await plugin()).info();
  const source = resolveUpdateSource(load<{ updatesUrl?: string }>('libertad.settings', {}).updatesUrl);
  if (!source) throw new Error('the updates provider link in Settings > Add-Ons is not a usable link');
  const host = new URL(source).hostname;
  const res = await fetch(source, { headers: { Accept: 'application/vnd.github+json, application/json' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(res.status === 404 ? `no release found at ${host} yet` : `${host} answered ${res.status}`);
  const rel = await res.json() as { tag_name: string; name?: string; body?: string; html_url: string; assets: Asset[] };
  const latest = String(rel.tag_name).replace(/^v/i, '');
  const asset = pick(rel.assets ?? [], me.flavor);
  if (!asset) throw new Error('the latest release has no APK for this phone');
  // The checksum GitHub shows for the file decides too: the same version published again with a different file is an update
  const remote = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7).toLowerCase() : '';
  const differs = !!remote && remote !== me.sha256;
  return {
    available: isNewer(latest, me.version) || (differs && !isNewer(me.version, latest)),
    current: me.version, latest, flavor: me.flavor, size: asset.size, page: rel.html_url, url: asset.browser_download_url, sha256: remote,
    name: String(rel.name || `Libertad ${latest}`), body: String(rel.body ?? '')
  };
}

// Downloads, checks and opens the installer. Resolves once Android's installer is on screen.
export async function installAndroidUpdate(u: { url: string; sha256: string; size: number }, progress: (done: number, total: number) => void): Promise<void> {
  const p = await plugin();
  const handle = await p.addListener('progress', e => progress(e.done, e.total));
  try {
    const { path } = await p.download({ url: u.url, sha256: u.sha256, size: u.size });
    await p.install({ path });
  } finally { void handle.remove(); }
}

// Older releases that have an APK for this phone, for Settings > System > Downgrade (GitHub release links only)
export interface AndroidRelease { tag: string; version: string; name: string; body: string; date: string; prerelease: boolean; page: string; size: number; url: string; sha256: string }
export async function listAndroidReleases(): Promise<{ current: string; releases: AndroidRelease[] }> {
  const me = await (await plugin()).info();
  const source = resolveUpdateSource(load<{ updatesUrl?: string }>('libertad.settings', {}).updatesUrl);
  if (!source) throw new Error('the updates provider link in Settings > Add-Ons is not a usable link');
  const base = source.replace(/\/releases\/latest$/, '');
  if (base === source) throw new Error('this updates provider cannot list older versions (only GitHub release links can)');
  const host = new URL(base).hostname;
  const res = await fetch(`${base}/releases?per_page=50`, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(res.status === 404 ? `no releases found at ${host} yet` : `${host} answered ${res.status}`);
  const list = await res.json() as { tag_name: string; name?: string; body?: string; html_url: string; published_at?: string; prerelease?: boolean; draft?: boolean; assets?: Asset[] }[];
  const releases: AndroidRelease[] = [];
  for (const r of list) {
    const version = String(r.tag_name).replace(/^v/i, '');
    if (r.draft || !isNewer(me.version, version)) continue;
    const asset = pick(r.assets ?? [], me.flavor);
    if (!asset) continue;
    releases.push({
      tag: String(r.tag_name), version, name: String(r.name || `Libertad ${version}`), body: String(r.body ?? ''), date: String(r.published_at ?? ''),
      prerelease: !!r.prerelease, page: r.html_url, size: asset.size, url: asset.browser_download_url,
      sha256: asset.digest?.startsWith('sha256:') ? asset.digest.slice(7).toLowerCase() : ''
    });
  }
  return { current: me.version, releases };
}

export const androidAutoUpdate = {
  get: (): boolean => load<boolean>('libertad.autoUpdate', true) !== false,
  set: (on: boolean): void => save('libertad.autoUpdate', on)
};
