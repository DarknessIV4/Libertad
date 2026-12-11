import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createDeveloper, formatArgs, LogRing, type DhtInfo } from '../nodejs/src/developer.ts';

const dht: DhtInfo = { running: true, bootstrapped: true, host: '1.2.3.4', port: 4000, firewalled: false, randomized: false, online: 1, friends: 2 };

test('the log keeps the last lines only, and says how big it is', () => {
  const r = new LogRing(3);
  for (const l of ['a', 'bb', 'ccc', 'dddd']) r.push(l);
  assert.deepEqual(r.all(), ['bb', 'ccc', 'dddd']);
  assert.equal(r.bytes, 3 + 4 + 5);
  r.push('x\ny\n\nz');
  assert.deepEqual(r.tail(2), ['y', 'z'], 'a pushed text is split into lines, empty ones dropped');
  assert.equal(r.length, 3);
});

test('whatever console.log is given becomes one line without throwing', () => {
  assert.equal(formatArgs(['a', 1, { b: 2 }]), 'a 1 {"b":2}');
  assert.match(formatArgs([new Error('boom')]), /boom/);
  const loop: Record<string, unknown> = {}; loop.me = loop;
  assert.equal(typeof formatArgs([loop]), 'string');
  assert.equal(formatArgs([undefined]), 'undefined');
});

test('what the backend prints is kept as well as printed; info and debug only in verbose', () => {
  const printed: string[] = [];
  const fake = { log: (...a: unknown[]) => printed.push(`log ${a}`), info: (...a: unknown[]) => printed.push(`info ${a}`), warn: (...a: unknown[]) => printed.push(`warn ${a}`), error: (...a: unknown[]) => printed.push(`error ${a}`), debug: (...a: unknown[]) => printed.push(`debug ${a}`) };
  const dev = createDeveloper({ dataDir: () => os.tmpdir(), torrents: async () => null, dhtInfo: () => dht, now: () => 0 });
  dev.install(fake);
  dev.install(fake); // twice does not wrap twice
  fake.log('hello'); fake.error('[mobile] uncaught exception: nope'); fake.info('quiet');
  assert.equal(printed.length, 3, 'still printed (once each)');
  assert.deepEqual(dev.logTail(10).map(l => l.replace(/^\S+ /, '')), ['[log] hello', '[error] [mobile] uncaught exception: nope']);
  assert.equal(dev.setVerbose(true), true);
  fake.info('loud');
  assert.ok(dev.logTail(10).some(l => l.endsWith('[info] loud')));
  assert.equal(dev.crashes().list.length, 1, 'the uncaught line is a crash entry');
  assert.equal(dev.crashes().gpuRestarts, 0);
});

test('live numbers have the desktop shape, with the backend as the one process', () => {
  const dev = createDeveloper({ dataDir: () => os.tmpdir(), torrents: async () => null, dhtInfo: () => dht, uptime: () => 12.4 });
  const l = dev.live();
  assert.equal(l.processes.length, 1);
  assert.equal(l.processes[0].pid, process.pid);
  assert.ok(l.processes[0].memMB > 0 && l.processes[0].cpu >= 0);
  assert.ok(l.main.rss > 0 && l.main.heapTotal >= l.main.heapUsed);
  assert.ok(l.memTotal > 0 && l.memFree >= 0);
  assert.equal(l.appUptime, 12);
  assert.equal(l.load.length, 3);
});

test('activity counts uncaught errors and shows the torrents, or null when the engine never started', async () => {
  let started = false;
  const dev = createDeveloper({
    dataDir: () => os.tmpdir(), dhtInfo: () => dht,
    torrents: async () => (started ? { started: true, port: 6881, torrents: [{ name: 'x', peers: 3, down: 10, up: 1, ready: true }], transcodeJobs: 0 } : null)
  });
  assert.equal((await dev.activity()).torrents, null);
  started = true; dev.noteUncaught(); dev.noteUncaught();
  const a = await dev.activity();
  assert.equal(a.uncaught, 2);
  assert.equal(a.torrents?.torrents[0].peers, 3);
  assert.equal(a.windows, 0);
  assert.equal(a.verbose, false);
  const failing = createDeveloper({ dataDir: () => os.tmpdir(), dhtInfo: () => dht, torrents: async () => { throw new Error('x'); } });
  assert.equal((await failing.activity()).torrents, null, 'a failing engine does not break the page');
});

test('storage sorts the data folder into the desktop buckets', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dev-storage-'));
  try {
    await fs.mkdir(path.join(dir, 'torrents', 'a'), { recursive: true });
    await fs.writeFile(path.join(dir, 'torrents', 'a', 'v.mkv'), Buffer.alloc(1000));
    await fs.mkdir(path.join(dir, 'friend-profiles'));
    await fs.writeFile(path.join(dir, 'friend-profiles', 'p'), Buffer.alloc(200));
    await fs.writeFile(path.join(dir, 'identities.json'), Buffer.alloc(50));
    await fs.writeFile(path.join(dir, 'friends.json'), Buffer.alloc(7));
    const dev = createDeveloper({ dataDir: () => dir, torrents: async () => null, dhtInfo: () => dht });
    const s = await dev.storage();
    assert.equal(s.dir, dir);
    assert.equal(s.buckets.Torrents, 1000);
    assert.equal(s.buckets['Profile pictures cache'], 200);
    assert.equal(s.buckets.Identities, 50);
    assert.equal(s.buckets.Other, 7);
    assert.equal(s.total, 1257);
    const missing = await createDeveloper({ dataDir: () => path.join(dir, 'nope'), torrents: async () => null, dhtInfo: () => dht }).storage();
    assert.equal(missing.total, 0, 'a folder that is not there yet is empty, not an error');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('the report tells the runtime and passes the DHT through', () => {
  const dev = createDeveloper({ dataDir: () => '/data/libertad', torrents: async () => null, dhtInfo: () => dht });
  const r = dev.report();
  assert.equal(r.node, process.versions.node);
  assert.equal(r.userData, '/data/libertad');
  assert.equal(r.live.processes[0].pid, process.pid);
  assert.deepEqual(dev.dhtInfo(), dht);
  assert.equal(typeof dev.logText(), 'string');
});
