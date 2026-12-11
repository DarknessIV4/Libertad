// What a download has safely on disk, so that it can stop (pause, closed app, crash, power cut) and carry on later.
//
// Two files sit side by side: the data file (pieces written at their positions, as the disk sink does today) and a small
// journal beside it. The journal is an append-only list of "piece k is in the data file and its SHA-256 is d". Pieces are
// hashed as they arrive already (files.svelte.ts keeps the digests in memory for the final root hash), so nothing is
// computed twice, and a resumed download also gets its digests back without re-reading the file.
//
// The one rule that makes it crash-safe: a record is appended only AFTER the data file has been synced past the piece.
// Whatever the operating system managed to write before a crash, the journal then never names a piece that is not on disk.
// A torn last record (half written) fails its checksum and is dropped. Pure of any file API: the two files are passed in
// as small interfaces, so the desktop main process, the Android backend and the Node tests each bring their own.
import { sha256 } from './file-transfer.ts';

export interface JournalMeta { id: string; root: string; size: number; pieceBytes: number; count: number }

export interface PartIO {
  // Makes everything written to the data file so far durable
  sync(): Promise<void>;
  read(offset: number, length: number): Promise<Uint8Array>;
}
export interface LogIO {
  read(): Promise<Uint8Array>;
  append(bytes: Uint8Array): Promise<void>;
  truncate(length: number): Promise<void>;
  sync(): Promise<void>;
}

const MAGIC = [0x4c, 0x42, 0x4a, 0x31]; // "LBJ1"
export const HEADER_BYTES = 100;
export const RECORD_BYTES = 40;

// ─── Checksums ───────────────────────────────────────────────────────────────

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const hexToBytes = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], x => parseInt(x, 16));

// ─── Format ──────────────────────────────────────────────────────────────────

export function encodeHeader(m: JournalMeta): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES);
  const v = new DataView(out.buffer);
  out.set(MAGIC, 0);
  v.setUint32(4, 1, false);
  out.set(new TextEncoder().encode(m.id.slice(0, 40)), 8);
  out.set(hexToBytes(m.root), 48);
  v.setBigUint64(80, BigInt(m.size), false);
  v.setUint32(88, m.pieceBytes, false);
  v.setUint32(92, m.count, false);
  v.setUint32(96, crc32(out.subarray(0, 96)), false);
  return out;
}

export function headerMatches(bytes: Uint8Array, m: JournalMeta): boolean {
  if (bytes.length < HEADER_BYTES) return false;
  const want = encodeHeader(m);
  for (let i = 0; i < HEADER_BYTES; i++) if (bytes[i] !== want[i]) return false;
  return true;
}

export function encodeRecord(k: number, digest: Uint8Array): Uint8Array {
  const out = new Uint8Array(RECORD_BYTES);
  const v = new DataView(out.buffer);
  v.setUint32(0, k, false);
  out.set(digest.subarray(0, 32), 4);
  v.setUint32(36, crc32(out.subarray(0, 36)), false);
  return out;
}

export interface Replayed {
  have: Uint8Array;
  digests: Uint8Array;      // count x 32, valid where have[k] = 1
  order: number[];          // pieces in the order they were recorded (the last ones are the ones to doubt after a crash)
  skipped: number;          // records that failed their checksum or named a piece that does not exist
  goodLength: number;       // the journal is whole up to here; the rest is a torn record
}

// null when the journal is not for this file (a different file, or too short to tell)
export function replay(bytes: Uint8Array, m: JournalMeta): Replayed | null {
  if (!headerMatches(bytes, m)) return null;
  const have = new Uint8Array(m.count), digests = new Uint8Array(m.count * 32);
  const order: number[] = [];
  let skipped = 0;
  const whole = Math.floor((bytes.length - HEADER_BYTES) / RECORD_BYTES);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let r = 0; r < whole; r++) {
    const at = HEADER_BYTES + r * RECORD_BYTES;
    const rec = bytes.subarray(at, at + RECORD_BYTES);
    const k = v.getUint32(at, false);
    if (crc32(rec.subarray(0, 36)) !== v.getUint32(at + 36, false) || k >= m.count) { skipped++; continue; }
    have[k] = 1;
    digests.set(rec.subarray(4, 36), k * 32);
    order.push(k);
  }
  return { have, digests, order, skipped, goodLength: HEADER_BYTES + whole * RECORD_BYTES };
}

// ─── The journal in use ──────────────────────────────────────────────────────

export class Journal {
  private queue: Uint8Array[] = [];
  private meta: JournalMeta;
  private log: LogIO;
  private part: PartIO;

  private constructor(meta: JournalMeta, log: LogIO, part: PartIO) {
    this.meta = meta;
    this.log = log;
    this.part = part;
  }

  // Opens the journal for this file. `fresh` is true when there was none that fits: nothing can be trusted then.
  static async open(meta: JournalMeta, log: LogIO, part: PartIO): Promise<{ journal: Journal; state: Replayed; fresh: boolean }> {
    const j = new Journal(meta, log, part);
    let state: Replayed | null = null;
    try { state = replay(await log.read(), meta); } catch { state = null; }
    if (!state) {
      await log.truncate(0);
      await log.append(encodeHeader(meta));
      await log.sync();
      return { journal: j, fresh: true, state: { have: new Uint8Array(meta.count), digests: new Uint8Array(meta.count * 32), order: [], skipped: 0, goodLength: HEADER_BYTES } };
    }
    // A torn last record is cut off so that new records line up
    const length = (await log.read()).length;
    if (length !== state.goodLength) { await log.truncate(state.goodLength); await log.sync(); }
    return { journal: j, fresh: false, state };
  }

  // Call once the piece's bytes have been written to the data file (the write has completed, not necessarily synced)
  record(k: number, digest: Uint8Array): void {
    this.queue.push(encodeRecord(k, digest));
  }

  get pending(): number { return this.queue.length; }

  // Syncs the data file first, then appends the records and syncs the journal. Every few seconds is plenty: after a crash
  // the pieces since the last flush are simply fetched again.
  async flush(): Promise<void> {
    if (!this.queue.length) return;
    const batch = this.queue;
    this.queue = [];
    await this.part.sync();
    const all = new Uint8Array(batch.length * RECORD_BYTES);
    batch.forEach((r, i) => all.set(r, i * RECORD_BYTES));
    await this.log.append(all);
    await this.log.sync();
  }
}

// ─── Trusting what is on disk ────────────────────────────────────────────────

// Which pieces to check before carrying on: the ones recorded last (nearest to a crash) and a random sample of the rest.
// Corruption that has nothing to do with a crash (a failing disk, a file edited by hand) is caught by the sample.
export function pickChecks(r: Replayed, recent = 32, sample = 32, random: () => number = Math.random): number[] {
  const chosen = new Set<number>(r.order.slice(-recent));
  const have: number[] = [];
  for (let k = 0; k < r.have.length; k++) if (r.have[k]) have.push(k);
  for (let i = 0; i < sample && chosen.size < have.length; i++) chosen.add(have[Math.floor(random() * have.length)]);
  return [...chosen].sort((a, b) => a - b);
}

// Reads the given pieces from the data file and compares them with the recorded digests; returns the ones that differ.
// For a deep check pass every piece (and report progress): the cost is reading the whole file once.
export async function verifyPieces(
  pieces: number[], m: JournalMeta, r: Replayed, part: PartIO, progress?: (done: number, of: number) => void
): Promise<number[]> {
  const bad: number[] = [];
  let done = 0;
  for (const k of pieces) {
    const length = Math.min(m.pieceBytes, m.size - k * m.pieceBytes);
    let ok = false;
    try {
      const data = await part.read(k * m.pieceBytes, length);
      if (data.length === length) {
        const d = await sha256(data);
        ok = d.every((b, i) => b === r.digests[k * 32 + i]);
      }
    } catch { ok = false; }
    if (!ok) bad.push(k);
    progress?.(++done, pieces.length);
  }
  return bad;
}

// A list of piece digests from any source is worth trusting if it hashes to the file's root hash (the `h` that every
// announcement carries). With it, each arriving piece can be checked at once, so a source that sends bad data is found
// and put aside by name, instead of the whole file failing at the end.
export async function acceptHashList(flat: Uint8Array, rootHex: string): Promise<boolean> {
  if (flat.length === 0 || flat.length % 32) return false;
  const d = await sha256(flat);
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('') === rootHex;
}
