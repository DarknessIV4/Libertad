// The disk side of the files of a group (electron/group-hub.ts keeps to node:crypto and the project's own files, so everything that touches the disk is here)
import { promises as fsp, openSync, closeSync, rmSync, existsSync, statSync, ftruncateSync, writev as writevCb, read as readCb } from 'node:fs';
import { createHash, type Hash } from 'node:crypto';
import { isAbsolute } from 'node:path';

export type FileHandle = fsp.FileHandle;
export const openForAppend = (p: string): number => openSync(p, 'a', 0o600);
export const openForWrite = (p: string): number => openSync(p, 'w', 0o600);
// A file written in several places at once (parts of it from different people): opened so that a write goes where it is told, which an
// append handle does not do. It is created if it is not there.
export const openForPlaced = (p: string): number => { closeSync(openSync(p, 'a', 0o600)); return openSync(p, 'r+'); };
export const cutTo = (fd: number, size: number): void => { try { ftruncateSync(fd, size); } catch { /* closed */ } };
export const closeFd = (fd: number): void => { try { closeSync(fd); } catch { /* closed */ } };
export const removeFile = (p: string): void => { try { rmSync(p, { force: true }); } catch { /* none */ } };
export const fileExists = (p: string): boolean => existsSync(p);
export const fileSize = (p: string): number => statSync(p).size;
export const openForRead = (p: string): Promise<FileHandle> => fsp.open(p, 'r');

// A file's size without blocking the event loop; null when it is not there
export const fileSizeAsync = (p: string): Promise<number | null> => fsp.stat(p).then(st => st.size, () => null);

// The size of a regular file at an absolute path (what a picked file is), null for anything else
export const regularFileSize = (p: unknown): Promise<number | null> =>
  typeof p === 'string' && isAbsolute(p) ? fsp.stat(p).then(st => (st.isFile() ? st.size : null), () => null) : Promise.resolve(null);

// ─── Writing without stopping the app ────────────────────────────────────────
// The old code wrote every received chunk with writeSync on the one event loop that also carries chat, voice and every other link,
// so each chunk was a small freeze. Here chunks are queued and written in the background, joined into long runs (a write that is
// already going on collects what arrives meanwhile, so the batch size follows the disk's speed by itself).

const MAX_RUN = 2 * 1024 * 1024;       // longest run that is joined into one write
const MAX_IOV = 64;                    // buffers per writev call (the system allows 1024; this is plenty)

const writevAt = (fd: number, bufs: Uint8Array[], pos: number): Promise<number> =>
  new Promise((res, rej) => writevCb(fd, bufs, pos, (e, n) => (e ? rej(e) : res(n))));

interface Run { pos: number; bufs: Uint8Array[]; len: number }

export class PlacedWriter {
  private runs: Run[] = [];
  private busy: Promise<void> | null = null;
  private waiters: (() => void)[] = [];
  private pressed = false;
  private closed = false;
  // Bytes queued and not yet on disk
  queued = 0;
  error: Error | null = null;

  // high / low: queued bytes at which `onPressure` is told to stop / go on feeding (the caller pauses the link)
  private fd: number;
  private high: number;
  private low: number;
  private onPressure?: (on: boolean) => void;
  constructor(fd: number, high = 16 * 1024 * 1024, low = 4 * 1024 * 1024, onPressure?: (on: boolean) => void) {
    this.fd = fd; this.high = high; this.low = low; this.onPressure = onPressure;
  }

  // The caller keeps no claim on `bytes` after this: they are written as they are, so they must not be changed (a chunk cut out of a
  // socket read is fine, a buffer that will be reused is not)
  add(bytes: Uint8Array, pos: number): void {
    if (this.error || this.closed || !bytes.length) return;
    const last = this.runs[this.runs.length - 1];
    if (last && last.pos + last.len === pos && last.len < MAX_RUN && last.bufs.length < MAX_IOV) {
      last.bufs.push(bytes);
      last.len += bytes.length;
    } else this.runs.push({ pos, bufs: [bytes], len: bytes.length });
    this.queued += bytes.length;
    if (!this.pressed && this.queued >= this.high) { this.pressed = true; this.onPressure?.(true); }
    if (!this.busy) this.busy = this.pump();
  }

  private async pump(): Promise<void> {
    try {
      while (this.runs.length && !this.error) {
        const run = this.runs.shift()!;
        let { pos } = run, bufs = run.bufs;
        while (bufs.length) {
          const n = await writevAt(this.fd, bufs, pos);
          // A short write: continue with what is left
          let left = n;
          while (bufs.length && left >= bufs[0].length) left -= bufs.shift()!.length;
          if (left && bufs.length) bufs[0] = bufs[0].subarray(left);
          if (!n && bufs.length) throw new Error('write made no progress');
          pos += n;
          this.queued -= n;
        }
        if (this.pressed && this.queued <= this.low) { this.pressed = false; this.onPressure?.(false); }
      }
    } catch (e) {
      this.error = e instanceof Error ? e : new Error(String(e));
      this.runs = [];
      this.queued = 0;
    } finally {
      this.busy = null;
      if (this.pressed) { this.pressed = false; this.onPressure?.(false); }
      const w = this.waiters; this.waiters = [];
      for (const f of w) f();
      // Something arrived after the loop looked last
      if (this.runs.length && !this.error && !this.busy) this.busy = this.pump();
    }
  }

  // Resolves when everything queued is on disk; rejects when a write failed
  async idle(): Promise<void> {
    while ((this.busy || this.runs.length) && !this.error) await new Promise<void>(r => { this.waiters.push(r); if (!this.busy && this.runs.length) this.busy = this.pump(); });
    if (this.error) throw this.error;
  }

  // Waits for what is queued, then refuses more. Never throws (the caller is giving up or finishing anyway)
  async close(): Promise<void> {
    this.closed = true;
    try { await this.idle(); } catch { /* reported through `error` */ }
  }
}

// ─── Hashing as the file goes by ─────────────────────────────────────────────
// SHA-256 of a file is taken while it is written, so nothing has to read it again when it is whole. Bytes that do not come in order
// (a second person's stretch of a download) are simply left for finish(), which reads only what was not seen, in big blocks, with the
// next block being read while the last one is hashed.

const READ_BLOCK = 2 * 1024 * 1024;

const readAt = (fd: number, buf: Uint8Array, len: number, pos: number): Promise<number> =>
  new Promise((res, rej) => readCb(fd, buf, 0, len, pos, (e, n) => (e ? rej(e) : res(n))));

export class PrefixHasher {
  private hash: Hash = createHash('sha256');
  // Bytes [0, pos) are in the hash
  pos = 0;
  private catching: Promise<void> | null = null;
  // Bytes that arrive while the part already on disk is being read: kept (up to a limit) and added once that is done
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private pendingEnd = 0;

  // A download that goes on from a part on disk: that part is read once, in the background
  catchUp(path: string, upTo: number): void {
    if (upTo <= 0) return;
    this.pendingEnd = upTo;
    this.catching = (async () => {
      const fh = await fsp.open(path, 'r');
      try { this.pos = await this.hashRange(fh, 0, upTo); } finally { await fh.close().catch(() => {}); }
      for (const b of this.pending) { this.hash.update(b); this.pos += b.length; }
    })().catch(() => { this.pos = 0; this.hash = createHash('sha256'); }).finally(() => { this.catching = null; this.pending = []; this.pendingBytes = 0; });
  }

  // `bytes` are the bytes of the file at `off`. True when they were taken into the hash.
  feed(off: number, bytes: Uint8Array): boolean {
    if (this.catching) {
      if (off !== this.pendingEnd || this.pendingBytes + bytes.length > 32 * 1024 * 1024) return false;
      this.pending.push(bytes);
      this.pendingBytes += bytes.length;
      this.pendingEnd += bytes.length;
      return true;
    }
    if (off !== this.pos) return false;
    this.hash.update(bytes);
    this.pos += bytes.length;
    return true;
  }

  // The digest of the file at `path`, which has `size` bytes and is completely written
  async finish(path: string, size: number): Promise<string> {
    if (this.catching) await this.catching;
    if (this.pos < size) {
      const fh = await fsp.open(path, 'r');
      try { this.pos = await this.hashRange(fh, this.pos, size); } finally { await fh.close().catch(() => {}); }
    }
    return this.hash.digest('hex');
  }

  private async hashRange(fh: fsp.FileHandle, from: number, to: number): Promise<number> {
    const fd = fh.fd;
    const bufs = [Buffer.allocUnsafe(READ_BLOCK), Buffer.allocUnsafe(READ_BLOCK)];
    let pos = from, flip = 0;
    let ahead: Promise<number> | null = to > pos ? readAt(fd, bufs[0], Math.min(READ_BLOCK, to - pos), pos) : null;
    while (ahead) {
      const n = await ahead;
      if (!n) break;
      const cur = bufs[flip];
      const nextPos = pos + n;
      flip ^= 1;
      // The next block is read while this one is hashed
      ahead = nextPos < to ? readAt(fd, bufs[flip], Math.min(READ_BLOCK, to - nextPos), nextPos) : null;
      this.hash.update(cur.subarray(0, n));
      pos = nextPos;
      // Let the loop breathe between blocks
      await new Promise<void>(r => setImmediate(r));
    }
    if (pos < to) throw new Error('file is shorter than expected');
    return pos;
  }
}

// A hash of a whole file in one go, for callers with no hasher at hand. Same reading as PrefixHasher.finish.
export async function sha256File(file: string): Promise<string> {
  const h = new PrefixHasher();
  return h.finish(file, fileSize(file));
}

// ─── Sending without emptying the pipe ───────────────────────────────────────
// `write()` says "full" as soon as 16 KB are queued and "drain" comes only when the queue is empty again, so waiting for it after every
// chunk lets the link run dry between chunks. The queue is let grow to SEND_HIGH instead and the sender waits only then, until it is
// down to SEND_LOW: the link always has something to carry, and memory stays small.
// (4 MiB / 1 MiB: on a fast link 512 KB is gone in a few milliseconds, which the check below can miss)
export const SEND_HIGH = 4 * 1024 * 1024;
export const SEND_LOW = 1024 * 1024;

interface Queued {
  writableLength: number;
  destroyed: boolean;
  on(ev: string, f: () => void): unknown;
  off(ev: string, f: () => void): unknown;
  once(ev: string, f: () => void): unknown;
}

// stop: asked now and then while waiting, so a send that was told to stop does not sit out a slow link first
export function waitForRoom(s: Queued, stop?: () => boolean): Promise<void> {
  if (s.destroyed || s.writableLength <= SEND_HIGH || stop?.()) return Promise.resolve();
  return new Promise<void>(res => {
    const done = () => { clearInterval(t); s.off('drain', check); s.off('close', done); res(); };
    const check = () => { if (s.destroyed || s.writableLength <= SEND_LOW || stop?.()) done(); };
    // 'drain' only comes when the queue is empty; the timer notices the low mark sooner
    const t = setInterval(check, 2);
    s.on('drain', check);
    s.once('close', done);
  });
}

// Reads size bytes of an open file in blocks, the next block being read while `each` works on the last one (hashing, queueing a write). A block
// is a buffer of its own, so `each` may keep it. Throws when the file turns out shorter than `size`.
export async function readBlocksAhead(fh: FileHandle, size: number, block: number, each: (b: Buffer, at: number) => void | Promise<void>): Promise<void> {
  const readNext = (at: number) => { const want = Math.min(block, size - at), buf = Buffer.allocUnsafe(want); return fh.read(buf, 0, want, at).then(r => ({ n: r.bytesRead, want, buf })); };
  let ahead: ReturnType<typeof readNext> | null = size > 0 ? readNext(0) : null;
  let at = 0;
  try {
    while (ahead) {
      const { n, want, buf } = await ahead;
      ahead = null;
      if (!n) throw new Error('file is shorter than it was');
      if (at + n < size) ahead = readNext(at + n);
      await each(n === want ? buf : buf.subarray(0, n), at);
      at += n;
    }
  } finally { await ahead?.catch(() => {}); }
}

// Memory for many small pieces cut from a few big blocks. Allocating a buffer for every 64 KB frame is slow in Electron (every allocation
// goes through the browser's memory rules, and the garbage collector has to be told about each one); one block of 2 MB serves 30 frames.
// A piece keeps its whole block alive until it is let go, which is short here (a frame on its way out, a chunk waiting for the disk).
export class Slab {
  private buf = new Uint8Array(0);
  private at = 0;
  private size: number;
  constructor(size = 2 * 1024 * 1024) { this.size = size; }
  take(n: number): Uint8Array {
    if (n > this.size / 4) return new Uint8Array(n);
    if (this.at + n > this.buf.length) { this.buf = new Uint8Array(this.size); this.at = 0; }
    const v = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return v;
  }
}

// One file-data frame, made in place with one copy of the data: [length u32][type][hash 32][offset f64][file size f64][data]
// (the layout rawFrame(type, hash + offset + size + data) gives, without building the body first)
export function fileDataFrame(type: number, hash: Uint8Array, offset: number, total: number, block: Uint8Array, at: number, n: number, slab?: Slab): Uint8Array {
  const out = slab ? slab.take(53 + n) : Buffer.allocUnsafe(53 + n);
  const v = new DataView(out.buffer, out.byteOffset, out.byteLength);
  v.setUint32(0, 49 + n);
  out[4] = type;
  out.set(hash, 5);
  v.setFloat64(37, offset);
  v.setFloat64(45, total);
  out.set(block.subarray(at, at + n), 53);
  return out;
}
