import { getJson, fetchLimited } from './subtitles.ts';

// The OpenSubtitles.com REST API: the whole catalogue (every language of an episode), where the Stremio addon passes on only a few.
// It needs your own free API key (opensubtitles.com -> your profile -> API consumers) and your account's login, because a
// download counts against your daily quota. Without them this source stays off and nothing else changes.
//
// Where the details go: a file "opensubtitles.json" in the app's data folder, or the environment variables
// OPENSUBTITLES_API_KEY, OPENSUBTITLES_USER, OPENSUBTITLES_PASS:
//   { "apiKey": "...", "username": "...", "password": "..." }

const API = 'https://api.opensubtitles.com/api/v1';
const UA = 'TorrentTogether v1.0';
export const SCHEME = 'ostrcom:';

interface Config { apiKey: string; username: string; password: string }
let config: Promise<Config | null> | null = null;

// The folders the details may be in: the app's data folder first
async function dataDirs(): Promise<string[]> {
  const dirs: string[] = [];
  try { const { app } = await import('electron'); dirs.push(app.getPath('userData')); } catch { /* not in Electron */ }
  if (process.env.TORRENT_TOGETHER_DATA) dirs.push(process.env.TORRENT_TOGETHER_DATA);
  return dirs;
}

// The password is kept encrypted with the system's own store (Windows DPAPI, the macOS keychain, libsecret) when there is one
async function safe() {
  try { const { safeStorage } = await import('electron'); return safeStorage?.isEncryptionAvailable?.() ? safeStorage : null; } catch { return null; }
}

export async function readSaved(): Promise<Config | null> {
  try {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    for (const d of await dataDirs()) {
      try {
        const j = JSON.parse(await readFile(join(d, 'opensubtitles.json'), 'utf8')) as Partial<Config> & { passwordEnc?: string };
        let password = j.password;
        if (!password && typeof j.passwordEnc === 'string') password = (await safe())?.decryptString(Buffer.from(j.passwordEnc, 'base64'));
        if (j.apiKey && j.username && password) return { apiKey: j.apiKey, username: j.username, password };
      } catch { /* next folder */ }
    }
  } catch { /* no file system */ }
  return null;
}

export async function writeSaved(c: Config): Promise<void> {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const dir = (await dataDirs())[0];
  if (!dir) throw new Error('There is no folder to keep the login in');
  const enc = await safe();
  const body = enc
    ? { apiKey: c.apiKey, username: c.username, passwordEnc: enc.encryptString(c.password).toString('base64') }
    : { apiKey: c.apiKey, username: c.username, password: c.password };
  await writeFile(join(dir, 'opensubtitles.json'), JSON.stringify(body, null, 2), { mode: 0o600 });
  resetComConfig();
}

export async function removeSaved(): Promise<void> {
  const { rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  for (const d of await dataDirs()) await rm(join(d, 'opensubtitles.json'), { force: true }).catch(() => {});
  resetComConfig();
}

// Forget what was read (and the sign-in made with it): the details changed
export function resetComConfig(): void { config = null; session = null; }

// null: the API accepts this login; otherwise the reason, in words
export async function verifyLogin(c: Config): Promise<string | null> {
  try {
    const bytes = await fetchLimited(`${API}/login`, 64 * 1024, 12000, false, headers(c), { method: 'POST', body: JSON.stringify({ username: c.username, password: c.password }) });
    const r = JSON.parse(new TextDecoder().decode(bytes)) as { token?: string };
    return r.token ? null : 'OpenSubtitles did not accept this login.';
  } catch (e) {
    const m = (e as Error).message;
    if (/401/.test(m)) return 'Wrong username or password.';
    if (/403/.test(m)) return 'OpenSubtitles refused the API key. Check that it is the key of an API consumer on your account.';
    if (/429/.test(m)) return 'Too many tries. Wait a minute and try again.';
    if (/timeout|abort|resolve|ENOTFOUND|network|ECONN/i.test(m)) return 'Could not reach OpenSubtitles. Check the connection and try again.';
    return `OpenSubtitles did not accept this login (${m}).`;
  }
}

function loadConfig(): Promise<Config | null> {
  config ??= (async () => {
    const env = { apiKey: process.env.OPENSUBTITLES_API_KEY, username: process.env.OPENSUBTITLES_USER, password: process.env.OPENSUBTITLES_PASS };
    const c = env.apiKey && env.username && env.password ? (env as Config) : await readSaved();
    if (!c) console.log('[opensubtitles.com] off: no api key / login configured');
    return c;
  })();
  return config;
}

const headers = (c: Config, token?: string): Record<string, string> => ({
  'Api-Key': c.apiKey, 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {})
});

let session: { token: string; base: string; at: number } | null = null; // (resetComConfig clears it)
async function login(c: Config): Promise<{ token: string; base: string } | null> {
  if (session && Date.now() - session.at < 20 * 3600 * 1000) return session;
  const r = await getJson<{ token?: string; base_url?: string }>(`${API}/login`, headers(c), { method: 'POST', body: JSON.stringify({ username: c.username, password: c.password }) }, 10000);
  if (!r?.token) { console.log('[opensubtitles.com] login failed'); return null; }
  const host = typeof r.base_url === 'string' && /^[a-z0-9.-]+\.opensubtitles\.com$/i.test(r.base_url) ? r.base_url : 'api.opensubtitles.com';
  session = { token: r.token, base: `https://${host}/api/v1`, at: Date.now() };
  return session;
}

interface Found { language?: string; files?: { file_id?: number }[]; moviehash_match?: boolean; download_count?: number }
export interface ComResult { id: string; url: string; lang: string; source: string }

export async function searchCom(q: { imdb: string | null; season?: number; episode?: number; hash: string | null; query?: string }): Promise<ComResult[]> {
  const c = await loadConfig();
  if (!c) return [];
  const p = new URLSearchParams();
  if (q.imdb && q.episode != null) {
    p.set('parent_imdb_id', q.imdb.replace(/^tt/, ''));
    p.set('season_number', String(q.season ?? 1));
    p.set('episode_number', String(q.episode));
    p.set('type', 'episode');
  } else if (q.imdb) p.set('imdb_id', q.imdb.replace(/^tt/, ''));
  else return [];
  if (q.hash) p.set('moviehash', q.hash);
  p.set('order_by', 'download_count');
  p.set('order_direction', 'desc');
  p.set('ai_translated', 'include');
  const out: ComResult[] = [];
  const seen = new Set<number>();
  // The API sorts its keys: ask with the parameters in alphabetical order, and read a few pages
  const sorted = new URLSearchParams([...p.entries()].sort(([a], [b]) => a.localeCompare(b)));
  for (let page = 1; page <= 3; page++) {
    sorted.set('page', String(page));
    const r = await getJson<{ data?: { attributes?: Found }[]; total_pages?: number }>(`${API}/subtitles?${new URLSearchParams([...sorted.entries()].sort(([a], [b]) => a.localeCompare(b)))}`, headers(c), undefined, 10000);
    const rows = r?.data ?? [];
    console.log('[opensubtitles.com] page', page, '->', rows.length, 'results', r ? '' : '(no answer)');
    for (const row of rows) {
      const a = row.attributes ?? {};
      const id = a.files?.[0]?.file_id;
      if (typeof id !== 'number' || typeof a.language !== 'string' || seen.has(id)) continue;
      seen.add(id);
      out.push({ id: `os-${id}`, url: `${SCHEME}${id}`, lang: a.language, source: 'OpenSubtitles.com' });
    }
    if (!r || page >= (r.total_pages ?? 1)) break;
  }
  return out;
}

// The text of a file found by searchCom: the API hands out a short-lived link for it
export async function downloadCom(url: string): Promise<Uint8Array> {
  const id = Number(url.slice(SCHEME.length));
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Bad subtitle address');
  const c = await loadConfig();
  if (!c) throw new Error('OpenSubtitles.com is not set up');
  const s = await login(c);
  if (!s) throw new Error('OpenSubtitles.com login failed');
  const r = await getJson<{ link?: string; remaining?: number; message?: string }>(`${s.base}/download`, headers(c, s.token), { method: 'POST', body: JSON.stringify({ file_id: id, sub_format: 'srt' }) }, 15000);
  console.log('[opensubtitles.com] download', id, '-> remaining today:', r?.remaining ?? '?', r?.message ?? '');
  if (!r?.link) throw new Error(r?.message ?? 'OpenSubtitles.com gave no download link (daily limit reached?)');
  return fetchLimited(r.link, 3 * 1024 * 1024, 15000);
}
