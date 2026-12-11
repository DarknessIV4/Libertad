// Checking each piece as it arrives, so a source that sends damaged data is found at once and by name.
//
// The file's hash `h` is SHA-256 over the digests of all its pieces (core/file-transfer.ts rootHash). So the list of
// piece digests can come from ANY source, even one that cannot be trusted: if the list hashes to `h` it is the right
// list (resume-journal.ts acceptHashList). With it, every piece is compared with its own digest when it arrives, and a
// source that sent a bad one is put aside, instead of the whole file failing at the end with nobody to blame.
//
// The list travels in chunks over a direct connection only (a few hundred digests per message), as FILE.hashReq and
// FILE.hashes. A client that does not know these messages does not answer, and the download goes on as before.
import { acceptHashList } from './resume-journal.ts';

// Digests per message: 512 x 32 bytes, which is about 22 KB as text and fits the signal limits
export const SUMS_CHUNK = 512;
// Below this the whole file is a few messages and the check at the end is as good
export const SUMS_MIN_PIECES = 16;

export function encodeDigests(flat: Uint8Array, from: number, n: number): string {
  const part = flat.subarray(from * 32, (from + n) * 32);
  let s = '';
  for (let i = 0; i < part.length; i += 8192) s += String.fromCharCode(...part.subarray(i, i + 8192));
  return btoa(s);
}

// null when it is not base64, or holds more than `max` digests, or is not a whole number of digests
export function decodeDigests(text: string, max: number): Uint8Array | null {
  if (text.length > Math.ceil(max * 32 / 3) * 4 + 4) return null;
  let bin: string;
  try { bin = atob(text); } catch { return null; }
  if (!bin.length || bin.length % 32) return null;
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

export type Accepted = 'more' | 'ok' | 'bad' | 'ignored';

// Collects the list from one source at a time, in order, and says when it is whole and right
export class SumsCollector {
  readonly count: number;
  private root: string;
  private flat: Uint8Array | null = null;
  got = 0;
  ok = false;

  constructor(count: number, root: string) {
    this.count = count;
    this.root = root;
  }

  // The next chunk to ask for, or null when there is nothing more to ask
  want(): { a: number; n: number } | null {
    return this.ok || this.got >= this.count ? null : { a: this.got, n: Math.min(SUMS_CHUNK, this.count - this.got) };
  }

  // Start again (the source changed or went quiet): a list is only trusted when it came whole from one source
  restart(): void {
    if (!this.ok) this.got = 0;
  }

  // 'bad': the whole list came and does not hash to the file's hash, so whoever sent it lied
  async accept(a: number, digests: Uint8Array): Promise<Accepted> {
    if (this.ok || a !== this.got || !digests.length || digests.length % 32) return 'ignored';
    const n = digests.length / 32;
    if (n > SUMS_CHUNK || a + n > this.count) return 'ignored';
    this.flat ??= new Uint8Array(this.count * 32);
    this.flat.set(digests, a * 32);
    this.got += n;
    if (this.got < this.count) return 'more';
    if (await acceptHashList(this.flat, this.root)) { this.ok = true; return 'ok'; }
    this.got = 0;
    return 'bad';
  }

  // true / false once the list is known to be right; null before that (nothing can be said yet)
  matches(k: number, digest: Uint8Array): boolean | null {
    if (!this.ok || !this.flat || k < 0 || k >= this.count) return null;
    const at = k * 32;
    for (let i = 0; i < 32; i++) if (this.flat[at + i] !== digest[i]) return false;
    return true;
  }

  // The right digests, for answering somebody else (only once known)
  list(): Uint8Array | null {
    return this.ok ? this.flat : null;
  }
}
