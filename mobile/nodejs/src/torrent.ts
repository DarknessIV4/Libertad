import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createTorrentEngine, type TorrentEngine, type WtConstructor } from '../../../electron/torrent-core.ts';
import { absoluteEpisodeOf, fetchLimited, fetchSubtitle, findSubtitles } from '../../../electron/subtitles.ts';
import { findEpisodes } from '../../../electron/episodes.ts';
import { searchTitles, searchTorrents } from '../../../electron/search.ts';
import { normalizeMagnet, MAX_MAGNET, MAX_QUEUE } from '../../../src/core/torrent-meta.ts';
import type { Cue } from '../../../src/core/subtitles.ts';

// Torrent Together for Android: the desktop app's torrent engine (electron/torrent-core.ts), unchanged, running in nodejs-mobile.
//
// WebTorrent downloads, and the engine's small web server on 127.0.0.1 hands the file out with range requests, so seeking works
// while the file is still arriving. On the desktop the page plays that address in its own <video> and has ffmpeg convert what
// the page can not play. A phone has no ffmpeg and a WebView that decodes little, so the page hands the address to an
// EXTERNAL PLAYER (VLC, MX Player, mpv ...), the way Stremio does on Android: that player decodes everything (HEVC, AV1, DTS,
// AC3, any container) and shows the subtitles inside the file itself. No transcoder is given to the engine.
//
// The calls here have the names and arguments of the desktop app's `torrent` IPC (electron/torrent.ts), plus two for phones:
// `torrent.inspectFile` (the page picks the .torrent file; Node never sees a path) and `torrent.subtitleUrl` (an online subtitle
// served from here as .srt, because an external player takes an address, not text).

const MAX_TORRENT_FILE = 5 * 1024 * 1024;
const okStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const okIdx = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 65535;
const okHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);

// WebTorrent 3 (what the desktop app runs) needs Node 22; nodejs-mobile is Node 18. The build aliases `webtorrent-node18`
// to WebTorrent 2.8.x, which has the same API for everything torrent-core.ts uses and runs on Node 16+.
// The name is a literal, so the bundler includes the package; `utp: false` because uTP is a native addon that is not built for phones.
async function loadWebTorrent(): Promise<WtConstructor> {
  const WebTorrent: any = (await import('webtorrent-node18')).default;
  class PhoneClient extends WebTorrent {
    constructor(o: object = {}) { super({ ...o, utp: false }); }
  }
  return PhoneClient as unknown as WtConstructor;
}

// "00:01:02,500" for a number of milliseconds
function srtTime(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(t / 3600000))}:${p(Math.floor(t / 60000) % 60)}:${p(Math.floor(t / 1000) % 60)},${p(t % 1000, 3)}`;
}

// The cues as a SubRip file, with a byte order mark so that players that guess the text encoding guess UTF-8
export function toSrt(cues: readonly Cue[]): string {
  return '﻿' + cues.map((c, i) => `${i + 1}\r\n${srtTime(c.start)} --> ${srtTime(c.end)}\r\n${c.text.replace(/\r?\n/g, '\r\n')}\r\n`).join('\r\n');
}

export interface MobileTorrentOptions {
  // Where downloads live; wiped when the engine starts and stops
  root: string;
  loadClient?: () => Promise<WtConstructor>;
  metadataTimeoutMs?: number;
  // The subtitle download (the tests give their own)
  fetchSubtitle?: (url: string, lang: string) => Promise<Cue[]>;
}

export function createMobileTorrent(opts: MobileTorrentOptions) {
  const engine: TorrentEngine = createTorrentEngine({
    root: opts.root,
    loadClient: opts.loadClient ?? loadWebTorrent,
    metadataTimeoutMs: opts.metadataTimeoutMs,
    transcoder: null
  });

  // Whoever asked for a torrent owns it: a new page (the old one is gone) lets go of everything the old one had
  let owner: object = {};

  // ─── Subtitles as addresses ────────────────────────────────────────────────

  const subs = new Map<string, string>();
  let subServer: Promise<{ port: number; token: string; srv: http.Server }> | null = null;
  const ensureSubServer = () => (subServer ??= new Promise((resolve, reject) => {
    const token = randomBytes(18).toString('hex');
    const srv = http.createServer((req, res) => {
      const port = (srv.address() as AddressInfo).port;
      const m = /^\/([0-9a-f]{36})\/sub\/([0-9a-f]{16})\.srt$/.exec((req.url ?? '').split('?')[0]);
      const text = m && m[1] === token ? subs.get(m[2]) : undefined;
      // Same rule as the video's server: a name other than this computer's address (DNS rebinding) is not served
      if (req.headers.host !== `127.0.0.1:${port}` || (req.method !== 'GET' && req.method !== 'HEAD') || text === undefined) {
        res.writeHead(404);
        return void res.end();
      }
      const body = Buffer.from(text, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as AddressInfo).port, token, srv }));
  }));

  // ─── Calls ───────────────────────────────────────────────────────────────────

  const calls = {
    // A magnet link, a bare info hash or the address of a .torrent file
    'torrent.inspect': async (input: unknown) => {
      if (!okStr(input, 8192)) throw new Error('Paste a magnet link');
      const text = input.trim();
      if (/^https?:\/\//i.test(text)) return engine.inspect(await fetchLimited(text, MAX_TORRENT_FILE, 20000, true), owner);
      if (!normalizeMagnet(text)) throw new Error('That is not a magnet link, an info hash or the address of a .torrent file');
      return engine.inspect(text, owner);
    },

    // The bytes of a .torrent file the person picked (base64: the channel carries JSON)
    'torrent.inspectFile': async (b64: unknown) => {
      if (typeof b64 !== 'string' || !b64 || b64.length > Math.ceil(MAX_TORRENT_FILE * 4 / 3) + 8) throw new Error('That file is too large for a .torrent');
      const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
      // A .torrent file is a bencoded dictionary
      if (!bytes.length || bytes[0] !== 0x64) throw new Error('That is not a .torrent file');
      return engine.inspect(bytes, owner);
    },

    'torrent.play': (meta: unknown) => {
      const m = meta as { magnet?: unknown; fileIdx?: unknown; fileName?: unknown; size?: unknown } | null;
      if (!m || !okStr(m.magnet, MAX_MAGNET) || !okIdx(m.fileIdx)) throw new Error('bad request');
      return engine.play({
        magnet: m.magnet, fileIdx: m.fileIdx,
        fileName: typeof m.fileName === 'string' ? m.fileName.slice(0, 400) : undefined,
        size: typeof m.size === 'number' && Number.isSafeInteger(m.size) && m.size >= 0 ? m.size : undefined
      }, owner);
    },

    'torrent.stats': (infoHash: unknown, fileIdx: unknown) => {
      if (!okHash(infoHash) || !okIdx(fileIdx)) throw new Error('bad request');
      return engine.stats(infoHash, fileIdx);
    },

    'torrent.stop': (infoHash: unknown) => { if (okHash(infoHash)) engine.stop(infoHash, owner); },

    // The subtitles that fit the file: by its OpenSubtitles hash and by its name
    'torrent.subtitles': async (infoHash: unknown, fileIdx: unknown, query: unknown) => {
      if (!okHash(infoHash) || !okIdx(fileIdx)) throw new Error('bad request');
      const facts = await engine.fileFacts(infoHash, fileIdx);
      if (!facts) return [];
      return findSubtitles({ filename: facts.name, size: facts.size, hash: facts.hash, query: typeof query === 'string' ? query.slice(0, 200) : undefined });
    },

    'torrent.subtitleFile': (url: unknown, lang: unknown) => {
      if (!okStr(url, 2048)) throw new Error('bad request');
      return fetchSubtitle(url, typeof lang === 'string' ? lang.slice(0, 8) : '');
    },

    // An online subtitle as a local .srt address for the external player
    'torrent.subtitleUrl': async (url: unknown, lang: unknown): Promise<string> => {
      if (!okStr(url, 2048)) throw new Error('bad request');
      const cues = await (opts.fetchSubtitle ?? fetchSubtitle)(url, typeof lang === 'string' ? lang.slice(0, 8) : '');
      if (!cues.length) throw new Error('This subtitle file is empty');
      const srv = await ensureSubServer();
      const id = randomBytes(8).toString('hex');
      // Only a handful are kept: the person picks one, maybe changes their mind
      if (subs.size >= 8) subs.delete(subs.keys().next().value as string);
      subs.set(id, toSrt(cues));
      return `http://127.0.0.1:${srv.port}/${srv.token}/sub/${id}.srt`;
    },

    'torrent.findEpisodes': (filename: unknown, count: unknown, providers: unknown) => {
      if (!okStr(filename, 400) || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count >= MAX_QUEUE) throw new Error('bad request');
      return findEpisodes(filename, count, providers);
    },

    'torrent.absoluteEpisode': (filename: unknown) => {
      if (!okStr(filename, 400)) throw new Error('bad request');
      return absoluteEpisodeOf(filename);
    },

    'torrent.searchTitles': (query: unknown) => {
      if (!okStr(query, 200) || !query.trim()) throw new Error('Type a title to search for');
      return searchTitles(query);
    },

    'torrent.searchTorrents': (t: unknown, season: unknown, episode: unknown, providers: unknown) => {
      const x = t as { source?: unknown; id?: unknown; type?: unknown } | null;
      const source = x?.source, type = x?.type;
      const idOk = typeof x?.id === 'string' && (source === 'imdb' ? /^tt\d{1,10}$/.test(x.id) : source === 'kitsu' && /^\d{1,9}$/.test(x.id));
      const num = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 9999;
      if (!idOk || (type !== 'movie' && type !== 'series') || !num(season) || !num(episode)) throw new Error('bad request');
      return searchTorrents({ source: source as 'imdb' | 'kitsu', id: x!.id as string, type }, season as number, episode as number, providers);
    }
  };

  return {
    calls,
    // What Settings > Developer shows: the torrents held right now and the port
    debug: () => engine.debug(),
    // A new page took over: what the old one was downloading goes
    newPage() {
      engine.release(owner);
      owner = {};
      subs.clear();
    },
    async shutdown() {
      await engine.shutdown().catch(() => {});
      const s = subServer ? await subServer.catch(() => null) : null;
      s?.srv.close();
      s?.srv.closeAllConnections();
    }
  };
}

export type MobileTorrent = ReturnType<typeof createMobileTorrent>;
export type TorrentCallName = keyof MobileTorrent['calls'];
export const torrentRoot = (dataPath: string) => path.join(dataPath, 'libertad', 'torrents');
