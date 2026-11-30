import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import { build, aliases, external } from '../scripts/build-node.mjs';
import { createAndroidApi, type Bridge } from '../../src/lib/native-android.ts';

// Torrent Together on Android, end to end on a computer: the real backend bundle (what nodejs-mobile runs, with WebTorrent 2.x) is
// started as a child process, the real page-side code drives it over IPC, and a seeder and a tracker on this computer stand in for
// the swarm. The file is then read from the address that is handed to the external player, with range requests as a player makes them.
//
//   node --test mobile/test/torrent.test.ts
//   MOBILE_TEST_NODE=/path/to/node18 node --test mobile/test/torrent.test.ts    # the backend on Node 18, which is what the phone has

const within = <T>(p: Promise<T>, ms = 10000, what = 'the answer'): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms).unref())]);

// The seeder and the tracker are bundled the way the backend is (no native WebRTC addon needed), into a file in a temp folder
const seedBundle = path.join(await mkdtemp(path.join(os.tmpdir(), 'libertad-seed-')), 'seed.cjs');
await esbuild.build({
  stdin: { contents: "export { default as WebTorrent } from 'webtorrent-node18'; export { Server } from 'bittorrent-tracker'; export { default as createTorrent } from 'create-torrent';", resolveDir: path.join(import.meta.dirname, '..', '..'), loader: 'js' },
  outfile: seedBundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external, alias: aliases, logLevel: 'silent'
});
const { WebTorrent, Server: Tracker, createTorrent }: any = createRequire(import.meta.url)(seedBundle);

const MOVIE = Buffer.from(Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * 131 + (i >> 9) * 7) & 255));
const sha = (b: Uint8Array) => createHash('sha1').update(b).digest('hex');

let outDir = '';
let child: ChildProcess;
let api: ReturnType<typeof createAndroidApi>;
let tracker: any;
let seeder: any;
let magnet = '';
let infoHash = '';
const handlers = new Map<string, ((...args: any[]) => void)[]>();

function get(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, res => {
      const parts: Buffer[] = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  outDir = await mkdtemp(path.join(os.tmpdir(), 'libertad-mobile-tt-'));

  // A tracker (http) and a seeder that announces to it; no DHT, no local discovery, no outside
  tracker = new Tracker({ udp: false, http: true, ws: false, stats: false });
  await new Promise<void>(res => tracker.listen(0, '127.0.0.1', res));
  const announce = `http://127.0.0.1:${tracker.http.address().port}/announce`;
  seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false });
  // (WebTorrent 2.8's own seed() fails on this setup: the torrent file is made, then the folder is added, and it verifies and seeds)
  const file = path.join(outDir, 'Some.Show.S01E02.1080p.HEVC.DTS.mkv');
  await writeFile(file, MOVIE);
  const torrentFile: Buffer = await new Promise((res, rej) => createTorrent(file, { announce: [announce] }, (e: Error | null, b: Buffer) => e ? rej(e) : res(b)));
  const seeded: any = await new Promise(res => { const t = seeder.add(torrentFile, { path: outDir, announce: [announce] }, res); });
  await within(new Promise<void>(res => seeded.done ? res() : seeded.once('done', res)), 20000, 'the seeder to verify the file');
  infoHash = seeded.infoHash;
  // The tracker is told about the seeder by the seeder's own announce
  await new Promise<void>(res => (seeded.discovery.tracker ? setTimeout(res, 1500) : res()));
  magnet = `magnet:?xt=urn:btih:${infoHash}&dn=Some.Show&tr=${encodeURIComponent(announce)}`;

  const bundle = path.join(await build(path.join(outDir, 'nodejs')), 'index.js');
  child = fork(bundle, [], {
    execPath: process.env.MOBILE_TEST_NODE || process.execPath,
    env: { ...process.env, LIBERTAD_DATA_DIR: path.join(outDir, 'data') },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  child.on('message', (m: any) => { for (const fn of handlers.get(m.event) ?? []) fn(...m.args); });
  const bridge: Bridge = {
    on: async (event, fn) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    send: async (event, ...args) => { child.send({ event, args }); }
  };
  api = createAndroidApi(async () => bridge, { service: null, pickTorrent: async () => null });
});

after(async () => {
  child?.kill();
  await new Promise<void>(res => seeder ? seeder.destroy(() => res()) : res());
  await new Promise<void>(res => tracker ? tracker.close(() => res()) : res());
  await rm(outDir, { recursive: true, force: true });
});

test('a magnet link is looked up and its file list comes back to the page', { timeout: 60000 }, async () => {
  const info = await api.torrent.inspect(magnet);
  assert.equal(info.infoHash, infoHash);
  assert.equal(info.files.length, 1);
  assert.equal(info.files[0].name, 'Some.Show.S01E02.1080p.HEVC.DTS.mkv');
  assert.equal(info.files[0].length, MOVIE.length);
  assert.equal(info.defaultIndex, 0);
});

test('the file is served on a local address the way an external player reads it: whole, by range, by suffix, and refused for a foreign host name', { timeout: 60000 }, async () => {
  const play = await api.torrent.play({ magnet, fileIdx: 0 });
  assert.match(play.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{36}\/[0-9a-f]{40}\/0$/);
  assert.equal(play.length, MOVIE.length);

  // A player first asks for the head and the tail (an MKV's index sits at the end), then reads on from where the person seeks
  const head = await within(get(play.url, { Range: 'bytes=0-99999' }), 30000, 'the first bytes');
  assert.equal(head.status, 206);
  assert.equal(head.headers['content-range'], `bytes 0-99999/${MOVIE.length}`);
  assert.equal(head.headers['accept-ranges'], 'bytes');
  assert.equal(head.headers['content-type'], 'video/x-matroska');
  assert.ok(head.body.equals(MOVIE.subarray(0, 100000)));

  const tail = await within(get(play.url, { Range: 'bytes=-50000' }), 30000, 'the last bytes');
  assert.equal(tail.status, 206);
  assert.ok(tail.body.equals(MOVIE.subarray(MOVIE.length - 50000)));

  const middle = await within(get(play.url, { Range: 'bytes=700000-' }), 30000, 'a seek');
  assert.equal(middle.status, 206);
  assert.equal(sha(middle.body), sha(MOVIE.subarray(700000)));

  assert.equal((await get(play.url, { Range: `bytes=${MOVIE.length}-` })).status, 416);
  const headOnly = await get(play.url, {}, 'HEAD');
  assert.equal(headOnly.status, 200);
  assert.equal(Number(headOnly.headers['content-length']), MOVIE.length);
  assert.equal((await get(play.url, { Host: 'evil.example:80' })).status, 403, 'a web page lured to another name is not served');
  assert.equal((await get(play.url.replace(/\/[0-9a-f]{36}\//, '/' + '0'.repeat(36) + '/'))).status, 404, 'a wrong token is not served');

  const stats = await api.torrent.stats(infoHash, 0);
  assert.equal(stats.ready, true);
  assert.ok(stats.downloaded > 0);
});

test('a link whose file number is wrong plays the file of the same name and size', { timeout: 30000 }, async () => {
  const play = await api.torrent.play({ magnet, fileIdx: 7, fileName: 'Some.Show.S01E02.1080p.HEVC.DTS.mkv', size: MOVIE.length });
  const r = await within(get(play.url, { Range: 'bytes=10-19' }), 20000, 'a read through the remapped number');
  assert.equal(r.status, 206);
  assert.ok(r.body.equals(MOVIE.subarray(10, 20)));
});

test('what the page asks is checked in the backend', async () => {
  await assert.rejects(api.torrent.inspect('hello'), /not a magnet link/);
  await assert.rejects(api.torrent.play({ magnet: 'x', fileIdx: 0 }), /magnet|bad request/);
  await assert.rejects(api.torrent.stats('nothex', 0), /bad request/);
  await assert.rejects(api.torrent.findEpisodes('x.mkv', 0), /bad request/);
  await assert.rejects(api.torrent.searchTorrents({ source: 'imdb', id: 'nope', type: 'movie' }, 0, 0), /bad request/);
  await assert.rejects(api.backend.call('torrent.inspectFile', Buffer.from('not bencode').toString('base64')), /not a \.torrent file/);
});

test('a .torrent file the page picked is looked up too', { timeout: 60000 }, async () => {
  const bytes: Uint8Array = seeder.torrents[0].torrentFile;
  const picking = createAndroidApi(async () => ({
    on: async (event, fn) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    send: async (event, ...args) => { child.send({ event, args }); }
  }), { service: null, pickTorrent: async () => bytes });
  const info = await picking.torrent.openFile();
  assert.equal(info?.infoHash, infoHash);
  assert.equal(await api.torrent.stop(infoHash), undefined);
});

test('an online subtitle becomes a local .srt address (UTF-8 with a byte order mark), and nothing else is served there', async () => {
  const fakeCues = [{ start: 1500, end: 3250, text: 'Hola' }, { start: 3600000 + 61000, end: 3600000 + 62500, text: 'dos\nlíneas' }];
  // torrent.ts imports Electron's `net` (through electron/subtitles.ts): bundled with the same aliases as the backend
  const unit = path.join(outDir, 'torrent-unit.cjs');
  await esbuild.build({ entryPoints: [path.join(import.meta.dirname, '..', 'nodejs', 'src', 'torrent.ts')], outfile: unit, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external, alias: aliases, logLevel: 'silent' });
  const { createMobileTorrent, toSrt } = createRequire(import.meta.url)(unit);
  const t = createMobileTorrent({ root: path.join(outDir, 'unit'), fetchSubtitle: async () => fakeCues });
  try {
    const url = await t.calls['torrent.subtitleUrl']('https://example.com/a.srt', 'spa');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{36}\/sub\/[0-9a-f]{16}\.srt$/);
    const r = await get(url);
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /x-subrip/);
    const text = r.body.toString('utf8');
    assert.equal(text, toSrt(fakeCues));
    assert.ok(text.startsWith('﻿1\r\n00:00:01,500 --> 00:00:03,250\r\nHola\r\n'));
    assert.ok(text.includes('2\r\n01:01:01,000 --> 01:01:02,500\r\ndos\r\nlíneas\r\n'));
    assert.equal((await get(url, { Host: 'evil.example' })).status, 404);
    assert.equal((await get(url.replace(/\/sub\/[0-9a-f]{16}/, '/sub/0000000000000000'))).status, 404);
  } finally { await t.shutdown(); }
});

test('a page that reloads lets go of what the old one downloaded', { timeout: 30000 }, async () => {
  // The old page's torrent is playing ...
  await api.torrent.play({ magnet, fileIdx: 0 });
  assert.equal((await api.torrent.stats(infoHash, 0)).ready, true);
  // ... until a new page says hello with a new token
  const next = createAndroidApi(async () => ({
    on: async (event, fn) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    send: async (event, ...args) => { child.send({ event, args }); }
  }), { service: null });
  await next.platform.platformInfo();
  assert.equal((await next.torrent.stats(infoHash, 0)).ready, false);
});
