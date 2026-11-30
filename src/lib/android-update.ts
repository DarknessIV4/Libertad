// App updates on Android, the same way electron/updater.ts does them on the desktop: the latest GitHub release is compared with the
// installed app (version, and the SHA-256 of the file when the same version was published again), the APK of the same build as the
// installed one is downloaded (universal, arm64-v8a or armeabi-v7a), its size and SHA-256 are checked, and Android's installer opens.
// The native side is LibertadUpdatePlugin (mobile/android/templates).
import { loadPlugin } from './capacitor-plugin.ts';
import { load, save } from './storage.ts';

const REPO = 'DarknessIV4/Libertad';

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

export async function checkAndroidUpdate(): Promise<AndroidUpdate> {
  const me = await (await plugin()).info();
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(res.status === 404 ? 'no release found on GitHub yet' : `GitHub answered ${res.status}`);
  const rel = await res.json() as { tag_name: string; html_url: string; assets: Asset[] };
  const latest = String(rel.tag_name).replace(/^v/i, '');
  const asset = pick(rel.assets ?? [], me.flavor);
  if (!asset) throw new Error('the latest release has no APK for this phone');
  // The checksum GitHub shows for the file decides too: the same version published again with a different file is an update
  const remote = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7).toLowerCase() : '';
  const differs = !!remote && remote !== me.sha256;
  return {
    available: isNewer(latest, me.version) || (differs && !isNewer(me.version, latest)),
    current: me.version, latest, flavor: me.flavor, size: asset.size, page: rel.html_url, url: asset.browser_download_url, sha256: remote
  };
}

// Downloads, checks and opens the installer. Resolves once Android's installer is on screen.
export async function installAndroidUpdate(u: AndroidUpdate, progress: (done: number, total: number) => void): Promise<void> {
  const p = await plugin();
  const handle = await p.addListener('progress', e => progress(e.done, e.total));
  try {
    const { path } = await p.download({ url: u.url, sha256: u.sha256, size: u.size });
    await p.install({ path });
  } finally { void handle.remove(); }
}

export const androidAutoUpdate = {
  get: (): boolean => load<boolean>('libertad.autoUpdate', true) !== false,
  set: (on: boolean): void => save('libertad.autoUpdate', on)
};
