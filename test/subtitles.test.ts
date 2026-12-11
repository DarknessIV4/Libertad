import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isGzip, legacySearchPath, parseLegacyRows, absoluteToSeasonEpisode, looksLikeAnime, seasonSizes, splitByProbing, seasonEpisodeToAbsolute, readQuery, decodeSubtitle, normLang, openSubtitlesHash, parseReleaseName, parseSubtitles, pickSubtitle, preferredLangs, subtitlesPath } from '../src/core/subtitles.ts';

test('the OpenSubtitles hash: size plus the 64-bit words of both ends', () => {
  assert.equal(openSubtitlesHash(new Uint8Array(65536), new Uint8Array(65536), 200000), '0000000000030d40');
  const file = Uint8Array.from({ length: 300000 }, (_, i) => (i * 7 + (i >> 5)) & 255);
  let h = BigInt(file.length);
  const dv = new DataView(file.buffer);
  for (const from of [0, file.length - 65536]) for (let i = 0; i < 65536; i += 8) h = (h + dv.getBigUint64(from + i, true)) & 0xffffffffffffffffn;
  assert.equal(openSubtitlesHash(file.subarray(0, 65536), file.subarray(-65536), file.length), h.toString(16).padStart(16, '0'));
  assert.equal(openSubtitlesHash(new Uint8Array(10), new Uint8Array(10), 10), null, 'too small to have one');
});

test('release names give a title, a year, and an episode', () => {
  assert.deepEqual(parseReleaseName('The.Matrix.1999.1080p.BluRay.x264-GRP.mkv'), { title: 'The Matrix', year: 1999 });
  assert.deepEqual(parseReleaseName('Breaking.Bad.S02E05.720p.HDTV.x264.mkv'), { title: 'Breaking Bad', season: 2, episode: 5 });
  assert.deepEqual(parseReleaseName('2012.2009.1080p.BluRay.mkv'), { title: '2012', year: 2009 });
  assert.deepEqual(parseReleaseName('Show.1x07.avi'), { title: 'Show', season: 1, episode: 7 });
  assert.equal(parseReleaseName('Movie Name (2010) 720p.mp4').title, 'Movie Name');
  assert.deepEqual(parseReleaseName('[Group] Show Name - 03 [1080p].mkv'), { title: 'Show Name', season: 1, episode: 3 });
  assert.deepEqual(parseReleaseName('[SubsPlease] Sousou no Frieren - 12v2 (1080p) [ABCD1234].mkv'), { title: 'Sousou no Frieren', season: 1, episode: 12 });
  assert.equal(parseReleaseName('Blade Runner - 2049 1080p.mkv').episode, undefined, 'a year is not an episode');
  assert.equal(parseReleaseName('Some Film.mkv').title, 'Some Film');
});

test('the addon is asked with the hash, the size and the name', () => {
  assert.equal(subtitlesPath('movie', 'tt0133093', { hash: 'abc', size: 5, filename: 'a b.mkv' }), '/subtitles/movie/tt0133093/videoHash=abc&videoSize=5&filename=a%20b.mkv.json');
  assert.equal(subtitlesPath('series', 'tt1:2:5', {}), '/subtitles/series/tt1%3A2%3A5.json');
});

test('languages: any spelling, the person\'s first', () => {
  assert.equal(normLang('en'), 'eng');
  assert.equal(normLang('EN-us'), 'eng');
  assert.equal(normLang('fra'), 'fre');
  assert.equal(normLang('ar'), 'ara');
  assert.deepEqual(preferredLangs(['ar-EG', 'en-US'], ''), ['ara', 'eng']);
  assert.deepEqual(preferredLangs(['en-US'], 'fr'), ['fre', 'eng']);
  assert.deepEqual(preferredLangs(['en-US'], 'off'), ['eng']);
  const subs = [{ id: '1', url: 'u1', lang: 'fre' }, { id: '2', url: 'u2', lang: 'ara' }];
  assert.equal(pickSubtitle(subs, ['eng', 'ara'])?.id, '2');
  assert.equal(pickSubtitle(subs, ['jpn']), null);
});

test('subtitle files: byte order marks, UTF-8, and the old code page of the language', () => {
  assert.equal(decodeSubtitle(Uint8Array.from([0xef, 0xbb, 0xbf, 0x68, 0x69])), 'hi');
  assert.equal(decodeSubtitle(Uint8Array.from([0xff, 0xfe, 0x68, 0x00])), 'h');
  assert.equal(decodeSubtitle(new TextEncoder().encode('مرحبا')), 'مرحبا');
  assert.equal(decodeSubtitle(Uint8Array.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]), 'ara'), 'مرحبا');
  assert.equal(decodeSubtitle(Uint8Array.from([0xe9]), 'fr'), 'é');
  assert.equal(decodeSubtitle(Uint8Array.from([0xcf, 0xf0, 0xe8]), 'rus'), 'При');
});

test('SubRip and WebVTT are read; markup other than bold, italic and underline is dropped', () => {
  const srt = '﻿1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i> {\\an8}there\r\n\r\n2\r\n00:01:02.000 --> 00:01:03.000\r\n<font color="red">Hi</font>\r\nsecond line\r\n\r\n3\r\n00:00:09,000 --> 00:00:08,000\r\nbackwards\r\n';
  assert.deepEqual(parseSubtitles(srt), [
    { start: 1000, end: 2500, text: '<i>Hello</i> there' },
    { start: 62000, end: 63000, text: 'Hi\nsecond line' }
  ]);
  const vtt = 'WEBVTT\n\nNOTE a comment\n\ncue1\n00:01.500 --> 00:03.000 align:start\nText\n\n01:00:00.000 --> 01:00:01.000\nLate';
  assert.deepEqual(parseSubtitles(vtt), [{ start: 1500, end: 3000, text: 'Text' }, { start: 3600000, end: 3601000, text: 'Late' }]);
  assert.deepEqual(parseSubtitles('garbage'), []);
});

test('the search box: ids, titles, and an episode typed or taken from the file', () => {
  const file = parseReleaseName('[SubsPlease] Toukutsu Ou - 06 (1080p) [A29A8F89].mkv');
  const movie = parseReleaseName('Some.Movie.2010.1080p.mkv');
  // A title alone: the episode is the file's
  assert.deepEqual(readQuery('Cave King', file), { rel: { title: 'Cave King', season: 1, episode: 6 }, imdb: null, kitsu: null });
  // An episode typed wins over the file's
  assert.equal(readQuery('Frieren S01E12', file).rel.episode, 12);
  assert.equal(readQuery('Frieren S01E12', file).rel.title, 'Frieren');
  assert.deepEqual(readQuery('Show Name - 07', file).rel, { title: 'Show Name', season: 1, episode: 7 });
  assert.deepEqual(readQuery('Show Name 7', file).rel, { title: 'Show Name', season: 1, episode: 7 });
  assert.deepEqual(readQuery('Show Name ep 8', file).rel, { title: 'Show Name', season: 1, episode: 8 });
  assert.deepEqual(readQuery('Show 1x09', file).rel.episode, 9);
  // Ids
  assert.deepEqual(readQuery('tt1234567 S02E03', file), { rel: { title: '', season: 2, episode: 3 }, imdb: 'tt1234567', kitsu: null });
  assert.deepEqual(readQuery('tt1234567', file).rel, { title: '', season: 1, episode: 6 });
  assert.deepEqual(readQuery('kitsu:46474 6', movie), { rel: { title: '', season: 1, episode: 6 }, imdb: null, kitsu: '46474' });
  assert.deepEqual(readQuery('kitsu:46474:6', movie).rel.episode, 6);
  assert.equal(readQuery('KITSU:46474:6', movie).kitsu, '46474');
  // A year is not an episode, and a movie file has no episode to hand over
  assert.deepEqual(readQuery('Some Movie 2010', movie).rel, { title: 'Some Movie', year: 2010 });
  assert.equal(readQuery('Some Movie', movie).rel.episode, undefined);
});

// nodejs-mobile (the phone's backend) has no ICU: TextDecoder knows only utf-8 and utf-16le, and `fatal: true` throws.
// Online subtitles failed on the phone because decodeSubtitle needed both.
test('decoding works on a runtime without ICU (the phone)', async () => {
  const Real = globalThis.TextDecoder;
  class NoIcuDecoder {
    private inner: InstanceType<typeof Real>;
    constructor(label = 'utf-8', opts?: { fatal?: boolean }) {
      if (label !== 'utf-8' && label !== 'utf-16le') throw new TypeError(`ERR_ENCODING_NOT_SUPPORTED: ${label}`);
      if (opts?.fatal) throw new Error('ERR_NO_ICU: "fatal" option');
      this.inner = new Real(label);
    }
    decode(b?: Uint8Array) { return this.inner.decode(b); }
  }
  (globalThis as any).TextDecoder = NoIcuDecoder;
  try {
    // UTF-8 without a BOM: the usual case, and the one that failed first
    assert.equal(decodeSubtitle(new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nمرحبا é 😀\n'), 'ara'), '1\n00:00:01,000 --> 00:00:02,000\nمرحبا é 😀\n');
    assert.equal(decodeSubtitle(new TextEncoder().encode('plain ascii')), 'plain ascii');
    // Old Arabic, Russian, French, Greek, Turkish code pages
    assert.equal(decodeSubtitle(Uint8Array.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]), 'ara'), 'مرحبا');
    assert.equal(decodeSubtitle(Uint8Array.from([0xcf, 0xf0, 0xe8]), 'rus'), 'При');
    assert.equal(decodeSubtitle(Uint8Array.from([0xe9, 0x41]), 'fre'), 'éA');
    assert.equal(decodeSubtitle(Uint8Array.from([0xc1, 0xe2]), 'gre'), 'Αβ');
    assert.equal(decodeSubtitle(Uint8Array.from([0xfe, 0xf0]), 'tur'), 'şğ');
    // Marks, and UTF-16 either way round
    assert.equal(decodeSubtitle(Uint8Array.from([0xef, 0xbb, 0xbf, 0x68, 0x69])), 'hi');
    assert.equal(decodeSubtitle(Uint8Array.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00])), 'hi');
    assert.equal(decodeSubtitle(Uint8Array.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69])), 'hi');
    // A language with a two-byte code page still loads (letters outside ASCII are wrong, the lines and times are right)
    const sjis = Uint8Array.from([0x31, 0x0a, 0x30, 0x30, 0x3a, 0x30, 0x30, 0x3a, 0x30, 0x31, 0x2c, 0x30, 0x30, 0x30, 0x20, 0x2d, 0x2d, 0x3e, 0x20, 0x30, 0x30, 0x3a, 0x30, 0x30, 0x3a, 0x30, 0x32, 0x2c, 0x30, 0x30, 0x30, 0x0a, 0x82, 0xa0]);
    assert.equal(parseSubtitles(decodeSubtitle(sjis, 'jpn')).length, 1);
    // A big old-code-page file (the stack must hold)
    const big = new Uint8Array(3 * 1024 * 1024).fill(0xe3);
    assert.equal(decodeSubtitle(big, 'ara').length, big.length);
  } finally {
    globalThis.TextDecoder = Real;
  }
});

test('isUtf8 tells UTF-8 from old code pages', async () => {
  const { isUtf8 } = await import('../src/core/subtitles.ts');
  assert.equal(isUtf8(new TextEncoder().encode('héllo مرحبا 😀 日本')), true);
  assert.equal(isUtf8(Uint8Array.from([0xe3, 0xd1, 0xcd])), false);
  assert.equal(isUtf8(Uint8Array.from([0xe9])), false, 'a lone Latin-1 byte');
  assert.equal(isUtf8(Uint8Array.from([0xe2, 0x82])), false, 'cut off in a character');
  assert.equal(isUtf8(Uint8Array.from([0xc0, 0x80])), false, 'overlong');
  assert.equal(isUtf8(Uint8Array.from([0xed, 0xa0, 0x80])), false, 'a surrogate');
  assert.equal(isUtf8(new Uint8Array(0)), true);
});

test('the code page tables agree with the native decoder', () => {
  for (const [label, lang] of [['windows-1256', 'ara'], ['windows-1251', 'rus'], ['windows-1253', 'gre'], ['windows-1254', 'tur'], ['windows-1250', 'pol'], ['windows-1255', 'heb'], ['windows-1252', 'fre']] as const) {
    const all = Uint8Array.from({ length: 128 }, (_, i) => 0x80 + i);
    // Same bytes through the table (a decoder that fails) and through the native one
    const Real = globalThis.TextDecoder;
    const native = new Real(label).decode(all);
    (globalThis as any).TextDecoder = class { constructor(l = 'utf-8') { if (l !== 'utf-8') throw new Error('no ICU'); } decode(b: Uint8Array) { return new Real('utf-8').decode(b); } };
    let table: string;
    try { table = decodeSubtitle(all, lang); } finally { globalThis.TextDecoder = Real; }
    assert.equal(table, native, label);
  }
});

// Black Clover as IMDb lists it: season 1 has 51 episodes, season 2 starts at the 52nd; season 0 holds a special
const BLACK_CLOVER = [
  { season: 0, episode: 1 },
  ...Array.from({ length: 51 }, (_, i) => ({ season: 1, episode: i + 1 })),
  ...Array.from({ length: 13 }, (_, i) => ({ season: 2, episode: i + 1 }))
];

test('a straight-through episode number becomes IMDb\'s season and episode', () => {
  assert.deepEqual(absoluteToSeasonEpisode(BLACK_CLOVER, 1), { season: 1, episode: 1 });
  assert.deepEqual(absoluteToSeasonEpisode(BLACK_CLOVER, 51), { season: 1, episode: 51 });
  assert.deepEqual(absoluteToSeasonEpisode(BLACK_CLOVER, 52), { season: 2, episode: 1 });
  assert.deepEqual(absoluteToSeasonEpisode(BLACK_CLOVER, 64), { season: 2, episode: 13 });
  assert.equal(absoluteToSeasonEpisode(BLACK_CLOVER, 65), null, 'past the last episode');
  assert.equal(absoluteToSeasonEpisode(BLACK_CLOVER, 0), null);
  assert.equal(absoluteToSeasonEpisode(BLACK_CLOVER, 1.5), null);
  assert.equal(absoluteToSeasonEpisode([], 1), null);
});

test('the list may come in any order, with the number under either name', () => {
  const shuffled = [{ season: 2, number: 1 }, { season: 1, episode: 2 }, { season: 1, episode: 1 }];
  assert.deepEqual(absoluteToSeasonEpisode(shuffled, 3), { season: 2, episode: 1 });
  assert.deepEqual(absoluteToSeasonEpisode(shuffled, 1), { season: 1, episode: 1 });
});

test('season and episode become the straight-through number', () => {
  assert.equal(seasonEpisodeToAbsolute(BLACK_CLOVER, 2, 1), 52);
  assert.equal(seasonEpisodeToAbsolute(BLACK_CLOVER, 1, 51), 51);
  assert.equal(seasonEpisodeToAbsolute(BLACK_CLOVER, 2, 99), null);
  assert.equal(seasonEpisodeToAbsolute(BLACK_CLOVER, 0, 1), null, 'specials are not counted');
  for (const n of [1, 25, 51, 52, 64]) {
    const se = absoluteToSeasonEpisode(BLACK_CLOVER, n)!;
    assert.equal(seasonEpisodeToAbsolute(BLACK_CLOVER, se.season, se.episode), n, 'both ways agree');
  }
});

test('an anime is told from a series that only has seasons', () => {
  assert.equal(looksLikeAnime({ genres: ['Animation', 'Action'], country: 'Japan' }), true);
  assert.equal(looksLikeAnime({ genre: ['Anime'], language: 'Japanese' }), true);
  assert.equal(looksLikeAnime({ genres: ['Animation', 'Comedy'], country: 'United States' }), false, 'The Simpsons');
  assert.equal(looksLikeAnime({ genres: ['Drama'], country: 'Japan' }), false);
  assert.equal(looksLikeAnime({}), false);
});

test('a fansub file is read as episode 52 and the lookup finds season 2 episode 1 for it', () => {
  const rel = parseReleaseName('[SubsPlease] Black Clover - 52 (1080p) [ABCD1234].mkv');
  assert.deepEqual(rel, { title: 'Black Clover', season: 1, episode: 52 });
  assert.deepEqual(absoluteToSeasonEpisode(BLACK_CLOVER, rel.episode!), { season: 2, episode: 1 });
  assert.equal(subtitlesPath('series', 'tt7322224:2:1', {}), '/subtitles/series/tt7322224%3A2%3A1.json');
});

test('the episodes per season are counted without specials', () => {
  assert.deepEqual(seasonSizes(BLACK_CLOVER), { 1: 51, 2: 13 });
  assert.deepEqual(seasonSizes([]), {});
});

test('IMDb\'s season split is found by asking which episodes exist', async () => {
  // Black Clover as OpenSubtitles files it: 50 + 51 + ...
  const sizes = [50, 51, 51, 18];
  let asks = 0;
  const has = async (s: number, e: number) => { asks++; return s >= 1 && s <= sizes.length && e >= 1 && e <= sizes[s - 1]; };
  assert.deepEqual(await splitByProbing(71, has), { season: 2, episode: 21 });
  assert.ok(asks < 20, `${asks} questions`);
  assert.deepEqual(await splitByProbing(50, has), { season: 1, episode: 50 });
  assert.deepEqual(await splitByProbing(51, has), { season: 2, episode: 1 });
  assert.deepEqual(await splitByProbing(152, has), { season: 3, episode: 51 });
  assert.deepEqual(await splitByProbing(153, has), { season: 4, episode: 1 });
  assert.equal(await splitByProbing(171, has), null, 'past the last episode');
  assert.equal(await splitByProbing(0, has), null);
});

test('the public search is asked with its names in alphabetical order', () => {
  assert.equal(legacySearchPath({ imdb: 'tt7441658', season: 2, episode: 20 }), '/search/episode-20/imdbid-7441658/season-2/sublanguageid-all');
  assert.equal(legacySearchPath({ hash: '269d3bff7327c684', size: 441163421 }), '/search/moviebytesize-441163421/moviehash-269d3bff7327c684/sublanguageid-all');
  assert.equal(legacySearchPath({ imdb: 'tt0903747', season: 1, episode: 6, hash: 'abcdabcdabcdabcd', size: 5 }),
    '/search/episode-6/imdbid-903747/moviebytesize-5/moviehash-abcdabcdabcdabcd/season-1/sublanguageid-all');
  assert.equal(legacySearchPath({}), null);
});

test('rows of the public search become options: other episodes and odd formats go, the exact file comes first', () => {
  const rows = [
    { IDSubtitleFile: '1', SubLanguageID: 'eng', SubDownloadLink: 'https://dl.opensubtitles.org/a.gz', SubDownloadsCnt: '900', SubFormat: 'srt', SeriesSeason: '2', SeriesEpisode: '20' },
    { IDSubtitleFile: '2', SubLanguageID: 'ara', SubDownloadLink: 'https://dl.opensubtitles.org/b.gz', SubDownloadsCnt: '5', MatchedBy: 'moviehash', SubFormat: 'srt', SeriesSeason: '2', SeriesEpisode: '20' },
    { IDSubtitleFile: '3', SubLanguageID: 'eng', SubDownloadLink: 'https://dl.opensubtitles.org/c.gz', SubFormat: 'srt', SeriesSeason: '2', SeriesEpisode: '21' },
    { IDSubtitleFile: '4', SubLanguageID: 'fre', SubDownloadLink: 'https://dl.opensubtitles.org/d.gz', SubFormat: 'sub', SeriesSeason: '2', SeriesEpisode: '20' },
    { IDSubtitleFile: '5', SubLanguageID: 'spa' }
  ];
  const got = parseLegacyRows(rows, { season: 2, episode: 20 });
  assert.deepEqual(got.map(o => [o.lang, o.url.slice(-4)]), [['ara', 'b.gz'], ['eng', 'a.gz']]);
  assert.deepEqual(parseLegacyRows('nope'), []);
});

test('a gzip-packed subtitle file is recognised', () => {
  assert.equal(isGzip(Uint8Array.from([0x1f, 0x8b, 8, 0])), true);
  assert.equal(isGzip(new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nHi')), false);
});

test('a subtitle inside a zip is unpacked and parsed', async () => {
  const { unzipSubtitle, isZip } = await import('../electron/zip.ts');
  const zip = Uint8Array.from(Buffer.from('UEsDBBQAAAAIALeIhV2sKpPYBAAAAAIAAAAKAAAAcmVhZG1lLnR4dMvIBABQSwMEFAAAAAgAt4iFXfyoRLM4AAAAVAAAABcAAABCbGFjay5DbG92ZXIuUzAyRTIwLnNydDPkMjCwAiFDHQMDAwVdXTsFqICRjqmBAZdHak5OvkJJRmpRKheXEUyxMbpiE5AAV3Bqcn5eChcAUEsBAhQDFAAAAAgAt4iFXawqk9gEAAAAAgAAAAoAAAAAAAAAAAAAAIABAAAAAHJlYWRtZS50eHRQSwECFAMUAAAACAC3iIVd/KhEszgAAABUAAAAFwAAAAAAAAAAAAAAgAEsAAAAQmxhY2suQ2xvdmVyLlMwMkUyMC5zcnRQSwUGAAAAAAIAAgB9AAAAmQAAAAAA', 'base64'));
  assert.equal(isZip(zip), true);
  const cues = parseSubtitles(decodeSubtitle(unzipSubtitle(zip)!));
  assert.deepEqual(cues.map(c => c.text), ['Hello there', 'Second']);
  assert.equal(unzipSubtitle(Uint8Array.from([1, 2, 3, 4, 5])), null);
});

// ─── subtitles shared in a party ──────────────────────────────────────────────

const srtOf = (n: number) => Array.from({ length: n }, (_, i) => {
  const t = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace('.', ',');
  return `${i + 1}\n${t(i * 3000 + 1000)} --> ${t(i * 3000 + 3500)}\nLine ${i} of the show: ${(i * 7919).toString(36)} ${(i * 104729).toString(36)} and some words\nto fill a second row ${i % 13}\n`;
}).join('\n');

test('a shared subtitle is checked before it is taken in', async () => {
  const { readSubtitlePayload } = await import('../src/core/shared-subs.ts');
  const text = srtOf(5);
  assert.ok(readSubtitlePayload({ id: 'a1', idx: 2, name: 'C:\\subs\\ep.srt', text }, 2));
  assert.equal(readSubtitlePayload({ id: 'a1', idx: 2, name: 'x', text }, 2)?.name, 'x');
  assert.equal(readSubtitlePayload({ id: 'a1', idx: 2, name: 'C:\\subs\\ep.srt', text }, 2)?.name, 'ep.srt');
  assert.equal(readSubtitlePayload({ id: 'a1', idx: 1, name: 'x', text }, 2), null, 'another episode');
  assert.equal(readSubtitlePayload({ id: 'bad id!', idx: 2, name: 'x', text }, 2), null);
  assert.equal(readSubtitlePayload({ id: 'a1', idx: 2, name: 'x', text: 'not a subtitle at all' }, 2), null);
  assert.equal(readSubtitlePayload({ id: 'a1', idx: 2, name: 'x', text: 'x'.repeat(400_000) }, 2), null, 'too large');
  assert.equal(readSubtitlePayload(null, 2), null);
  assert.equal(readSubtitlePayload({ id: 'a1', idx: 2, name: 'x', text: 5 }, 2), null);
});

test('the shared list keeps one of each file and cannot be flooded', async () => {
  const { addShared, forEpisode, MAX_SHARED, MAX_SHARED_PER_PERSON } = await import('../src/core/shared-subs.ts');
  const mk = (from: number, n: number, idx = 0) => ({ key: `${from}:${n}`, idx, name: `f${n}`, text: 'x', from, mine: false });
  let list: ReturnType<typeof addShared> = [];
  list = addShared(list, mk(1, 1));
  list = addShared(list, mk(1, 1));
  assert.equal(list.length, 1, 'the same file twice is one');
  for (let n = 2; n <= 6; n++) list = addShared(list, mk(1, n));
  assert.equal(list.filter(x => x.from === 1).length, MAX_SHARED_PER_PERSON, 'one person keeps their newest few');
  assert.deepEqual(list.map(x => x.name), ['f4', 'f5', 'f6']);
  for (let p = 2; p <= 9; p++) list = addShared(list, mk(p, 1));
  assert.ok(list.length <= MAX_SHARED);
  assert.equal(forEpisode([mk(1, 1, 0), mk(1, 2, 1)], 1).length, 1);
});

test('a whole episode of subtitles fits the party message, and arrives whole', async () => {
  const { encodeWatchSignal, WatchAssembler, WATCH } = await import('../src/core/watch-together.ts');
  const text = srtOf(700); // about 90 thousand characters, a long episode
  const packets = await encodeWatchSignal(WATCH.subtitle, { id: 'a1', idx: 0, name: 'ep.srt', text });
  assert.ok(packets.every(p => p.length <= 1000), 'every packet is under the 1000 bytes the server allows');
  assert.ok(packets.length <= 32, `${packets.length} packets`);
  const asm = new WatchAssembler();
  let got: { type: number; text?: string } | null = null;
  for (const p of packets) got = (await asm.push(1, p)) ?? got;
  assert.equal(got?.type, WATCH.subtitle);
  assert.equal(JSON.parse(got!.text!).text, text);
});

// ─── the OpenSubtitles login ──────────────────────────────────────────────────

const KEY32 = 'w5ED7o0cjQoDYBKLi82tmLeRoUXIRHPa';

test('a pasted OpenSubtitles login is read in the three shapes it may come in', async () => {
  const { parseLogin } = await import('../src/core/opensubtitles-login.ts');
  const want = { apiKey: KEY32, username: 'me', password: 'p@ss word' };
  assert.deepEqual(parseLogin(JSON.stringify(want)), want, 'the JSON of opensubtitles.json');
  assert.deepEqual(parseLogin(`apiKey: ${KEY32}\nusername: me\npassword: p@ss word`), want, 'name: value lines');
  assert.deepEqual(parseLogin(`API key = ${KEY32}\nUser=me\nPass = p@ss word`), want, 'other spellings');
  assert.deepEqual(parseLogin(`${KEY32}\nme\np@ss word`), want, 'three lines in order');
  assert.equal(parseLogin('me\np@ss word\nsomething'), null);
  assert.equal(parseLogin(JSON.stringify({ ...want, apiKey: 'short' })), null);
  assert.equal(parseLogin(JSON.stringify({ ...want, password: '' })), null);
  assert.equal(parseLogin(''), null);
});

test('API keys are picked out of a page of text, and hashes and ids are not taken for them', async () => {
  const { findApiKeys, cleanLogin } = await import('../src/core/opensubtitles-login.ts');
  const page = `Your consumers\nMy app  Key: ${KEY32}\nfile 269d3bff7327c684269d3bff7327c684 id 123456789012345678901234567890123 ${KEY32}`;
  assert.deepEqual(findApiKeys(page), [KEY32]);
  assert.deepEqual(findApiKeys('nothing here'), []);
  assert.equal(cleanLogin({ apiKey: ' ' + KEY32 + ' ', username: ' me ', password: ' x ' })?.password, ' x ', 'the password is kept as typed');
  assert.equal(cleanLogin({ apiKey: KEY32, username: '', password: 'x' }), null);
});
