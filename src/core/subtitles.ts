import { CODE_PAGES } from './code-pages.ts';

// Subtitles for Torrent Together: the OpenSubtitles file hash, reading release names, decoding and
// parsing subtitle files. Pure functions; the network part lives in electron/subtitles.ts.

export interface SubtitleOption {
  id: string;
  url: string;
  lang: string;   // ISO 639-2 (three letters), as the OpenSubtitles addon gives it
  source?: string; // where it was found, shown under its name
}

export interface Cue { start: number; end: number; text: string } // milliseconds

// ─── OpenSubtitles hash ───────────────────────────────────────────────────────
// The file size plus the sum of the first and the last 64 KiB read as little-endian 64-bit
// numbers, modulo 2^64. Lets OpenSubtitles find the subtitles made for exactly this file.

export const HASH_CHUNK = 65536;
const MASK64 = (1n << 64n) - 1n;

export function openSubtitlesHash(head: Uint8Array, tail: Uint8Array, size: number): string | null {
  if (!Number.isSafeInteger(size) || size < HASH_CHUNK) return null;
  let h = BigInt(size);
  for (const part of [head, tail]) {
    const dv = new DataView(part.buffer, part.byteOffset, part.byteLength);
    for (let i = 0; i + 8 <= part.byteLength; i += 8) h = (h + dv.getBigUint64(i, true)) & MASK64;
  }
  return h.toString(16).padStart(16, '0');
}

// ─── Release names ────────────────────────────────────────────────────────────

export interface ReleaseName { title: string; year?: number; season?: number; episode?: number }

const STOP = [
  /\bS(\d{1,2})E(\d{1,3})\b/i,
  /\b(\d{1,2})x(\d{2,3})\b/i,
  /[([]?\b((?:19|20)\d{2})\b[)\]]?/,
  /\b(?:480|576|720|1080|2160)[pi]\b/i,
  /\b(?:4k|uhd|web-?dl|web-?rip|blu-?ray|bdrip|brrip|hdrip|dvdrip|hdtv|hdcam|remux|x26[45]|h\.?26[45]|hevc|xvid)\b/i
];

// "The.Matrix.1999.1080p.BluRay.x264-GRP.mkv" -> { title: "The Matrix", year: 1999 }
export function parseReleaseName(file: string): ReleaseName {
  let s = file.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]{2,4}$/i, '');
  s = s.replace(/^\s*[[(][^\])]*[\])]\s*/, '').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  const out: ReleaseName = { title: s };
  const se = STOP[0].exec(s) ?? STOP[1].exec(s);
  if (se) { out.season = Number(se[1]); out.episode = Number(se[2]); }
  else {
    // Fansub style: "Show Name - 03 (1080p)": the number after the dash is the episode
    const anime = /^(.+?)\s+-\s+(\d{1,3})(?:v\d)?(?=\s|$|\[|\()/.exec(s);
    if (anime) { out.season = 1; out.episode = Number(anime[2]); s = anime[1]; }
  }
  // A year at the very start is part of the title ("2012")
  const ym = new RegExp(STOP[2].source, 'g');
  let year: RegExpExecArray | null;
  while ((year = ym.exec(s))) {
    if (year.index > 0) { out.year = Number(year[1]); break; }
  }
  let cut = s.length;
  for (const re of STOP) {
    const g = new RegExp(re.source, re.flags.includes('i') ? 'gi' : 'g');
    let m: RegExpExecArray | null;
    while ((m = g.exec(s))) {
      if (m.index > 0) { cut = Math.min(cut, m.index); break; }
    }
  }
  out.title = s.slice(0, cut).replace(/[-–\s([]+$/, '').trim() || s;
  return out;
}

// What was typed in the search box: an id ("tt1234567", "kitsu:123"), or a title; either may be followed by
// an episode ("S01E06", "1x06", "- 06", "ep 6", a bare "6"). An episode left out is the file's own.
export function readQuery(typed: string, file: ReleaseName): { rel: ReleaseName; imdb: string | null; kitsu: string | null } {
  const idm = /^(tt\d{5,10}|kitsu:\d+)(?::(\d+))?\b(.*)$/i.exec(typed);
  let rel: ReleaseName, rest = typed;
  let imdb: string | null = null, kitsu: string | null = null;
  if (idm) {
    const id = idm[1].toLowerCase();
    if (id.startsWith('tt')) imdb = id; else kitsu = id.slice(6);
    rest = idm[3];
    rel = { title: '' };
    if (idm[2]) rel.episode = Number(idm[2]); // "kitsu:123:6"
  } else {
    rel = parseReleaseName(typed);
    rest = '';
  }
  if (rel.episode == null) {
    const se = /S(\d{1,2})E(\d{1,3})|\b(\d{1,2})x(\d{2,3})\b/i.exec(idm ? rest : typed);
    const trailing = !idm ? /(?:^|\s)(?:e|ep|episode)?\.?\s*(\d{1,3})\s*$/i.exec(typed) : /(?:^|\s)(?:e|ep)?\.?\s*(\d{1,3})\s*$/i.exec(rest);
    if (se) { rel.season = Number(se[1] ?? se[3]); rel.episode = Number(se[2] ?? se[4]); }
    else if (trailing && !/\b(?:19|20)\d{2}$/.test(typed.trim())) {
      rel.season = 1; rel.episode = Number(trailing[1]);
      if (!idm) rel.title = rel.title.replace(/[\s-]+(?:e|ep|episode)?\.?\s*\d{1,3}$/i, '').trim() || rel.title;
    }
  }
  // Nothing typed about the episode: it is the file's
  if (rel.episode == null && file.episode != null) { rel.season = file.season; rel.episode = file.episode; }
  return { rel, imdb, kitsu };
}

// The query the OpenSubtitles addon is asked: /subtitles/<type>/<id>/<extra>.json
export function subtitlesPath(type: 'movie' | 'series', id: string, extra: { hash?: string | null; size?: number; filename?: string }): string {
  const parts: string[] = [];
  if (extra.hash) parts.push(`videoHash=${encodeURIComponent(extra.hash)}`);
  if (extra.size) parts.push(`videoSize=${extra.size}`);
  if (extra.filename) parts.push(`filename=${encodeURIComponent(extra.filename)}`);
  const tail = parts.length ? `/${parts.join('&')}` : '';
  return `/subtitles/${type}/${encodeURIComponent(id)}${tail}.json`;
}

// ─── Absolute episode numbers ─────────────────────────────────────────────────
// Fansub files count an anime's episodes straight through ("Black Clover - 52"), while IMDb (and so OpenSubtitles) splits
// the same show into seasons (S02E01). Stremio never has to translate: the id it asks with comes from the show's episode
// list ("tt7322224:2:1"). This is the same list used the other way round.

export interface EpisodeEntry { season?: number; episode?: number; number?: number }
export interface SeasonEpisode { season: number; episode: number }

// The episodes of a show in watching order; specials (season 0) and entries with no number are not part of the count
function ordered(videos: readonly EpisodeEntry[]): SeasonEpisode[] {
  return videos
    .map(v => ({ season: Number(v.season ?? 0), episode: Number(v.episode ?? v.number ?? 0) }))
    .filter(v => Number.isInteger(v.season) && Number.isInteger(v.episode) && v.season > 0 && v.episode > 0)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

// 52 -> { season: 2, episode: 1 }
export function absoluteToSeasonEpisode(videos: readonly EpisodeEntry[], absolute: number): SeasonEpisode | null {
  if (!Number.isInteger(absolute) || absolute < 1) return null;
  return ordered(videos)[absolute - 1] ?? null;
}

// How many episodes each season holds, for the log: { 1: 51, 2: 51, ... }. This is what shows whether the list
// Cinemeta sent splits the show the way IMDb does.
export function seasonSizes(videos: readonly EpisodeEntry[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const v of ordered(videos)) out[v.season] = (out[v.season] ?? 0) + 1;
  return out;
}

// Finds IMDb's season split by asking, when no episode list has it (Cinemeta files all 170 Black Clover episodes under
// season 1, IMDb and so OpenSubtitles split them 50 + 51 + ...). `has(season, episode)` says whether that episode exists
// there. Each season's length is found by bisection, then the straight-through number is walked down through the seasons:
// 71 -> season 1 holds 50 -> S02E21. Assumes an episode exists wherever a later one does (no gaps).
export async function splitByProbing(absolute: number, has: (season: number, episode: number) => Promise<boolean>, maxSeasons = 12): Promise<SeasonEpisode | null> {
  if (!Number.isInteger(absolute) || absolute < 1) return null;
  let left = absolute;
  for (let season = 1; season <= maxSeasons; season++) {
    if (!(await has(season, 1))) return null;
    if (await has(season, left)) return { season, episode: left };
    let lo = 1, hi = left; // lo exists, hi does not
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (await has(season, mid)) lo = mid; else hi = mid;
    }
    left -= lo;
  }
  return null;
}

// { season: 2, episode: 1 } -> 52
export function seasonEpisodeToAbsolute(videos: readonly EpisodeEntry[], season: number, episode: number): number | null {
  const i = ordered(videos).findIndex(v => v.season === season && v.episode === episode);
  return i < 0 ? null : i + 1;
}

// What Cinemeta says about a show, as far as telling an anime from a series that merely has seasons
export interface ShowMeta { genres?: unknown; genre?: unknown; country?: unknown; language?: unknown }
const words = (x: unknown): string => (Array.isArray(x) ? x.join(',') : typeof x === 'string' ? x : '').toLowerCase();
export function looksLikeAnime(meta: ShowMeta): boolean {
  const genres = `${words(meta.genres)},${words(meta.genre)}`;
  const origin = `${words(meta.country)},${words(meta.language)}`;
  return /\banim(?:e|ation)\b/.test(genres) && /japan/.test(origin);
}

// ─── Languages ────────────────────────────────────────────────────────────────

const LANGS: [iso3: string, iso2: string][] = [
  ['eng', 'en'], ['ara', 'ar'], ['spa', 'es'], ['fre', 'fr'], ['ger', 'de'], ['ita', 'it'], ['por', 'pt'],
  ['rus', 'ru'], ['tur', 'tr'], ['pol', 'pl'], ['dut', 'nl'], ['swe', 'sv'], ['nor', 'no'], ['dan', 'da'],
  ['fin', 'fi'], ['gre', 'el'], ['heb', 'he'], ['hin', 'hi'], ['jpn', 'ja'], ['kor', 'ko'], ['chi', 'zh'],
  ['per', 'fa'], ['rum', 'ro'], ['hun', 'hu'], ['cze', 'cs'], ['slo', 'sk'], ['bul', 'bg'], ['ukr', 'uk'],
  ['srp', 'sr'], ['hrv', 'hr'], ['slv', 'sl'], ['ind', 'id'], ['may', 'ms'], ['vie', 'vi'], ['tha', 'th'],
  ['ben', 'bn'], ['urd', 'ur'], ['lit', 'lt'], ['lav', 'lv'], ['est', 'et'], ['cat', 'ca'], ['alb', 'sq'],
  ['mac', 'mk'], ['bos', 'bs'], ['ice', 'is'], ['geo', 'ka'], ['arm', 'hy'], ['tam', 'ta'], ['tel', 'te']
];
// Other spellings of the same three-letter codes
const ALIASES: Record<string, string> = {
  fra: 'fre', deu: 'ger', nld: 'dut', ell: 'gre', zho: 'chi', fas: 'per', ron: 'rum', ces: 'cze', slk: 'slo',
  msa: 'may', sqi: 'alb', mkd: 'mac', isl: 'ice', kat: 'geo', hye: 'arm', nob: 'nor', pob: 'por', pt: 'por'
};
const TO3 = new Map(LANGS.map(([a, b]) => [b, a]));
const TO2 = new Map(LANGS);

// A language code of any of its forms ("en", "eng", "EN-us") as the three-letter code of this table
export function normLang(code: string): string {
  const c = code.toLowerCase().split(/[-_]/)[0];
  return TO3.get(c) ?? ALIASES[c] ?? c;
}

export function langLabel(code: string): string {
  const iso3 = normLang(code);
  const iso2 = TO2.get(iso3) ?? iso3;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(iso2) ?? iso3.toUpperCase();
  } catch {
    return iso3.toUpperCase();
  }
}

// The languages to look for, best first: the person's own, then English
export function preferredLangs(languages: readonly string[], saved = ''): string[] {
  const out: string[] = [];
  for (const l of [saved, ...languages, 'en']) {
    if (!l || l === 'off') continue;
    const n = normLang(l);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

// The first subtitle in the best language there is
export function pickSubtitle(options: readonly SubtitleOption[], preferred: readonly string[]): SubtitleOption | null {
  for (const lang of preferred) {
    const hit = options.find(o => normLang(o.lang) === lang);
    if (hit) return hit;
  }
  return null;
}

// ─── Decoding ─────────────────────────────────────────────────────────────────

const LEGACY: Record<string, string> = {
  ara: 'windows-1256', per: 'windows-1256', urd: 'windows-1256',
  heb: 'windows-1255',
  rus: 'windows-1251', ukr: 'windows-1251', bul: 'windows-1251', srp: 'windows-1251', mac: 'windows-1251',
  gre: 'windows-1253', tur: 'windows-1254',
  pol: 'windows-1250', cze: 'windows-1250', slo: 'windows-1250', hun: 'windows-1250', rum: 'windows-1250',
  hrv: 'windows-1250', slv: 'windows-1250', alb: 'windows-1250', bos: 'windows-1250',
  lit: 'windows-1257', lav: 'windows-1257', est: 'windows-1257',
  vie: 'windows-1258', tha: 'windows-874', jpn: 'shift_jis', kor: 'euc-kr', chi: 'gbk'
};

// Nothing below may depend on ICU. nodejs-mobile (the phone's backend) is built without it, and there `new TextDecoder(x)` only
// knows 'utf-8' and 'utf-16le', and `{ fatal: true }` throws. The desktop (Electron) has ICU, so its native decoder is tried
// first; the code below is what runs when that is not possible.

// True when every byte sequence is well-formed UTF-8 (what `fatal: true` would check)
export function isUtf8(b: Uint8Array): boolean {
  let i = 0;
  const n = b.length;
  while (i < n) {
    const c = b[i];
    if (c < 0x80) { i++; continue; }
    let need: number, min: number;
    if (c >= 0xc2 && c <= 0xdf) { need = 1; min = 0x80; }
    else if (c >= 0xe0 && c <= 0xef) { need = 2; min = 0x800; }
    else if (c >= 0xf0 && c <= 0xf4) { need = 3; min = 0x10000; }
    else return false;
    if (i + need >= n) return false; // cut off in the middle of a character
    let cp = c & (0x3f >> need);
    for (let k = 1; k <= need; k++) {
      const d = b[i + k];
      if ((d & 0xc0) !== 0x80) return false;
      cp = (cp << 6) | (d & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
    i += need + 1;
  }
  return true;
}

// A string from a decoder that exists on every platform (UTF-8 and UTF-16LE are always there)
function utf8(bytes: Uint8Array): string { return new TextDecoder('utf-8').decode(bytes); }

function utf16be(bytes: Uint8Array): string {
  const swapped = new Uint8Array(bytes.length - (bytes.length % 2));
  for (let i = 0; i + 1 < bytes.length; i += 2) { swapped[i] = bytes[i + 1]; swapped[i + 1] = bytes[i]; }
  return new TextDecoder('utf-16le').decode(swapped);
}

// A single-byte code page from the table, in chunks (a string built from 3 MB of char codes in one call overflows the stack)
function fromCodePage(bytes: Uint8Array, charset: string): string | null {
  const table = CODE_PAGES[charset] ?? (charset === 'latin1' ? CODE_PAGES['windows-1252'] : undefined);
  if (!table) return null;
  const parts: string[] = [];
  const CHUNK = 8192;
  for (let from = 0; from < bytes.length; from += CHUNK) {
    const end = Math.min(bytes.length, from + CHUNK);
    let out = '';
    for (let i = from; i < end; i++) { const c = bytes[i]; out += c < 0x80 ? String.fromCharCode(c) : table[c - 0x80]; }
    parts.push(out);
  }
  return parts.join('');
}

// Subtitle files are UTF-8 or UTF-16 when somebody cared, and otherwise whatever their language's
// old code page was: the language says which
export function decodeSubtitle(bytes: Uint8Array, lang = ''): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return utf8(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return utf16be(bytes.subarray(2));
  if (isUtf8(bytes)) return utf8(bytes);
  const charset = LEGACY[normLang(lang)] ?? 'windows-1252';
  // The native decoder knows every code page (desktop); without ICU it throws and the tables take over
  try { return new TextDecoder(charset).decode(bytes); } catch { /* no ICU, or not a name it knows */ }
  // Two-byte code pages (Japanese, Korean, Chinese) have no table here: Latin-1 keeps the timing and the lines, letters
  // outside ASCII are wrong, but the file loads
  return fromCodePage(bytes, charset) ?? fromCodePage(bytes, 'windows-1252') ?? utf8(bytes);
}

// ─── Parsing (SubRip and WebVTT) ──────────────────────────────────────────────

const TIME = /(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
const ARROW = new RegExp(`(${TIME.source})\\s*-->\\s*(${TIME.source})`);
const MAX_CUES = 20000;

function toMs(h: string | undefined, m: string, s: string, frac: string): number {
  return ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(frac.padEnd(3, '0'));
}

// Markup a video's cue text may keep is bold, italic and underline; positioning codes, fonts and
// every other tag go
function cleanText(raw: string): string {
  return raw
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<(?!\/?(?:i|b|u)\s*>)[^>]*>/gi, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function parseSubtitles(text: string): Cue[] {
  const blocks = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const at = lines.findIndex(l => l.includes('-->'));
    if (at < 0) continue;
    if (/^(WEBVTT|NOTE|STYLE|REGION)/.test(lines[0])) continue;
    const m = ARROW.exec(lines[at]);
    if (!m) continue;
    // Groups: 1 = whole start, 2-5 = its parts; 6 = whole end, 7-10 = its parts
    const start = toMs(m[2], m[3], m[4], m[5]);
    const end = toMs(m[7], m[8], m[9], m[10]);
    const body = cleanText(lines.slice(at + 1).join('\n'));
    if (!body || end <= start) continue;
    cues.push({ start, end, text: body });
    if (cues.length >= MAX_CUES) break;
  }
  return cues.sort((a, b) => a.start - b.start);
}

// ─── OpenSubtitles' public search (no account) ────────────────────────────────
// https://rest.opensubtitles.org/search/<name>-<value>/...: every language of an episode or file, where the Stremio addon
// passes on only a few. The names must come in alphabetical order. The answer is a list of rows; each has a download link
// to a gzip-packed file.

export interface LegacyQuery { imdb?: string | null; season?: number; episode?: number; hash?: string | null; size?: number; query?: string }

export function legacySearchPath(q: LegacyQuery): string | null {
  const parts: [string, string][] = [];
  if (q.imdb && q.episode != null) {
    parts.push(['episode', String(q.episode)], ['imdbid', q.imdb.replace(/^tt0*/, '')], ['season', String(q.season ?? 1)]);
  } else if (q.imdb) parts.push(['imdbid', q.imdb.replace(/^tt0*/, '')]);
  if (q.hash && q.size) parts.push(['moviebytesize', String(q.size)], ['moviehash', q.hash]);
  if (q.query) parts.push(['query', q.query.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim().replace(/\s+/g, '%20')]);
  if (!parts.length) return null;
  parts.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `/search/${parts.map(([k, v]) => `${k}-${v}`).join('/')}/sublanguageid-all`;
}

export interface LegacyRow {
  IDSubtitleFile?: unknown; SubLanguageID?: unknown; SubDownloadLink?: unknown; SubDownloadsCnt?: unknown; MatchedBy?: unknown;
  SubFormat?: unknown; SeriesSeason?: unknown; SeriesEpisode?: unknown
}

// The usable rows as options, the ones made for exactly this file first, then the most downloaded; `want` keeps an episode
// search from returning another episode when the service widens it
export function parseLegacyRows(rows: unknown, want?: { season?: number; episode?: number }, skipped?: (why: string) => void): SubtitleOption[] {
  if (!Array.isArray(rows)) return [];
  const ok = (rows as LegacyRow[]).filter(r => {
    if (typeof r?.SubDownloadLink !== 'string' || typeof r.SubLanguageID !== 'string') { skipped?.('no link or language'); return false; }
    if (typeof r.SubFormat === 'string' && !/^(srt|vtt)$/i.test(r.SubFormat)) { skipped?.(`format ${r.SubFormat} (${r.SubLanguageID})`); return false; }
    if (want?.episode != null && Number(r.SeriesEpisode) > 0 && Number(r.SeriesEpisode) !== want.episode) { skipped?.(`episode ${r.SeriesEpisode} is not ${want.episode} (${r.SubLanguageID})`); return false; }
    if (want?.season != null && Number(r.SeriesSeason) > 0 && Number(r.SeriesSeason) !== want.season) { skipped?.(`season ${r.SeriesSeason} is not ${want.season} (${r.SubLanguageID})`); return false; }
    return true;
  });
  const score = (r: LegacyRow) => (r.MatchedBy === 'moviehash' ? 1e9 : 0) + (Number(r.SubDownloadsCnt) || 0);
  ok.sort((a, b) => score(b) - score(a));
  return ok.map(r => ({
    id: `osl-${String(r.IDSubtitleFile ?? r.SubDownloadLink).slice(0, 40)}`,
    url: r.SubDownloadLink as string,
    lang: normLang(r.SubLanguageID as string),
    source: 'OpenSubtitles'
  }));
}

// A subtitle file may arrive gzip-packed (the public search's links are)
export function isGzip(b: Uint8Array): boolean { return b.length > 2 && b[0] === 0x1f && b[1] === 0x8b; }
