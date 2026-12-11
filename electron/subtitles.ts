import { net } from 'electron';
import { gunzipSync } from 'node:zlib';
import { searchPodnapisi } from './providers.ts';
import { isZip, unzipSubtitle } from './zip.ts';
import { downloadCom, searchCom, SCHEME as COM } from './opensubtitles-com.ts';
import {
  absoluteToSeasonEpisode, decodeSubtitle, looksLikeAnime, normLang, parseReleaseName, parseSubtitles, readQuery, isGzip, legacySearchPath, parseLegacyRows, seasonEpisodeToAbsolute, seasonSizes, splitByProbing, subtitlesPath,
  type Cue, type EpisodeEntry, type ReleaseName, type ShowMeta, type SubtitleOption
} from '../src/core/subtitles.ts';

// The same two services Stremio's player asks: the OpenSubtitles addon (which answers a file hash
// or an IMDb id with subtitle files) and Cinemeta (which turns a title into an IMDb id).
const ADDON = 'https://opensubtitles-v3.strem.io';
const CINEMETA = 'https://v3-cinemeta.strem.io';

const MAX_SUBTITLE_BYTES = 3 * 1024 * 1024;
const LEGACY = 'https://rest.opensubtitles.org';
const LEGACY_UA = 'TemporaryUserAgent'; // the public search accepts this name without an account
const PER_LANGUAGE = 5;
const PER_LANGUAGE_COM = 8; // the OpenSubtitles.com catalogue is large: a few more of each language

// Only public web addresses: an address in a list from the network never reaches this computer's own services
export function isPublicUrl(raw: string, allowHttp = false): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return false;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || h.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return false;
  return !/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(h);
}

// One request with no redirect followed: the answer, or the address it points to. Electron's net.fetch with `redirect: 'manual'`
// throws "Redirect was cancelled" instead of returning the redirect, so on the desktop net.request is used, which reports it as an
// event. The phone's backend has only Node's fetch (see mobile/nodejs/src/electron-shim.ts), whose manual mode works.
interface Hop { status: number; location: string | null; declared: number; bytes: Uint8Array | null }
function hop(target: string, maxBytes: number, ms: number, headers?: Record<string, string>, init?: { method: string; body: string }): Promise<Hop> {
  const request = (net as unknown as { request?: (o: object) => any }).request;
  if (typeof request !== 'function') {
    return net.fetch(target, { redirect: 'manual', headers, ...init, signal: AbortSignal.timeout(ms) }).then(async res => {
      if (res.status >= 300 && res.status < 400) return { status: res.status, location: res.headers.get('location'), declared: 0, bytes: null };
      if (!res.ok) return { status: res.status, location: null, declared: 0, bytes: null };
      return { status: res.status, location: null, declared: Number(res.headers.get('content-length') ?? 0), bytes: new Uint8Array(await res.arrayBuffer()) };
    });
  }
  return new Promise<Hop>((resolve, reject) => {
    const req = request({ url: target, method: init?.method ?? 'GET', redirect: 'manual' });
    for (const [k, v] of Object.entries(headers ?? {})) req.setHeader(k, v);
    const timer = setTimeout(() => { req.abort(); reject(new Error('The operation was aborted due to timeout')); }, ms);
    const done = (fn: () => void) => { clearTimeout(timer); fn(); };
    req.on('redirect', (status: number, _method: string, url: string) => { req.abort(); done(() => resolve({ status, location: url, declared: 0, bytes: null })); });
    req.on('error', (e: Error) => done(() => reject(e)));
    req.on('response', (res: any) => {
      const declared = Number([res.headers['content-length']].flat()[0] ?? 0);
      if (res.statusCode >= 400 || declared > maxBytes) { req.abort(); done(() => resolve({ status: res.statusCode, location: null, declared, bytes: null })); return; }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (c: Buffer) => { total += c.length; if (total > maxBytes) { req.abort(); done(() => reject(new Error('The file is too large'))); } else chunks.push(c); });
      res.on('end', () => done(() => resolve({ status: res.statusCode, location: null, declared, bytes: new Uint8Array(Buffer.concat(chunks)) })));
      res.on('error', (e: Error) => done(() => reject(e)));
    });
    if (init?.body) req.write(init.body);
    req.end();
  });
}

// A fetch that follows redirects only to public addresses, with a time limit and a size limit
export async function fetchLimited(url: string, maxBytes: number, ms: number, allowHttp = false, headers?: Record<string, string>, init?: { method: string; body: string }): Promise<Uint8Array> {
  let target = url;
  let body = init;
  for (let n = 0; n < 5; n++) {
    if (!isPublicUrl(target, allowHttp)) throw new Error('This address is not allowed');
    const res = await hop(target, maxBytes, ms, headers, body);
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new Error('Bad redirect');
      const next = new URL(res.location, target).toString();
      console.log('[subtitles] redirected:', new URL(target).host, '->', new URL(next).host);
      target = next;
      if (res.status !== 307 && res.status !== 308) body = undefined; // 301-303 turn into a plain GET
      continue;
    }
    if (res.status < 200 || res.status >= 300 || !res.bytes) throw new Error(res.declared > maxBytes ? 'The file is too large' : `The server answered ${res.status}`);
    if (res.bytes.byteLength > maxBytes) throw new Error('The file is too large');
    return res.bytes;
  }
  throw new Error('Too many redirects');
}

export async function getJson<T>(url: string, headers?: Record<string, string>, init?: { method: string; body: string }, ms = 8000): Promise<T | null> {
  try {
    const bytes = await fetchLimited(url, 2 * 1024 * 1024, ms, false, headers, init);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch (e) {
    console.log('[subtitles] request failed:', url.replace(/^https:\/\//, ''), '-', (e as Error).message);
    return null;
  }
}

interface CinemetaMeta { id?: string; imdb_id?: string; releaseInfo?: string; year?: string }

// The IMDb id of what the file name says, so the addon can be asked by title as well as by hash
async function imdbIdOf(title: string, year: number | undefined, type: 'movie' | 'series', strictYear = false): Promise<string | null> {
  if (!title) return null;
  const r = await getJson<{ metas?: CinemetaMeta[] }>(`${CINEMETA}/catalog/${type}/top/search=${encodeURIComponent(title)}.json`);
  const metas = (r?.metas ?? []).filter(m => /^tt\d+$/.test(m.imdb_id ?? m.id ?? ''));
  if (!metas.length) return null;
  const byYear = year ? metas.find(m => `${m.releaseInfo ?? m.year ?? ''}`.startsWith(String(year))) : undefined;
  const pick = byYear ?? (strictYear ? undefined : metas[0]);
  return pick ? (pick.imdb_id ?? pick.id ?? null) : null;
}

// Stremio asks for subtitles by the id of what was picked in its catalog ("tt0903747:1:6" for a series
// episode). A magnet link has no such id, so it is worked out here. Fansub files carry the Japanese
// romanised title ("Toukutsu Ou") that Cinemeta doesn't know, so Kitsu is asked first: it knows every
// name a show has, including the English one ("Tomb Raider King") that Cinemeta does know.
interface Show { kitsu?: string; names: string[]; english: string[]; year?: number }
interface KitsuAnime { id?: string; attributes?: { canonicalTitle?: string; titles?: Record<string, string>; abbreviatedTitles?: string[]; startDate?: string } }
interface JikanAnime { title?: string; title_english?: string; title_japanese?: string; title_synonyms?: string[]; titles?: { title?: string }[]; year?: number; aired?: { prop?: { from?: { year?: number } } } }

// No \p{L} here: Node on the phone (nodejs-mobile) is built without ICU and rejects property escapes when the file loads
// Spellings that are the same sound: "Toukutsu Ou" and "Tōkutsu-ō" and "Tokutsu O"
const squash = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9\u00c0-\u1fff\u2c00-\uffff]+/g, '').replace(/ou|oo/g, 'o').replace(/uu/g, 'u');
const strings = (xs: unknown[]) => xs.filter((n): n is string => typeof n === 'string' && !!n.trim());

// The ways a title may be spelled by the site that knows the show: a search for one spelling misses the others
function spellings(title: string): string[] {
  const t = title.trim();
  const words = t.split(/\s+/);
  const set = new Set<string>([t, t.replace(/\s+/g, ''), t.replace(/\s+/g, '-')]);
  set.add(t.replace(/ou/gi, 'o').replace(/uu/gi, 'u'));
  set.add(t.replace(/ou/gi, 'ō').replace(/uu/gi, 'ū'));
  if (words.length > 1) { set.add(words.slice(0, -1).join(' ')); set.add(words[0]); }
  return [...set].filter(x => x.length >= 3).slice(0, 7);
}

// 0..1: how alike two names are, by shared letter pairs
function alike(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) ?? 0) + 1); } return m; };
  const x = grams(a), y = grams(b);
  let hit = 0;
  for (const [g, n] of x) hit += Math.min(n, y.get(g) ?? 0);
  return (2 * hit) / (a.length - 1 + b.length - 1);
}

interface AniMedia { title?: { romaji?: string; english?: string; native?: string }; synonyms?: string[]; seasonYear?: number; startDate?: { year?: number } }
const ANILIST_QUERY = 'query($s:String){Page(perPage:8){media(search:$s,type:ANIME){title{romaji english native} synonyms seasonYear startDate{year}}}}';

// Every name a show goes by (Japanese, English, Chinese, abbreviations), from Kitsu, AniList and MyAnimeList,
// searched under each likely spelling of the file's title
async function showsNamed(title: string): Promise<Show[]> {
  const out: Show[] = [];
  const forms = spellings(title);
  await Promise.all(forms.flatMap(form => {
    const q = encodeURIComponent(form);
    return [
      getJson<{ data?: KitsuAnime[] }>(`https://kitsu.io/api/edge/anime?filter%5Btext%5D=${q}&page%5Blimit%5D=8`, { Accept: 'application/vnd.api+json' }).then(r => {
        for (const a of r?.data ?? []) {
          if (!a.id || !/^\d+$/.test(a.id)) continue;
          const at = a.attributes ?? {};
          const t = at.titles ?? {};
          out.push({
            kitsu: a.id,
            names: strings([at.canonicalTitle, ...Object.values(t), ...(at.abbreviatedTitles ?? [])]),
            english: strings([t.en, t.en_us, at.canonicalTitle, t.en_jp]),
            year: Number((at.startDate ?? '').slice(0, 4)) || undefined
          });
        }
      }),
      getJson<{ data?: { Page?: { media?: AniMedia[] } } }>('https://graphql.anilist.co', { 'Content-Type': 'application/json', Accept: 'application/json' },
        { method: 'POST', body: JSON.stringify({ query: ANILIST_QUERY, variables: { s: form } }) }).then(r => {
        for (const a of r?.data?.Page?.media ?? []) {
          out.push({
            names: strings([a.title?.romaji, a.title?.english, a.title?.native, ...(a.synonyms ?? [])]),
            english: strings([a.title?.english, a.title?.romaji]),
            year: a.seasonYear ?? a.startDate?.year ?? undefined
          });
        }
      })
    ];
  }));
  // MyAnimeList last and only for the plain title: its service is slow
  const jikan = await getJson<{ data?: JikanAnime[] }>(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(title)}&limit=10`, undefined, undefined, 5000);
  for (const a of jikan?.data ?? []) {
    out.push({
      names: strings([a.title, a.title_english, a.title_japanese, ...(a.title_synonyms ?? []), ...(a.titles ?? []).map(t => t.title)]),
      english: strings([a.title_english, a.title]),
      year: a.year ?? a.aired?.prop?.from?.year ?? undefined
    });
  }
  return out;
}

// The show a file's title most likely means, with the Kitsu id when Kitsu is where it was found
async function findShow(title: string): Promise<Show | null> {
  const want = squash(title);
  if (!want) return null;
  const scored = (await showsNamed(title))
    .map(show => ({ show, score: Math.max(0, ...show.names.map(n => alike(want, squash(n)))) }))
    .sort((x, y) => y.score - x.score);
  console.log('[subtitles] shows named like', JSON.stringify(title), ':', JSON.stringify(scored.slice(0, 4).map(x => [x.score.toFixed(2), x.show.names[0], x.show.year])));
  // A show not named like the file is not the show: its subtitles would be someone else's
  const best = scored[0];
  if (!best || best.score < 0.6) return null;
  // The same show listed by both sources: keep the Kitsu id of whichever one matched
  const kitsu = scored.find(x => x.show.kitsu && x.score >= best.score - 0.05)?.show.kitsu;
  return { ...best.show, kitsu };
}

// The IMDb and Kitsu ids of what a release name is about (an episode is a series, and most often an anime when
// IMDb does not know the title)
export async function resolveShowIds(rel: ReleaseName, episode: boolean): Promise<{ imdb: string | null; kitsu: string | null; show: string }> {
  const type = episode ? 'series' : 'movie';
  let imdb = await imdbIdOf(rel.title, rel.year, type);
  let kitsu: string | null = null;
  let name = rel.title;
  // An episode with no IMDb listing is most often an anime
  if (!imdb && episode) {
    const show = await findShow(rel.title);
    if (show) {
      kitsu = show.kitsu ?? null;
      name = show.english[0] ?? show.names[0] ?? rel.title;
      // Its English names find the IMDb listing, which is what the subtitle sites are filed under
      const tries = [...new Set([...show.english, ...show.names])].slice(0, 6);
      for (const n of tries) {
        imdb = await imdbIdOf(n, show.year, 'series', true);
        if (imdb) break;
      }
      console.log('[subtitles] show: kitsu', kitsu, '| names tried:', JSON.stringify(tries), '| year:', show.year, '-> imdb', imdb);
    }
  }
  return { imdb, kitsu, show: name };
}

// Cinemeta lists every episode of a show (the same list Stremio shows), with the season IMDb files it under
interface SeriesMeta extends ShowMeta { videos?: EpisodeEntry[] }
const metaCache = new Map<string, Promise<SeriesMeta | null>>();
function seriesMeta(imdb: string): Promise<SeriesMeta | null> {
  let hit = metaCache.get(imdb);
  if (!hit) {
    hit = getJson<{ meta?: SeriesMeta }>(`${CINEMETA}/meta/series/${imdb}.json`).then(r => r?.meta ?? null);
    metaCache.set(imdb, hit);
    // A failed answer is not kept: the next try may work
    void hit.then(m => { if (!m) metaCache.delete(imdb); });
  }
  return hit;
}

// Where IMDb files a straight-through episode number, found by asking the addon; remembered, because it takes a few requests
const splitCache = new Map<string, Promise<{ season: number; episode: number } | null>>();
function imdbSplit(imdb: string, absolute: number) {
  const key = `${imdb}:${absolute}`;
  let hit = splitCache.get(key);
  if (!hit) {
    const has = async (season: number, episode: number) => {
      const r = await getJson<{ subtitles?: unknown[] }>(ADDON + subtitlesPath('series', `${imdb}:${season}:${episode}`, {}), undefined, undefined, 6000);
      return (r?.subtitles?.length ?? 0) > 0;
    };
    hit = splitByProbing(absolute, has).then(r => {
      console.log('[subtitles] IMDb split found by asking the addon:', absolute, '->', r ? `S${r.season}E${r.episode}` : 'not found');
      return r;
    });
    splitCache.set(key, hit);
    void hit.then(r => { if (!r) splitCache.delete(key); });
  }
  return hit;
}

async function seasonEpisodeOf(imdb: string, absolute: number) {
  return absoluteToSeasonEpisode((await seriesMeta(imdb))?.videos ?? [], absolute);
}

// The straight-through number of the episode a file is (52 for Black Clover S02E01), for showing to the person.
// A file that already counts straight through ("Show - 52", or season 1) is returned as it is; so is any show that is not
// an anime: "The Office S02E01" stays season 2. null when it cannot be told.
export async function absoluteEpisodeOf(filename: string): Promise<number | null> {
  const rel = parseReleaseName(filename);
  if (rel.episode == null) return null;
  if ((rel.season ?? 1) <= 1) return rel.episode;
  const imdb = await imdbIdOf(rel.title, rel.year, 'series');
  const meta = imdb ? await seriesMeta(imdb) : null;
  if (!imdb || !meta) return null;
  const anime = looksLikeAnime(meta);
  const absolute = anime ? seasonEpisodeToAbsolute(meta.videos ?? [], rel.season!, rel.episode) : null;
  console.log('[subtitles] absolute episode of', filename, '| imdb', imdb, '| anime:', anime, '->', absolute);
  return absolute;
}

// `query` is what the person typed when the file's own name found nothing
export async function findSubtitles(q: { filename: string; size: number; hash: string | null; query?: string }): Promise<SubtitleOption[]> {
  const fileRel = parseReleaseName(q.filename);
  const typed = q.query?.trim();
  let rel: ReleaseName = fileRel;
  let imdb: string | null = null, kitsu: string | null = null;
  if (typed) ({ rel, imdb, kitsu } = readQuery(typed, fileRel));
  const episode = rel.season != null && rel.episode != null || (kitsu !== null && rel.episode != null);
  const type = episode ? 'series' : 'movie';
  if (!imdb && !kitsu) ({ imdb, kitsu } = await resolveShowIds(rel, episode));
  const extra = { hash: q.hash, size: q.size, filename: q.filename };

  const asked: string[] = [];
  if (imdb && type === 'series' && rel.episode != null) {
    // IMDb's own season and episode first when the number counts straight through, then the file's own reading
    const ids = [`${imdb}:${rel.season ?? 1}:${rel.episode}`];
    const meta = await seriesMeta(imdb);
    const videos = meta?.videos ?? [];
    const mapped = (rel.season ?? 1) === 1 ? absoluteToSeasonEpisode(videos, rel.episode) : null;
    // Says which case this is: no list at all, a list that keeps everything in season 1, or one split like IMDb's
    console.log('[subtitles] episode list of', imdb, ':', meta ? `${videos.length} entries, episodes per season ${JSON.stringify(seasonSizes(videos))}` : 'not received',
      '| anime:', meta ? looksLikeAnime(meta) : '?', '| absolute', rel.episode, '->', mapped ? `S${mapped.season}E${mapped.episode}` : 'no such episode');
    if (mapped) ids.unshift(`${imdb}:${mapped.season}:${mapped.episode}`);
    for (const id of new Set(ids)) asked.push(subtitlesPath('series', id, extra));
    // Found under IMDb, so Kitsu was never asked: an anime is filed there by its straight-through number
    if (!kitsu && meta && looksLikeAnime(meta)) {
      kitsu = (await findShow(rel.title))?.kitsu ?? null;
      console.log('[subtitles] kitsu id looked up for the anime:', kitsu);
    }
  } else if (imdb) asked.push(subtitlesPath(type, type === 'series' ? `${imdb}:${rel.season ?? 1}:${rel.episode}` : imdb, extra));
  if (kitsu) asked.push(subtitlesPath('series', rel.episode != null ? `kitsu:${kitsu}:${rel.episode}` : `kitsu:${kitsu}`, extra));
  // The file's own hash, too: a wrong title match must not hide the subtitles made for exactly this file
  if (q.hash) asked.push(subtitlesPath('movie', 'tt0', extra));
  console.log('[subtitles] file:', q.filename, '| typed:', typed ?? '-', '| read as:', JSON.stringify(rel), '| imdb:', imdb, '| kitsu:', kitsu, '| hash:', q.hash);
  if (!asked.length) return [];

  const seen = new Set<string>();
  const perLang = new Map<string, number>();
  const out: SubtitleOption[] = [];
  const collect = async (paths: string[]) => {
    for (const path of paths) {
      const r = await getJson<{ subtitles?: { id?: unknown; url?: unknown; lang?: unknown }[] }>(ADDON + path);
      console.log('[subtitles] asked', path.slice(0, 120), '->', r ? `${r.subtitles?.length ?? 0} found` : 'no answer');
      // With the file's hash and name the addon may answer only for that release: the same episode asked by its id alone has the rest
      if (r?.subtitles?.length && /\/(?:videoHash|videoSize|filename)=/.test(path)) {
        const plainPath = path.replace(/\/(?:videoHash|videoSize|filename)=[^/]*\.json$/, '.json');
        const more = await getJson<{ subtitles?: { id?: unknown; url?: unknown; lang?: unknown }[] }>(ADDON + plainPath);
        console.log('[subtitles] asked', plainPath.slice(0, 120), '->', more ? `${more.subtitles?.length ?? 0} found` : 'no answer');
        r.subtitles.push(...(more?.subtitles ?? []));
      }
      for (const s of r?.subtitles ?? []) {
        if (typeof s.url !== 'string' || typeof s.lang !== 'string' || !isPublicUrl(s.url) || seen.has(s.url)) continue;
        const lang = normLang(s.lang);
        const n = perLang.get(lang) ?? 0;
        if (n >= PER_LANGUAGE) continue;
        perLang.set(lang, n + 1);
        seen.add(s.url);
        out.push({ id: String(s.id ?? s.url).slice(0, 80), url: s.url, lang, source: 'OpenSubtitles' });
      }
    }
  };
  await collect(asked);
  let hit: { season: number; episode: number } | null = out.length && rel.episode != null ? { season: rel.season ?? 1, episode: rel.episode } : null;

  // An anime numbered straight through finds nothing when the list it came from keeps every episode in season 1 and IMDb does
  // not: ask the addon where IMDb puts the episode
  if (!out.length && imdb && type === 'series' && (rel.season ?? 1) === 1 && rel.episode != null && rel.episode > 1) {
    const found = await imdbSplit(imdb, rel.episode);
    if (found && !(found.season === 1 && found.episode === rel.episode)) {
      await collect([subtitlesPath('series', `${imdb}:${found.season}:${found.episode}`, extra)]);
      if (out.length) hit = found;
    }
  }

  // OpenSubtitles' public search, no account: every language of the episode, and the subtitles made for exactly this file
  {
    const at = type === 'series' && rel.episode != null
      ? (hit ?? ((rel.season ?? 1) === 1 && rel.episode > 1 && imdb ? await imdbSplit(imdb, rel.episode) : null) ?? { season: rel.season ?? 1, episode: rel.episode })
      : null;
    const wanted = [
      legacySearchPath({ imdb, season: at?.season, episode: at?.episode }),
      q.hash ? legacySearchPath({ hash: q.hash, size: q.size }) : null
    ].filter((x): x is string => !!x);
    for (const path of new Set(wanted)) {
      const r = await getJson<unknown>(LEGACY + path, { 'User-Agent': LEGACY_UA, 'X-User-Agent': LEGACY_UA }, undefined, 12000);
      const rows = parseLegacyRows(r, at ?? undefined, why => console.log('[subtitles] public search skipped a row:', why));
      console.log('[subtitles] public search', path.slice(0, 110), '->', r ? `${Array.isArray(r) ? r.length : '?'} rows, ${rows.length} usable` : 'no answer');
      for (const o of rows) {
        if (!isPublicUrl(o.url) || seen.has(o.url)) continue;
        const n = perLang.get(o.lang) ?? 0;
        if (n >= PER_LANGUAGE_COM) continue;
        perLang.set(o.lang, n + 1);
        seen.add(o.url);
        out.push(o);
      }
    }
  }

  // Other free sources, asked together: any may be down or know nothing of the show
  {
    const at = type === 'series' && rel.episode != null
      ? (hit ?? ((rel.season ?? 1) === 1 && rel.episode > 1 && imdb ? await imdbSplit(imdb, rel.episode) : null) ?? { season: rel.season ?? 1, episode: rel.episode })
      : null;
    const pq = { imdb, title: rel.title, season: at?.season, episode: at?.episode };
    // Wyzie now answers 401 (it wants a key), so it is left out
    const more = (await Promise.all([searchPodnapisi(pq).catch(() => [])])).flat();
    for (const o of more) {
      if (!isPublicUrl(o.url) || seen.has(o.url)) continue;
      const n = perLang.get(o.lang) ?? 0;
      if (n >= PER_LANGUAGE_COM) continue;
      perLang.set(o.lang, n + 1);
      seen.add(o.url);
      out.push(o);
    }
  }

  // The whole OpenSubtitles catalogue (when set up): the addon above passes on only a few subtitles per episode
  if (imdb) {
    const at = type === 'series' ? (hit ?? ((rel.season ?? 1) === 1 && (rel.episode ?? 0) > 1 ? await imdbSplit(imdb, rel.episode!) : null) ?? { season: rel.season ?? 1, episode: rel.episode ?? 1 }) : null;
    const com = await searchCom({ imdb, season: at?.season, episode: at?.episode, hash: q.hash });
    for (const s of com) {
      const lang = normLang(s.lang);
      const n = perLang.get(lang) ?? 0;
      if (n >= PER_LANGUAGE_COM) continue;
      perLang.set(lang, n + 1);
      out.push({ id: s.id, url: s.url, lang, source: s.source });
    }
  }
  return out;
}

export async function fetchSubtitle(url: string, lang: string): Promise<Cue[]> {
  const bytes = url.startsWith(COM) ? await downloadCom(url) : await fetchLimited(url, MAX_SUBTITLE_BYTES, 15000);
  // Packed files: gzip (the public search) and zip (Podnapisi)
  let plain = bytes;
  if (isGzip(bytes)) plain = new Uint8Array(gunzipSync(bytes, { maxOutputLength: MAX_SUBTITLE_BYTES }));
  else if (isZip(bytes)) plain = unzipSubtitle(bytes, MAX_SUBTITLE_BYTES) ?? (() => { throw new Error('No subtitle file in this download'); })();
  return parseSubtitles(decodeSubtitle(plain, lang));
}
