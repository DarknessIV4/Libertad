// Add-Ons (Settings > Add-Ons): the two things the person chooses instead of having them fixed in the code.
//  - Torrent providers: addon links (the kind a Stremio addon has, like https://example.com/manifest.json). Each one is asked for the
//    torrents of a film or an episode, and what the providers answer is listed together.
//  - Updates provider: where new versions come from. A GitHub repository link by default; any other link that answers like a
//    GitHub release does works too.
// Pure functions, shared by the page (what is typed) and the main process (what is received, which is checked again there).

export const DEFAULT_UPDATE_URL = 'https://github.com/DarknessIV4/Libertad';
export const PROVIDER_EXAMPLE = 'https://example.com/manifest.json';
export const MAX_PROVIDERS = 50;
export const MAX_LINK = 600;

// A link as it is stored: https only (Stremio's own stremio:// links are the same address), no spaces, no query or
// fragment, no trailing "manifest.json" or slash (what is asked is "<link>/stream/<type>/<id>.json"). null when it is not a usable link.
export function normalizeProviderUrl(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let t = input.trim();
  if (!t || t.length > MAX_LINK || /\s/.test(t)) return null;
  t = t.replace(/^stremio:\/\//i, 'https://');
  let u: URL;
  try { u = new URL(t); } catch { return null; }
  if (u.protocol !== 'https:' || !u.hostname.includes('.') || u.username || u.password) return null;
  const path = u.pathname.replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
  return `${u.origin}${path}`;
}

// The add box text as one piece per provider. Every comma separates one provider, spaces around it do not count. The one
// exception is a comma that sits inside a link: a bare word glued to a link by a comma with no space (the list inside
// https://torrentio.strem.fun/providers=yts,eztv,1337x) belongs to that link, as it did when the list was fixed in the code.
export function splitProviderInput(text: string): string[] {
  const parts: string[] = [];
  let glued = false; // the piece before this comma ended right at it (no space)
  for (const raw of text.split(',')) {
    const word = raw.trim();
    const continues = glued && parts.length > 0 && /^https?:\/\/|^stremio:\/\//i.test(parts[parts.length - 1])
      && raw === word && !!word && !word.includes('://') && !/\s/.test(word);
    if (continues) parts[parts.length - 1] += `,${word}`;
    else if (word) parts.push(word);
    glued = !!raw && raw === raw.trimEnd();
  }
  return parts;
}

// What was typed in the add box: see splitProviderInput. Links that are usable and
// new go in `added`; the others are named in `bad` (not a link) or `duplicate` (already there, or typed twice); `full` when the limit stopped some.
export function parseProviderInput(text: string, existing: readonly string[]): { added: string[]; bad: string[]; duplicate: string[]; full: boolean } {
  const added: string[] = [], bad: string[] = [], duplicate: string[] = [];
  let full = false;
  for (const part of splitProviderInput(text)) {
    const link = normalizeProviderUrl(part);
    if (!link) bad.push(part.slice(0, 60));
    else if (existing.includes(link) || added.includes(link)) duplicate.push(link);
    else if (existing.length + added.length >= MAX_PROVIDERS) full = true;
    else added.push(link);
  }
  return { added, bad, duplicate, full };
}

// What is stored or received as a list: only usable links, each once, the first MAX_PROVIDERS
export function cleanProviderList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const x of raw) {
    const n = normalizeProviderUrl(x);
    if (n && !out.includes(n)) out.push(n);
    if (out.length >= MAX_PROVIDERS) break;
  }
  return out;
}

// A short name to show a provider by (and to label torrents that do not say which site they came from): its host
export function providerName(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url.slice(0, 40); }
}

// Where the latest release is asked for. A GitHub repository link (github.com/owner/repo, with or without more after it)
// becomes the API address of its latest release; any other https link is used as it is and has to answer in the same shape
// (tag_name, html_url, assets with name, size and browser_download_url). null when it is not a usable link.
export function resolveUpdateSource(link: unknown): string | null {
  const t = typeof link === 'string' ? link.trim() : '';
  if (!t) return resolveUpdateSource(DEFAULT_UPDATE_URL);
  if (t.length > MAX_LINK || /\s/.test(t)) return null;
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`); } catch { return null; }
  if (u.protocol !== 'https:' || !u.hostname.includes('.') || u.username || u.password) return null;
  if (/^(www\.)?github\.com$/i.test(u.hostname)) {
    const [owner, repo] = u.pathname.split('/').filter(Boolean);
    if (!owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo.replace(/\.git$/i, ''))) return null;
    return `https://api.github.com/repos/${owner}/${repo.replace(/\.git$/i, '')}/releases/latest`;
  }
  return u.toString();
}

// What the field holds once it is left: a usable link as typed (without spaces), or '' for the default
export function cleanUpdateUrl(link: unknown): string {
  const t = typeof link === 'string' ? link.trim() : '';
  return t && resolveUpdateSource(t) ? t : '';
}

// ─── Syncing add-ons between linked devices ───────────────────────────────────
// The same idea as the friend list and the profile card (lib/device-sync.ts): every change is tagged with the time it was made, a removal
// included, and when two devices meet the newest change of each item wins. So a provider added on one device arrives on the other, and one
// removed later than it was added is removed on the other too (and one added again after a removal comes back).
//   times[link]: when this provider was last added or removed here. A link in `times` but not in `providers` is a removal that is
//   remembered (so the other device is told). A provider without a time (it was there before syncing existed) counts as time 0.
//   updatesAt: when the updates provider link was last changed here (0: never).
export interface AddonsState { providers: string[]; times: Record<string, number>; updatesUrl: string; updatesAt: number }
export interface AddonsChange { added: number; removed: number; updates: boolean }
export const noAddonsChange = (c: AddonsChange): boolean => !c.added && !c.removed && !c.updates;

const MAX_TOMBSTONES = 200;
// A device whose clock is ahead cannot win forever: a time more than a day in the future counts as a day from now
const clampTime = (v: unknown, now: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), now + 86_400_000) : 0);

// Times as they are kept: only usable links, whole numbers
export function cleanAddonTimes(raw: unknown, now = Date.now()): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const link = normalizeProviderUrl(k);
      if (link) out[link] = Math.max(out[link] ?? 0, clampTime(v, now));
    }
  }
  return out;
}

// What the other device sent (see addonsToWire), made safe to use; null when it is not that
export function addonsFromWire(raw: unknown, now = Date.now()): AddonsState | null {
  const w = raw as { providers?: unknown; updatesUrl?: unknown; updatesAt?: unknown } | null;
  if (!w || typeof w !== 'object' || !Array.isArray(w.providers)) return null;
  const providers: string[] = [], times: Record<string, number> = {};
  for (const x of w.providers.slice(0, MAX_PROVIDERS + MAX_TOMBSTONES)) {
    const e = x as { url?: unknown; at?: unknown; removed?: unknown } | null;
    const link = normalizeProviderUrl(e?.url);
    if (!link) continue;
    times[link] = Math.max(times[link] ?? 0, clampTime(e?.at, now));
    if (e?.removed !== true && !providers.includes(link)) providers.push(link);
  }
  // A link that came both ways is a removal only when every entry says so (a duplicate that is present wins)
  const url = typeof w.updatesUrl === 'string' && w.updatesUrl.trim() ? cleanUpdateUrl(w.updatesUrl) : '';
  return { providers, times, updatesUrl: url || DEFAULT_UPDATE_URL, updatesAt: url ? clampTime(w.updatesAt, now) : 0 };
}

// What is sent: each provider with its time, the removed ones marked as removed
export function addonsToWire(s: AddonsState): { providers: { url: string; at: number; removed?: true }[]; updatesUrl: string; updatesAt: number } {
  const rows = Object.keys(s.times).filter(l => !s.providers.includes(l)).map(url => ({ url, at: s.times[url], removed: true as const }));
  return {
    providers: [...s.providers.map(url => ({ url, at: s.times[url] ?? 0 })), ...rows],
    updatesUrl: s.updatesUrl, updatesAt: s.updatesAt
  };
}

// This device's state and the other one's: for every item the newest change wins. The same result on both devices, whichever merges.
//  - a provider the other device has never heard of is left alone; one this device has never heard of is taken (or its removal noted)
//  - at the same time, a provider that is there wins over a removal, so nothing is lost by a tie
//  - the updates link: the newer one wins; at the same time the one that sorts later does, so both devices pick the same
export function mergeAddons(mine: AddonsState, theirs: AddonsState): { state: AddonsState; change: AddonsChange } {
  const providers = [...mine.providers];
  const times = { ...mine.times };
  const change: AddonsChange = { added: 0, removed: 0, updates: false };
  const links = new Set([...Object.keys(theirs.times), ...theirs.providers]);
  for (const link of links) {
    const rPresent = theirs.providers.includes(link), rAt = theirs.times[link] ?? 0;
    const lPresent = providers.includes(link);
    const lKnown = lPresent || link in times, lAt = times[link] ?? 0;
    const take = !lKnown || rAt > lAt || (rAt === lAt && rPresent && !lPresent);
    if (!take) continue;
    times[link] = rAt;
    if (rPresent && !lPresent) { providers.push(link); change.added++; }
    else if (!rPresent && lPresent) { providers.splice(providers.indexOf(link), 1); change.removed++; }
  }
  // Never more than the limit; a removal is remembered only for the newest MAX_TOMBSTONES
  const kept = providers.slice(0, MAX_PROVIDERS);
  const gone = Object.keys(times).filter(l => !kept.includes(l)).sort((a, b) => times[b] - times[a]).slice(0, MAX_TOMBSTONES);
  const prunedTimes: Record<string, number> = {};
  for (const l of [...kept, ...gone]) prunedTimes[l] = times[l] ?? 0;

  let updatesUrl = mine.updatesUrl, updatesAt = mine.updatesAt;
  const newer = theirs.updatesAt > mine.updatesAt || (theirs.updatesAt === mine.updatesAt && theirs.updatesUrl > mine.updatesUrl);
  if (theirs.updatesUrl !== mine.updatesUrl && newer) { updatesUrl = theirs.updatesUrl; updatesAt = theirs.updatesAt; change.updates = true; }
  else if (theirs.updatesUrl === mine.updatesUrl) updatesAt = Math.max(mine.updatesAt, theirs.updatesAt);
  return { state: { providers: kept, times: prunedTimes, updatesUrl, updatesAt }, change };
}
