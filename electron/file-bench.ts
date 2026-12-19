// Settings > Developer > File sharing: runs the real pieces of a group file transfer (disk read, hashing, the writer, frames, the sender's queue) on a
// file the person picks, with a local socket in place of the internet. It measures what THIS computer can do; the speed of the link to
// another person is on top of that and is never faster than this.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { PrefixHasher, PlacedWriter, Slab, readBlocksAhead, openForPlaced, openForRead, closeFd, fileDataFrame, waitForRoom, regularFileSize, SEND_HIGH } from './group-file-io.ts';
import { FrameReader } from '../src/core/p2p-wire.ts';
import { DOOR, FILE_CHUNK } from '../src/core/group-wire.ts';

export interface BenchPhase { name: string; ms: number; mbps: number; lagMaxMs: number; lagP99Ms: number; cpuPct: number; note?: string }
export interface BenchResult {
  file: string;
  fileBytes: number;
  testedBytes: number;
  chunk: number;
  phases: BenchPhase[];
  verified: boolean;
  peakRssMB: number;
  cores: number;
  cpu: string;
  error?: string;
}

// What is being done now, for the page to show while it waits
let stage = '';
export const benchStage = (): string => stage;
let running = false;

const MB = 1024 * 1024;
const BLOCK = FILE_CHUNK * 32;

async function phase(name: string, bytes: number, fn: () => Promise<string | void>): Promise<BenchPhase> {
  stage = name;
  const lag = monitorEventLoopDelay({ resolution: 2 });
  lag.enable();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  let note: string | void;
  try { note = await fn(); } finally { lag.disable(); }
  const ms = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  return {
    name, ms: Math.round(ms), mbps: Math.round(bytes / MB / (ms / 1000) * 10) / 10,
    lagMaxMs: Math.round(lag.max / 1e5) / 10, lagP99Ms: Math.round(lag.percentile(99) / 1e5) / 10,
    cpuPct: Math.round((cpu.user + cpu.system) / 1000 / ms * 100), ...(note ? { note } : {})
  };
}

// Reads a stretch of a file the way an upload does (big blocks, the next one read while `each` works on the last)
async function readBlocks(file: string, size: number, each: (b: Buffer, at: number) => void | Promise<void>): Promise<void> {
  const fh = await openForRead(file);
  try { await readBlocksAhead(fh, size, 4 * MB, each); } finally { await fh.close().catch(() => {}); }
}

export async function runFileBench(file: unknown, limitBytes: unknown): Promise<BenchResult> {
  const cpus = os.cpus();
  const out: BenchResult = { file: typeof file === 'string' ? path.basename(file) : '', fileBytes: 0, testedBytes: 0, chunk: FILE_CHUNK, phases: [], verified: false, peakRssMB: 0, cores: cpus.length, cpu: cpus[0]?.model ?? '' };
  if (running) return { ...out, error: 'A test is already running.' };
  const total = await regularFileSize(file);
  if (total == null || !total) return { ...out, error: 'That is not a file this test can read.' };
  const limit = typeof limitBytes === 'number' && limitBytes > 0 ? limitBytes : total;
  const size = Math.min(total, Math.floor(limit));
  out.fileBytes = total; out.testedBytes = size;
  running = true;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'libertad-filetest-'));
  let rss = process.memoryUsage().rss;
  const rssTimer = setInterval(() => { rss = Math.max(rss, process.memoryUsage().rss); }, 50);
  try {
    const src = file as string;

    // 1. The disk alone (the file may be in the system's cache already: a second run of the same file shows the best case)
    out.phases.push(await phase('Read the file', size, () => readBlocks(src, size, () => {})));

    // 2. What the receiver does at the end of a download, or an upload that was not hashed on the way: SHA-256 of the whole file
    let digest = '';
    out.phases.push(await phase('Hash the file (SHA-256)', size, async () => { digest = await new PrefixHasher().finish(src, size); }));

    // 3. An upload as the desktop does it: read, hash as it goes, write to the group's store
    const up = path.join(dir, 'upload.bin');
    out.phases.push(await phase('Add the file (read, hash, write)', size, async () => {
      const fd = openForPlaced(up);
      const w = new PlacedWriter(fd);
      const h = createHash('sha256');
      const t = { tail: 0 };
      try {
        await readBlocks(src, size, async (b, at) => { h.update(b); w.add(b, at); if (w.queued >= 8 * MB) await w.idle(); });
        const t0 = performance.now(); await w.idle(); t.tail = performance.now() - t0;
      } finally { await w.close(); closeFd(fd); }
      if (h.digest('hex') !== digest) throw new Error('Hash differs after adding.');
      return `waited ${Math.round(t.tail)} ms for the last writes`;
    }));
    await fs.rm(up, { force: true });

    // 4. Framing alone, with no disk and no network: the sender builds each frame, the receiver cuts them out of a stream
    {
      const block = Buffer.alloc(BLOCK, 7), hash = Buffer.alloc(32, 1);
      const count = Math.max(1, Math.floor(size / BLOCK));
      out.phases.push(await phase('Build and read frames (memory only)', count * BLOCK, async () => {
        const reader = new FrameReader({ slab: true });
        const slab = new Slab();
        let frames = 0;
        for (let i = 0; i < count; i++) {
          for (let at = 0; at < BLOCK; at += FILE_CHUNK) {
            const f = fileDataFrame(DOOR.fileData, hash, i * BLOCK + at, size, block, at, Math.min(FILE_CHUNK, BLOCK - at), slab);
            const got = reader.push(f);
            if (!got || got.length !== 1) throw new Error('A frame was not read back.');
            frames++;
          }
          if (i % 8 === 7) await new Promise<void>(r => setImmediate(r));
        }
        return `${frames} frames of ${FILE_CHUNK / 1024} KB`;
      }));
    }

    // 5. The whole transfer between two ends in this process over a local socket: the sender as the app sends (read-ahead, frames, queue
    //    limits), the receiver as it receives (frames, hashing in order, the writer with its pause, the final check)
    const dst = path.join(dir, 'download.bin');
    out.phases.push(await phase('Send and receive (local socket)', size, async () => {
      const server = net.createServer();
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as net.AddressInfo).port;
      const fd = openForPlaced(dst);
      const done = new Promise<string>((res, rej) => {
        server.once('connection', sock => {
          const reader = new FrameReader({ slab: true });
          const hasher = new PrefixHasher();
          const w = new PlacedWriter(fd, undefined, undefined, on => (on ? sock.pause() : sock.resume()));
          let got = 0;
          sock.on('error', rej);
          sock.on('data', chunk => {
            const frames = reader.push(chunk);
            if (!frames) return rej(new Error('The receiver cut the link off (a frame was too big).'));
            for (const f of frames) {
              if (f.type !== DOOR.fileData) continue;
              const v = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
              const off = v.getFloat64(32), bytes = f.payload.subarray(48);
              hasher.feed(off, bytes); w.add(bytes, off); got += bytes.length;
            }
            if (got >= size) {
              sock.pause();
              void (async () => { await w.idle(); closeFd(fd); res(await hasher.finish(dst, size)); })().catch(rej);
            }
          });
        });
      });
      const sock = net.connect(port, '127.0.0.1');
      await new Promise<void>((r, j) => { sock.once('connect', r); sock.once('error', j); });
      const hash = Buffer.from(createHash('sha256').update('bench').digest());
      let blocks = 0;
      const slab = new Slab();
      await readBlocks(src, size, async (b, at) => {
        for (let o = 0; o < b.length; o += FILE_CHUNK) {
          sock.write(fileDataFrame(DOOR.fileData, hash, at + o, size, b, o, Math.min(FILE_CHUNK, b.length - o), slab));
          if (sock.writableLength > SEND_HIGH) await waitForRoom(sock);
        }
        blocks++;
      });
      const got = await done;
      sock.destroy(); server.close();
      out.verified = got === digest;
      if (!out.verified) throw new Error('The received file does not match.');
      return `${blocks} blocks, hash checked`;
    }));
  } catch (e) {
    out.error = (e as Error).message;
  } finally {
    clearInterval(rssTimer);
    out.peakRssMB = Math.round(rss / MB);
    running = false; stage = '';
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return out;
}
