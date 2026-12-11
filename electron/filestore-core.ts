// Large received files are written as they arrive straight into the file the person picked
// (<name>.libertadpart beside it, renamed once the hash has been checked), so nothing is kept
// twice. Plain Node, no Electron, so the tests can drive it.
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Journal, pickChecks, verifyPieces, type JournalMeta, type LogIO, type PartIO, type Replayed } from '../src/core/resume-journal.ts';

export const PART_SUFFIX = '.libertadpart';
// Beside the part file: which pieces are safely in it (see core/resume-journal.ts)
export const JOURNAL_SUFFIX = '.libertadjournal';
// An unfinished download that nobody picks up again is not kept for ever
const RESUME_KEEP_MS = 14 * 24 * 3600 * 1000;

export type Failure = 'space' | 'toolarge' | 'error';
export type Begun = { ok: true } | { ok: false; reason: Failure; free?: number };
export type Moved = { ok: true; path: string } | { ok: false; reason: Failure; free?: number };
export type Where = { kind: 'saved'; path: string } | { kind: 'cache' } | null;
// A download picked up again: the pieces that are on disk (checked) and their digests, 32 bytes each in the same order
export type Resumed = { ok: true; resumed: { have: number[]; digests: Uint8Array } };

export interface FileStoreOptions {
  // Files received by older versions were kept here; they are only read, moved out and removed now
  cacheDir: () => string;
  // Which files were saved where, and which part files are still being written
  stateFile: () => string;
  platform?: string;
  // Free bytes on the volume holding a folder, or null when unknown (tests replace this)
  free?: (dir: string) => Promise<number | null>;
}

interface Target {
  final: string; part: string; size: number; hash: string; fh: FileHandle;
  // Only when the caller gave the piece size: the journal of what is safely on disk
  jpath?: string; jfh?: FileHandle; journal?: Journal; meta?: JournalMeta;
  // Pieces found on disk when this download was picked up again, to be read once more before the file is put in place
  resumed?: Replayed;
  cp: Promise<unknown>;
}
interface Saved { path: string; size: number; h: string }
interface Resumable { final: string; part: string; journal: string; size: number; hash: string; c: number; at: number }
interface State { saved: Record<string, Saved>; partial: string[]; resumable: Record<string, Resumable> }

const MAX_SAVED = 1000;
const okNum = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const MAX_RESUMABLE = 50;
const isRoot = (h: unknown): h is string => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);
const codeOf = (e: unknown): string | undefined => (e as { code?: string } | null)?.code;

export function classify(e: unknown): Failure {
  const c = codeOf(e);
  return c === 'ENOSPC' || c === 'EDQUOT' ? 'space' : c === 'EFBIG' ? 'toolarge' : 'error';
}

async function freeBytes(dir: string): Promise<number | null> {
  try {
    const s = await fs.statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

export function createFileStore(opts: FileStoreOptions) {
  const platform = opts.platform ?? process.platform;
  const free = opts.free ?? freeBytes;
  const targets = new Map<string, Target>();
  let state: State | null = null;
  let writing: Promise<unknown> = Promise.resolve();

  // Names in the cache are a hash of the file id, so a hostile id can never become a path
  const key = (id: string) => createHash('sha256').update(String(id)).digest('hex');
  const cachedPath = (id: string) => path.join(opts.cacheDir(), key(id) + '.bin');
  const cachedPart = (id: string) => path.join(opts.cacheDir(), key(id) + '.part');
  const exists = (p: string) => fs.stat(p).then(() => true, () => false);

  async function load(): Promise<State> {
    if (state) return state;
    const s: State = { saved: {}, partial: [], resumable: {} };
    try {
      const v = JSON.parse(await fs.readFile(opts.stateFile(), 'utf8'));
      if (v && typeof v === 'object') {
        for (const [id, e] of Object.entries(v.saved ?? {})) {
          const x = e as Partial<Saved>;
          if (typeof x?.path === 'string' && okNum(x.size) && typeof x.h === 'string') s.saved[id] = { path: x.path, size: x.size, h: x.h };
        }
        if (Array.isArray(v.partial)) s.partial = v.partial.filter((p: unknown) => typeof p === 'string');
        for (const [id, e] of Object.entries(v.resumable ?? {})) {
          const x = e as Partial<Resumable>;
          if (typeof x?.final === 'string' && typeof x.part === 'string' && typeof x.journal === 'string' && okNum(x.size) && typeof x.hash === 'string' && okNum(x.c) && okNum(x.at)) {
            s.resumable[id] = { final: x.final, part: x.part, journal: x.journal, size: x.size, hash: x.hash, c: x.c, at: x.at };
          }
        }
      }
    } catch { /* first run, or unreadable: start empty */ }
    // Another call may have finished first
    state ??= s;
    return state;
  }

  // One write at a time, through a temporary file, so a crash never leaves half a state file
  function persist(): void {
    writing = writing.then(async () => {
      if (!state) return;
      const file = opts.stateFile();
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      await fs.writeFile(tmp, JSON.stringify(state));
      await fs.rename(tmp, file);
    }).catch(() => {});
  }

  function remember(s: State, id: string, entry: Saved): void {
    delete s.saved[id];
    s.saved[id] = entry;
    const ids = Object.keys(s.saved);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_SAVED))) delete s.saved[old];
  }

  async function dropPartial(part: string): Promise<void> {
    const s = await load();
    if (s.partial.includes(part)) {
      s.partial = s.partial.filter(p => p !== part);
      persist();
    }
  }

  // Starts a download into finalPath: checks the drive there, creates the part file
  // pieceBytes: the size of a piece, which turns on the journal so the download can be picked up again after a restart
  async function begin(id: string, finalPath: string, size: number, hash: string, pieceBytes?: number): Promise<Begun> {
    // A retry of the same file starts clean
    await remove(id);
    if (!okNum(size) || size < 1) return { ok: false, reason: 'error' };
    const part = finalPath + PART_SUFFIX;
    const room = await free(path.dirname(finalPath));
    if (room != null && room < size) return { ok: false, reason: 'space', free: room };
    let fh: FileHandle;
    try {
      fh = await fs.open(part, 'w+');
    } catch (e) {
      return { ok: false, reason: classify(e) };
    }
    try {
      // NTFS zero-fills the gap when a write lands past the end, unless the file is sparse
      if (platform === 'win32') await new Promise<void>(r => execFile('fsutil', ['sparse', 'setflag', part], () => r()));
      // Pieces arrive out of order, so the file gets its size first. This is also where a drive that
      // cannot hold a file this large (FAT32) or is out of room says so, before anything is fetched.
      await fh.truncate(size);
    } catch (e) {
      const why = classify(e);
      if (why !== 'error') {
        await fh.close().catch(() => {});
        await fs.rm(part, { force: true }).catch(() => {});
        return { ok: false, reason: why };
      }
      // Anything else only means no preallocation; writes still work
    }
    const t: Target = { final: finalPath, part, size, hash, fh, cp: Promise.resolve() };
    targets.set(id, t);
    const s = await load();
    if (!s.partial.includes(part)) s.partial.push(part);
    if (okNum(pieceBytes) && pieceBytes > 0 && isRoot(hash)) {
      try {
        await fs.rm(finalPath + JOURNAL_SUFFIX, { force: true });
        const o = await openJournal(id, t, finalPath + JOURNAL_SUFFIX, pieceBytes);
        // A journal left by an earlier attempt would describe other data than this fresh, empty file
        if (!o.fresh) throw new Error('stale journal');
        s.resumable[id] = { final: finalPath, part, journal: t.jpath!, size, hash, c: pieceBytes, at: Date.now() };
        limitResumable(s);
      } catch {
        // No journal: the download works as before, it just cannot be picked up after a restart
        await closeJournal(t);
        if (t.jpath) await fs.rm(t.jpath, { force: true }).catch(() => {});
      }
    }
    persist();
    return { ok: true };
  }

  function limitResumable(s: State): void {
    const ids = Object.keys(s.resumable).sort((a, b) => s.resumable[a].at - s.resumable[b].at);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_RESUMABLE))) {
      const r = s.resumable[old];
      delete s.resumable[old];
      void fs.rm(r.part, { force: true }).catch(() => {});
      void fs.rm(r.journal, { force: true }).catch(() => {});
    }
  }

  // Opens the journal beside the part file and reads what it says is on disk
  async function openJournal(id: string, t: Target, jpath: string, c: number): Promise<{ state: Replayed; fresh: boolean }> {
    const meta: JournalMeta = { id, root: t.hash, size: t.size, pieceBytes: c, count: Math.ceil(t.size / c) };
    const jfh = await fs.open(jpath, 'a+');
    t.jpath = jpath;
    t.jfh = jfh;
    t.meta = meta;
    const log: LogIO = {
      read: async () => new Uint8Array(await fs.readFile(jpath)),
      append: async b => { await jfh.write(b); },
      truncate: len => jfh.truncate(len),
      sync: () => jfh.sync()
    };
    const part = partIO(t.fh);
    const o = await Journal.open(meta, log, part);
    t.journal = o.journal;
    return { state: o.state, fresh: o.fresh };
  }

  const partIO = (fh: FileHandle): PartIO => ({
    sync: () => fh.sync(),
    read: async (offset, length) => {
      const b = Buffer.alloc(length);
      const { bytesRead } = await fh.read(b, 0, length, offset);
      return new Uint8Array(b.buffer, b.byteOffset, bytesRead);
    }
  });

  async function closeJournal(t: Target): Promise<void> {
    await t.jfh?.close().catch(() => {});
    t.jfh = undefined;
    t.journal = undefined;
  }

  // Picks up a download that was stopped (app closed, crash, lost connection): no dialog, the same file as before.
  // Returns null when there is nothing usable, and the caller starts over. The pieces the journal names are checked
  // against the data file first (the ones recorded last and a sample, or all of them if any of those is wrong).
  async function resume(id: string, size: number, hash: string, pieceBytes: number): Promise<Resumed | null> {
    if (!okNum(size) || size < 1 || !okNum(pieceBytes) || pieceBytes < 1 || !isRoot(hash) || targets.has(id)) return null;
    const s = await load();
    const r = s.resumable[id];
    if (!r || r.size !== size || r.hash !== hash || r.c !== pieceBytes) return null;
    let fh: FileHandle | undefined;
    const t: Target = { final: r.final, part: r.part, size, hash, fh: undefined as unknown as FileHandle, cp: Promise.resolve() };
    try {
      const st = await fs.stat(r.part);
      if (!st.isFile() || st.size !== size) throw new Error('part file changed');
      fh = await fs.open(r.part, 'r+');
      t.fh = fh;
      const o = await openJournal(id, t, r.journal, pieceBytes);
      if (o.fresh) throw new Error('no journal');
      const meta = t.meta!;
      const rep = o.state;
      let bad = await verifyPieces(pickChecks(rep), meta, rep, partIO(fh));
      if (bad.length) {
        const all: number[] = [];
        for (let k = 0; k < meta.count; k++) if (rep.have[k]) all.push(k);
        bad = await verifyPieces(all, meta, rep, partIO(fh));
      }
      for (const k of bad) rep.have[k] = 0;
      const have: number[] = [];
      for (let k = 0; k < meta.count; k++) if (rep.have[k]) have.push(k);
      const digests = new Uint8Array(have.length * 32);
      have.forEach((k, i) => digests.set(rep.digests.subarray(k * 32, (k + 1) * 32), i * 32));
      t.resumed = rep;
      targets.set(id, t);
      r.at = Date.now();
      persist();
      return { ok: true, resumed: { have, digests } };
    } catch {
      await fh?.close().catch(() => {});
      await closeJournal(t);
      await remove(id);
      return null;
    }
  }

  // The pieces whose bytes have all been written (the caller waited for each write): make the data file durable, then record them
  async function checkpoint(id: string, pieces: number[], digests: Uint8Array): Promise<boolean> {
    const t = targets.get(id);
    if (!t) throw new Error('no destination');
    if (!t.journal || !t.meta) return true;
    const count = t.meta.count;
    if (digests.byteLength !== pieces.length * 32 || pieces.some(k => !okNum(k) || k >= count)) throw new Error('bad checkpoint');
    pieces.forEach((k, i) => {
      const d = digests.subarray(i * 32, (i + 1) * 32);
      t.journal!.record(k, d);
      // A piece found on disk earlier and fetched again since is judged by what it is now
      if (t.resumed?.have[k]) t.resumed.digests.set(d, k * 32);
    });
    const journal = t.journal;
    t.cp = t.cp.then(() => journal.flush());
    await t.cp;
    return true;
  }

  // Reads the pieces found on disk after a restart once more, against their records; returns the ones that are no longer right
  // (they are not trusted from here on, so the caller fetches them again)
  async function verify(id: string): Promise<number[]> {
    const t = targets.get(id);
    if (!t) throw new Error('no destination');
    if (!t.resumed || !t.meta) return [];
    const mine: number[] = [];
    for (let k = 0; k < t.meta.count; k++) if (t.resumed.have[k]) mine.push(k);
    await t.cp.catch(() => {});
    const bad = await verifyPieces(mine, t.meta, t.resumed, partIO(t.fh));
    for (const k of bad) t.resumed.have[k] = 0;
    return bad;
  }

  // Stops writing but keeps the part file and its journal for later (the connection was lost)
  async function suspend(id: string): Promise<boolean> {
    const t = targets.get(id);
    if (!t) return false;
    targets.delete(id);
    await t.cp.catch(() => {});
    await t.journal?.flush().catch(() => {});
    await t.fh.close().catch(() => {});
    await closeJournal(t);
    return true;
  }

  async function write(id: string, offset: number, bytes: Uint8Array): Promise<boolean> {
    const t = targets.get(id);
    if (!t) throw new Error('no destination');
    // Never past the size that was announced
    if (!okNum(offset) || offset + bytes.byteLength > t.size) throw new Error('bad write');
    const { bytesWritten } = await t.fh.write(bytes, 0, bytes.byteLength, offset);
    if (bytesWritten !== bytes.byteLength) throw new Error('short write');
    return true;
  }

  // The file is complete and checked: put it in place and return where it is
  async function finish(id: string): Promise<string> {
    const t = targets.get(id);
    if (!t) throw new Error('no destination');
    // Pieces found on disk after a restart were not hashed on their way in: they are read once more before the file counts
    if (t.resumed && t.meta) {
      const mine: number[] = [];
      for (let k = 0; k < t.meta.count; k++) if (t.resumed.have[k]) mine.push(k);
      if ((await verifyPieces(mine, t.meta, t.resumed, partIO(t.fh))).length) throw new Error('corrupt');
    }
    await t.cp.catch(() => {});
    await t.fh.close();
    await closeJournal(t);
    const st = await fs.stat(t.part);
    if (st.size !== t.size) throw new Error('wrong size');
    await fs.rename(t.part, t.final);
    targets.delete(id);
    const s = await load();
    if (t.jpath) await fs.rm(t.jpath, { force: true }).catch(() => {});
    delete s.resumable[id];
    s.partial = s.partial.filter(p => p !== t.part);
    remember(s, id, { path: t.final, size: t.size, h: t.hash });
    persist();
    return t.final;
  }

  // Drops an unfinished download and anything cached under the id. A file that was saved is the
  // person's own and is never touched here.
  async function remove(id: string): Promise<boolean> {
    const t = targets.get(id);
    if (t) {
      targets.delete(id);
      await t.cp.catch(() => {});
      await t.fh.close().catch(() => {});
      await closeJournal(t);
      await fs.rm(t.part, { force: true }).catch(() => {});
      if (t.jpath) await fs.rm(t.jpath, { force: true }).catch(() => {});
      await dropPartial(t.part);
    }
    // A stopped download that was kept for later (nothing is writing to it now)
    const s = await load();
    const kept = s.resumable[id];
    if (kept) {
      delete s.resumable[id];
      if (kept.part.endsWith(PART_SUFFIX)) await fs.rm(kept.part, { force: true }).catch(() => {});
      if (kept.journal.endsWith(JOURNAL_SUFFIX)) await fs.rm(kept.journal, { force: true }).catch(() => {});
      await dropPartial(kept.part);
      persist();
    }
    await fs.rm(cachedPart(id), { force: true }).catch(() => {});
    await fs.rm(cachedPath(id), { force: true }).catch(() => {});
    return true;
  }

  async function where(id: string, hash: string): Promise<Where> {
    const s = await load();
    const v = s.saved[id];
    if (v && v.h === hash) {
      const there = await fs.stat(v.path).then(st => st.isFile() && st.size === v.size, () => false);
      if (there) return { kind: 'saved', path: v.path };
      // Moved or deleted by the person: forget it
      delete s.saved[id];
      persist();
    }
    return (await exists(cachedPath(id))) ? { kind: 'cache' } : null;
  }

  async function savedPath(id: string): Promise<string | null> {
    return (await load()).saved[id]?.path ?? null;
  }

  // A file an older version cached goes to the chosen place and leaves the cache: moved, not copied
  async function moveOut(id: string, finalPath: string, hash: string): Promise<Moved> {
    const src = cachedPath(id);
    let size: number;
    try {
      size = (await fs.stat(src)).size;
    } catch {
      return { ok: false, reason: 'error' };
    }
    const tmp = finalPath + PART_SUFFIX;
    try {
      try {
        await fs.rename(src, finalPath);
      } catch (e) {
        if (codeOf(e) !== 'EXDEV') throw e;
        // Another drive: copy beside the target first, so a failure leaves the cached file intact
        const room = await free(path.dirname(finalPath));
        if (room != null && room < size) return { ok: false, reason: 'space', free: room };
        try {
          await fs.copyFile(src, tmp);
          await fs.rename(tmp, finalPath);
        } catch (e2) {
          await fs.rm(tmp, { force: true }).catch(() => {});
          throw e2;
        }
        await fs.rm(src, { force: true });
      }
    } catch (e) {
      return { ok: false, reason: classify(e) };
    }
    const s = await load();
    remember(s, id, { path: finalPath, size, h: hash });
    persist();
    return { ok: true, path: finalPath };
  }

  // At start: downloads do not survive a restart, so what they left behind is garbage
  async function sweep(): Promise<void> {
    const names = await fs.readdir(opts.cacheDir()).catch(() => [] as string[]);
    await Promise.all(names.filter(n => n.endsWith('.part')).map(n => fs.rm(path.join(opts.cacheDir(), n), { force: true }).catch(() => {})));
    const s = await load();
    // Downloads that kept a journal wait to be picked up again, for a while; the rest of what they left behind is garbage
    const keep = new Set<string>();
    let changed = false;
    for (const [id, r] of Object.entries(s.resumable)) {
      const fine = r.part.endsWith(PART_SUFFIX) && r.journal.endsWith(JOURNAL_SUFFIX) && Date.now() - r.at < RESUME_KEEP_MS
        && await exists(r.part) && await exists(r.journal);
      if (fine) { keep.add(r.part); continue; }
      delete s.resumable[id];
      changed = true;
      if (r.journal.endsWith(JOURNAL_SUFFIX)) await fs.rm(r.journal, { force: true }).catch(() => {});
    }
    // Only what this app made: the suffix is checked again here, whatever the state file says
    for (const p of s.partial) if (p.endsWith(PART_SUFFIX) && !keep.has(p)) await fs.rm(p, { force: true }).catch(() => {});
    if (s.partial.some(p => !keep.has(p))) {
      s.partial = s.partial.filter(p => keep.has(p));
      changed = true;
    }
    if (changed) persist();
  }

  return { begin, resume, checkpoint, verify, suspend, write, finish, remove, where, savedPath, moveOut, sweep, cachedPath, flush: () => writing };
}

export type FileStore = ReturnType<typeof createFileStore>;
