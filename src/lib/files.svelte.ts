// Files between Libertad clients (see core/file-transfer.ts): what this computer keeps,
// downloads in progress, and the pieces it sends to others. A download asks the sender and
// everyone else on the server who has the file, and splits the pieces between them. The pieces
// go straight from computer to computer over WebRTC; only requests and connection setup use
// Mumble. Where no direct connection can be made, the Mumble server carries the pieces as chat
// messages, limited by the server to about one a second. The file's hash comes with the
// announcement, so what arrives is checked either way.
import { cleanLimit, formatSize } from '../core/file-size.ts';
import {
  FILE, FILE_DATA_ID, MAX_FILE, MAX_PIECES, FileAssembler, Sender, pumpRouted, RateLimiter, uploadRate, encodeFileSignal, parseBody, okId, validMeta,
  pieceBytes, pieceCount, pieceSize, pieceForm, pieceMessage, parsePiece, encode15, decode15,
  fromRanges, sha256, rootHash, type FileMeta, type FileType
} from '../core/file-transfer.ts';
import { newId } from '../core/text-signal.ts';
import { FileP2P } from '../core/file-p2p.ts';
import { FetchPlan, SentLog, type SourceKind } from '../core/fetch-plan.ts';
import { SumsCollector, SUMS_CHUNK, SUMS_MIN_PIECES, encodeDigests, decodeDigests } from '../core/piece-sums.ts';
import { rtcConfig } from './ice.ts';
import type { Session } from './session.svelte.ts';
import { getBlob, putBlob, getData, putData, deleteBlob } from './blobstore.ts';
import { desktop, type FileBegin } from './native.ts';
import { formatBytes } from './html.ts';
import { setRateLimits, pluginDataSupported } from '../core/client.ts';
import { store } from './settings.svelte.ts';
import { ui } from './ui.svelte.ts';
import { sounds } from './audio/sounds.svelte.ts';
import { stills } from './still.svelte.ts';

export interface Transfer {
  state: 'idle' | 'finding' | 'loading' | 'paused' | 'ready' | 'failed';
  got: number;     // bytes so far
  rate: number;    // bytes per second, recently
  sources: number; // people sending it to us
  disk?: boolean;
  saved?: string;  // where a large file went: a path on the desktop, a file name in the browser
  error: string;
  url: string;     // once ready
  sending: number; // people we are sending it to
  peers: Uploading[]; // the same people, with how it is going for each
}

// One person downloading a file from this computer
export interface Uploading {
  session: number;
  name: string;
  rate: number; // bytes per second, over the last few seconds
  pct: number;  // 0 to 100: how much of what they asked this computer for has been sent
}

const BLANK: Transfer = { state: 'idle', got: 0, rate: 0, sources: 0, error: '', url: '', sending: 0, peers: [] };

// What this computer keeps of files it sent and received; the oldest go first
const KEEP_BYTES = 100 * 1024 ** 3;
const INDEX = 'files:index';
const MAX_SOURCES = 12;

// Files this big are not held as Blobs: they are written as they arrive straight into the file the
// person picked, so nothing is kept twice. The desktop app does that through its main process, a
// browser with the file picker through that. To test with a small file:
// localStorage.setItem('libertad.diskMin', '1000000') and restart.
function diskMin(): number {
  try { return Number(localStorage.getItem('libertad.diskMin')) || 256 * 1024 ** 2; } catch { return 256 * 1024 ** 2; }
}

// Where a large download goes as it arrives
interface Sink {
  write(offset: number, bytes: Uint8Array): Promise<unknown>;
  // Puts the finished file in place; returns where it is
  finish(): Promise<string>;
  // Drops what was written; safe to call more than once
  abort(): Promise<unknown>;
  // The desktop app only: these pieces are written in full, so make them durable and record them (digests 32 bytes each)
  checkpoint?(pieces: number[], digests: Uint8Array): Promise<unknown>;
  // The desktop app only: stop writing but keep the partial file, so Download can carry on from it
  suspend?(): Promise<unknown>;
  // The desktop app only: reads the pieces picked up from an earlier run once more; returns the ones that are wrong
  verify?(): Promise<number[]>;
}

// Pieces a stopped download had on disk when it was picked up again
interface Resumed { have: number[]; digests: Uint8Array }

type Picker = (o: { suggestedName: string }) => Promise<FileSystemFileHandle>;
const picker = (): Picker | null => {
  const f = (globalThis as { showSaveFilePicker?: Picker }).showSaveFilePicker;
  return typeof f === 'function' ? f.bind(globalThis) : null;
};
const useDisk = (meta: FileMeta): boolean => (!!desktop || !!picker()) && meta.s >= diskMin();
const fileName = (n: string) => n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200) || 'file';

const diskInit = (meta: FileMeta, sink: Sink | null) => {
  const n = sink ? pieceCount(meta) : 0;
  const count = pieceCount(meta);
  return {
    disk: !!sink, sink, have: new Uint8Array(n), flat: new Uint8Array(count * 32), tail: Promise.resolve() as Promise<unknown>, wfail: false,
    fresh: [] as number[], saving: false, hashed: new Uint8Array(count), by: new Int32Array(count).fill(-1)
  };
};
const hasPiece = (d: Download, k: number): boolean => (d.disk ? d.have[k] === 1 : !!d.parts[k]);
// An older version also cached large files in the app's folder
type KeptDisk = Kept & { disk?: boolean };

// Opt-in faster sending for servers where you raised messagelimit / messageburst.
setRateLimits(500, 200);
// How long answers to "who has it" may take
const FIND_MS = 3000;
// A paused download asks who has the file again this often, and picks up when somebody answers
const REASK_MS = 15000;
// A source that does not answer a request for the digest list in this long is not asked again (an older client never answers)
const SUMS_WAIT_MS = 15000;
const isRoot = (h: string) => /^[0-9a-f]{64}$/.test(h);
// A piece sent on a direct connection is left out of requests for this long (a round trip and a lease change take well under it)
const SENT_TTL_MS = 8000;
// Requests this long are not checked: they come from a client that asks for everything at once, which has no repeats to cut
const SENT_CHECK_MAX = 4096;
// Murmur allows 15 plugin messages at once and 4 a second; text channels use some of that
const BURST = 4;
const PER_SECOND = 1.5;

interface Kept extends FileMeta { at: number }

// Digest lists of files this computer has, for answering FILE.hashReq (the newest few)
const sumsCache = new Map<string, Promise<Uint8Array | null>>();
function rememberSums(id: string, p: Promise<Uint8Array | null>): void {
  sumsCache.delete(id);
  sumsCache.set(id, p);
  for (const old of [...sumsCache.keys()].slice(0, Math.max(0, sumsCache.size - 16))) sumsCache.delete(old);
}

interface Download {
  s: Session;
  meta: FileMeta;
  count: number;
  parts: (Blob | undefined)[];
  digests: Promise<Uint8Array>[];
  disk: boolean;
  sink: Sink | null;
  have: Uint8Array;
  flat: Uint8Array;
  tail: Promise<unknown>;
  wfail: boolean;
  // Pieces written in full since the last checkpoint, and whether one is going out
  fresh: number[];
  saving: boolean;
  // flat holds each piece's digest once hashed[k] is 1 (disk and memory alike); by[k] is who sent it, -1 when unknown
  hashed: Uint8Array;
  by: Int32Array;
  // The list of piece digests, which lets each piece be checked as it arrives (null for a small file)
  sums: SumsCollector | null;
  sumsAsk: { from: number; a: number; at: number; wait: number } | null;
  sumsTried: Set<number>;
  // Pieces from an earlier run are on disk and have not been read again yet
  unread: boolean;
  // The file's hash did not come out: the list of digests is fetched over any road to find which pieces are wrong
  repairing: boolean;
  repairs: number;
  // Sources that sent a piece that did not match: nothing is asked of them, and they are not let back in
  banned: Set<number>;
  got: number;
  bytes: number;
  // Who may send us pieces (anyone in here is accepted); what each is asked for is decided by the plan
  sources: Set<number>;
  plan: FetchPlan;
  // Nobody is sending: what arrived stays (the file as written so far), and a click or an answer to "who has it" goes on
  paused: boolean;
  askAt: number;
  findUntil: number;
  timer: ReturnType<typeof setInterval>;
  rateFrom: { at: number; bytes: number };
}

// The upload speed limit from the settings, shared by everything this computer sends
const limiter = new RateLimiter(() => uploadRate(Number(store.settings.uploadLimit) || 0));
// How long a request waits for the direct connection before the server carries the pieces
const DIRECT_MS = 6000;
// A file that can only travel directly (a profile picture, or pieces too big for this server's messages) has no other road, so the
// request waits for the connection as long as it may take to come up (finding the addresses on both sides, then the checks)
const DIRECT_ONLY_MS = 18000;

// STUN and relay servers for direct connections: the ones in Settings, like everything else that connects directly
const p2pConfig = rtcConfig;

interface Runtime {
  assembler: FileAssembler;
  sender: Sender;
  p2p: FileP2P;
  // What went out on each direct connection, so a request written before the receiver saw a piece arrive does not make us send it again
  sentLog: SentLog;
  // Newest request per person and file, so a late answer to an old one does not replace it
  wantSeq: Map<string, number>;
  pumping: boolean;
  queue: { to: number[]; packet: Uint8Array; boot: boolean; only: boolean }[];
  level: number;
  levelAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  // What has gone out to each person, per file, for the hover list on the card
  ups: Map<string, Map<number, Upload>>;
  upTimer: ReturnType<typeof setInterval> | undefined;
  upShown: Map<string, number>;
}

interface Upload { pieces: number; bytes: number; samples: { at: number; bytes: number }[] }
// The speed shown is the average over this long, so it does not jump with every piece
const RATE_WINDOW = 5000;

// Only types the app can show are kept as such; anything else (HTML, SVG) stays inert data
// even if someone opens it, because object URLs carry the app's own origin
export function safeType(type: string): string {
  return /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/[\w.+-]+|audio\/[\w.+-]+)$/.test(type) ? type : 'application/octet-stream';
}

export function fileKind(meta: FileMeta): 'image' | 'video' | 'audio' | null {
  const t = safeType(meta.m);
  return t.startsWith('image/') ? 'image' : t.startsWith('video/') ? 'video' : t.startsWith('audio/') ? 'audio' : null;
}

class Files {
  transfers = $state<Record<string, Transfer>>({});
  // Bytes kept on this computer, once looked at
  usage = $state<number | null>(null);

  private runtimes = new WeakMap<Session, Runtime>();
  private downloads = new Map<string, Download>();
  // Files at hand this run: sent from here, received, or read back from storage
  private local = new Map<string, { meta: FileMeta; blob: Blob }>();
  private index: Kept[] | null = null;
  private checked = new Set<string>();
  // Files whose Save dialog is open
  private choosing = new Set<string>();

  // Plugin data needs a 1.4 server; older ones would not pass the requests on
  supported(s: Session): boolean {
    void s.tick; // reactive: the server version can arrive after login
    return !!s.client && pluginDataSupported(s.client.serverVersionNum);
  }

  private set(id: string, patch: Partial<Transfer>): void {
    this.transfers[id] = { ...(this.transfers[id] ?? BLANK), ...patch };
  }

  // Files that travel only over direct connections between clients (profile pictures, banners, cards): never
  // sent through the server, and not asked about there
  p2pOnly = new Set<string>();

  // Files other people's profiles show, counted per holder. The last one to let go frees the bytes and the object URL.
  private holds = new Map<string, number>();
  hold(id: string): void { this.holds.set(id, (this.holds.get(id) ?? 0) + 1); }
  release(id: string): void {
    const n = (this.holds.get(id) ?? 0) - 1;
    if (n > 0) { this.holds.set(id, n); return; }
    this.holds.delete(id);
    this.drop(id);
  }

  // Lets go of the copy this run holds in memory (the Blob and its object URL, which pins it). What was kept in storage
  // stays, so a card that is drawn again gets the file back through check().
  private drop(id: string): void {
    const t = this.transfers[id];
    if (!t || t.state !== 'ready' || this.downloads.has(id) || this.choosing.has(id) || t.sending) return;
    if (t.url) { URL.revokeObjectURL(t.url); stills.forget(t.url); }
    this.local.delete(id);
    this.checked.delete(id);
    delete this.transfers[id];
  }

  // The window is hidden and its view taken down: the pictures and videos it showed are let go of, but only those that are
  // safely in storage (so they can come back) and not held by a profile
  suspend(): void {
    const stored = new Set((this.index ?? []).map(k => k.i));
    for (const id of Object.keys(this.transfers)) {
      if (!this.holds.has(id) && stored.has(id) && this.transfers[id]?.url) this.drop(id);
    }
  }

  // The direct channel to this person: made when missing, and used for their profile
  profileLink(s: Session, peer: number): void {
    void this.runtime(s).p2p.connect(peer, 'bprofile');
  }
  sendProfile(s: Session, peer: number, text: string): void {
    this.runtime(s).p2p.sendProfile(peer, text);
  }
  openPeers(s: Session): number[] {
    return this.runtime(s).p2p.openPeers();
  }

  // ─── Kept files ─────────────────────────────────────────────────────────────

  private async loadIndex(): Promise<Kept[]> {
    if (this.index) return this.index;
    let list: Kept[] = [];
    try {
      const v = await getData<Kept[]>(INDEX);
      if (Array.isArray(v)) list = v.filter(k => validMeta(k) && typeof k.at === 'number');
    } catch { /* storage unavailable */ }
    // Another call may have finished first
    this.index ??= list;
    this.usage = this.index.reduce((n, k) => n + k.s, 0);
    return this.index;
  }

  private async keep(meta: FileMeta, blob: Blob): Promise<void> {
    try {
      const index = await this.loadIndex();
      await putBlob('file:' + meta.i, blob);
      const list = [...index.filter(k => k.i !== meta.i), { ...meta, at: Date.now() }];
      let total = list.reduce((n, k) => n + k.s, 0);
      // Files used this run stay; the rest goes oldest first
      for (const k of [...list]) {
        if (total <= KEEP_BYTES) break;
        if (this.local.has(k.i)) continue;
        if ((k as KeptDisk).disk) await desktop?.files.remove(k.i).catch(() => {});
        else await deleteBlob('file:' + k.i).catch(() => {});
        list.splice(list.indexOf(k), 1);
        total -= k.s;
      }
      this.index = list;
      this.usage = total;
      await putData(INDEX, list);
    } catch { /* storage unavailable: the file is still here until the app closes */ }
  }

  private async find(id: string): Promise<{ meta: FileMeta; blob: Blob } | null> {
    const at = this.local.get(id);
    if (at) return at;
    const kept = (await this.loadIndex()).find(k => k.i === id);
    if (!kept) return null;
    try {
      const blob = await getBlob('file:' + id);
      if (!blob) return null;
      const { at: _, ...meta } = kept;
      const found = { meta, blob };
      this.local.set(id, found);
      return found;
    } catch {
      return null;
    }
  }

  // The bytes of a file this computer has (sent or received), or null
  async blobOf(id: string): Promise<Blob | null> {
    return (await this.find(id))?.blob ?? null;
  }

  private ready(meta: FileMeta, blob: Blob): void {
    this.local.set(meta.i, { meta, blob });
    const url = this.transfers[meta.i]?.url || URL.createObjectURL(new Blob([blob], { type: safeType(meta.m) }));
    this.set(meta.i, { state: 'ready', got: meta.s, url, error: '', rate: 0, sources: 0 });
  }

  // Shows a file as ready when this computer has it
  async check(meta: FileMeta): Promise<void> {
    if (this.checked.has(meta.i)) return;
    this.checked.add(meta.i);
    const kept = (await this.loadIndex()).find(k => k.i === meta.i) as KeptDisk | undefined;
    if (desktop && (useDisk(meta) || kept?.disk) && !this.downloads.has(meta.i)) {
      const at = await desktop.files.where(meta.i, meta.h).catch(() => null);
      if (!this.downloads.has(meta.i)) {
        if (at?.kind === 'saved') return this.readyDisk(meta, at.path);
        if (at?.kind === 'cache' && kept?.disk && kept.h === meta.h) return this.readyDisk(meta);
      }
    }
    const found = await this.find(meta.i);
    if (found && found.meta.h === meta.h && !this.downloads.has(meta.i)) this.ready(found.meta, found.blob);
  }

  async measure(): Promise<void> {
    await this.loadIndex();
  }

  async clear(): Promise<void> {
    const index = await this.loadIndex();
    for (const k of index) {
      if ((k as KeptDisk).disk) await desktop?.files.remove(k.i).catch(() => {});
      else await deleteBlob('file:' + k.i).catch(() => {});
    }
    this.index = [];
    this.usage = 0;
    await putData(INDEX, []).catch(() => {});
    // What is on screen stays usable until the app closes
  }

  // ─── Sending a file ─────────────────────────────────────────────────────────

  // Hashes the file and keeps it at hand for whoever asks. Returns the announcement details
  // or why it cannot be sent.
  // stable: the id comes from the content, so sharing the same file again (a banner, on every
  // connect) gives the same id and people who have it already do not fetch it again
  async share(s: Session, file: File, progress: (fraction: number) => void, stable = false): Promise<FileMeta | string> {
    const client = s.client;
    if (!client) return 'Not connected.';
    if (!this.supported(s)) return `${file.name}: sending files needs a server running Mumble 1.4 or newer`;
    if (!file.size) return `${file.name}: the file is empty`;
    const most = cleanLimit(store.settings.maxFileSize);
    if (file.size > most || file.size > MAX_FILE) return `${file.name}: too large (at most ${formatSize(most)}, Settings > Networking)`;
    const c = pieceBytes(client.config);
    if (c < 1500) return `${file.name}: this server's message limit is too small for files`;
    const count = pieceCount({ s: file.size, c });
    if (count > MAX_PIECES) return `${file.name}: too large for this server's message limits`;
    const digests: Uint8Array[] = [];
    try {
      for (let k = 0; k < count; k++) {
        digests.push(await sha256(new Uint8Array(await file.slice(k * c, (k + 1) * c).arrayBuffer())));
        if (k % 16 === 0) progress(k / count);
      }
    } catch {
      return `${file.name}: could not be read`;
    }
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(file.type) && file.type.length <= 100 ? file.type : '';
    const h = await rootHash(digests);
    const meta = validMeta({ i: stable ? 'b' + h.slice(0, 24) : newId(), n: file.name.slice(0, 255) || 'file', s: file.size, m: type, c, h });
    if (!meta) return `${file.name}: cannot be sent`;
    this.checked.add(meta.i);
    if (stable) this.p2pOnly.add(meta.i);
    // Whoever downloads it may ask for the digest list; it is known already
    const flat = new Uint8Array(digests.length * 32);
    digests.forEach((x, i) => flat.set(x, i * 32));
    rememberSums(meta.i, Promise.resolve(flat));
    this.ready(meta, file);
    // A copy of a big file would take the same space again; it is sent from the original while this run lasts
    if (meta.s < diskMin()) this.keep(meta, file);
    return meta;
  }

  // ─── Downloading ────────────────────────────────────────────────────────────

  // Files announced while the window was hidden: nothing is fetched then, whatever the size limit says
  private deferred: { s: Session; meta: FileMeta; author: number | null }[] = [];

  // The window is back: what was announced meanwhile goes through the usual rule now
  resume(): void {
    const list = this.deferred;
    this.deferred = [];
    for (const d of list) if (d.s.client) this.offered(d.s, d.meta, d.author);
  }

  // A file was announced live: fetch it right away when it is small enough
  offered(s: Session, meta: FileMeta, author: number | null): void {
    if (ui.hidden) {
      // The message is in the chat already; the card shows when the window is back. Past the cap the rest wait for a click.
      if (this.deferred.length < 200 && !this.deferred.some(d => d.meta.i === meta.i)) this.deferred.push({ s, meta, author });
      return;
    }
    const limit = store.settings.autoDownload * 1024 * 1024;
    this.check(meta).then(() => {
      const t = this.transfers[meta.i];
      // Large files ask where to save, which needs a click
      if (limit && meta.s <= limit && !useDisk(meta) && (!t || t.state === 'idle')) this.download(s, meta, author);
    });
  }

  // ask: always let the person pick where it goes (when this device can), whatever the size
  download(s: Session, meta: FileMeta, author: number | null, ask = false): void {
    const client = s.client;
    const t = this.transfers[meta.i];
    if (this.downloads.has(meta.i) || this.choosing.has(meta.i) || t?.state === 'ready') return;
    if (!client || !this.supported(s)) {
      this.set(meta.i, { state: 'failed', error: 'Downloading needs a server running Mumble 1.4 or newer' });
      return;
    }
    if (!(ask ? !!desktop || !!picker() : useDisk(meta))) return this.start(s, meta, author, null);
    // Where to save comes first, from this very click; nothing is fetched if it is refused
    this.choosing.add(meta.i);
    this.openSink(meta).then(opened => {
      if (!opened) return;
      if ('error' in opened) return this.set(meta.i, { state: 'failed', error: opened.error });
      this.start(s, meta, author, opened.sink, opened.resumed);
    }).catch(() => {
      this.set(meta.i, { state: 'failed', error: 'Could not create the file there' });
    }).finally(() => this.choosing.delete(meta.i));
  }

  // The file to write into, or null when the person closed the dialog
  private async openSink(meta: FileMeta): Promise<{ sink: Sink; resumed?: Resumed } | { error: string } | null> {
    const id = meta.i;
    if (desktop) {
      const r: FileBegin = await desktop.files.begin(id, fileName(meta.n), meta.s, meta.h, meta.c).catch(() => ({ ok: false, reason: 'error' }) as FileBegin);
      if (r.ok) {
        return {
          sink: {
            write: (o, b) => desktop!.files.write(id, o, b), finish: () => desktop!.files.finish(id), abort: () => desktop!.files.remove(id),
            checkpoint: (ps, ds) => desktop!.files.checkpoint(id, ps, ds), suspend: () => desktop!.files.suspend(id), verify: () => desktop!.files.verify(id)
          },
          resumed: r.resumed
        };
      }
      if (r.reason === 'canceled') return null;
      const room = r.free != null ? ` (${formatBytes(r.free)} free, ${formatBytes(meta.s)} needed)` : '';
      return { error: r.reason === 'space' ? `Not enough free space there${room}` : r.reason === 'toolarge' ? 'That drive cannot hold a file this large' : 'Could not create the file there' };
    }
    // The browser: must be called from the click itself, before anything is awaited
    let handle: FileSystemFileHandle;
    try {
      handle = await picker()!({ suggestedName: fileName(meta.n) });
    } catch (e) {
      return (e as { name?: string } | null)?.name === 'AbortError' ? null : { error: 'Could not create the file there' };
    }
    let w: FileSystemWritableFileStream;
    try {
      w = await handle.createWritable();
    } catch {
      return { error: 'Could not write to that file' };
    }
    return {
      sink: {
        write: (o, b) => w.write({ type: 'write', position: o, data: b as Uint8Array<ArrayBuffer> }),
        finish: async () => { await w.close(); return handle.name; },
        abort: () => w.abort().catch(() => {})
      }
    };
  }

  private start(s: Session, meta: FileMeta, author: number | null, sink: Sink | null, resumed?: Resumed): void {
    const client = s.client;
    // The connection may have gone while the dialog was open
    if (!client) {
      void sink?.abort().catch(() => {});
      this.set(meta.i, { state: 'failed', error: 'Disconnected' });
      return;
    }
    const now = Date.now();
    const d: Download = {
      s, meta, count: pieceCount(meta), parts: [], digests: [], ...diskInit(meta, sink), got: 0, bytes: 0, sources: new Set(),
      sums: pieceCount(meta) >= SUMS_MIN_PIECES && isRoot(meta.h) ? new SumsCollector(pieceCount(meta), meta.h) : null, sumsAsk: null, sumsTried: new Set(), unread: false, repairing: false, repairs: 0, banned: new Set(),
      plan: new FetchPlan({ count: pieceCount(meta), pieceSize: k => pieceSize(meta, k), pieceBytes: meta.c }),
      paused: false, askAt: 0, findUntil: now + FIND_MS, timer: setInterval(() => this.watch(d), 2000),
      rateFrom: { at: now, bytes: 0 }
    };
    this.downloads.set(meta.i, d);
    this.set(meta.i, { state: 'finding', got: 0, rate: 0, sources: 0, error: '', saved: undefined });
    // A stopped download carries on: what is on disk counts as received
    if (resumed && d.disk) {
      d.unread = resumed.have.length > 0;
      resumed.have.forEach((k, i) => {
        if (k < 0 || k >= d.count || d.have[k]) return;
        d.have[k] = 1;
        d.flat.set(resumed.digests.subarray(i * 32, (i + 1) * 32), k * 32);
        d.hashed[k] = 1;
        d.plan.markHave(k);
        d.got++;
        d.bytes += pieceSize(meta, k);
      });
      d.rateFrom = { at: now, bytes: d.bytes };
      this.set(meta.i, { got: d.bytes });
      // Everything was already there: only the final check is left
      if (d.got === d.count) { void this.finish(d); return; }
    }
    if (author != null && author !== client.session && client.users.has(author)) {
      this.addSource(d, author);
      this.runtime(s).p2p.connect(author, meta.i);
    }
    if (this.p2pOnly.has(meta.i)) return;
    const others = [...client.users.keys()].filter(id => id !== client.session && id !== author);
    this.signal(s, others, FILE.who, { i: meta.i });
  }

  cancel(id: string): void {
    const d = this.downloads.get(id);
    if (!d) return;
    this.stop(d);
    this.discard(d);
    this.set(id, { state: 'idle', got: 0, rate: 0, sources: 0 });
  }

  private stop(d: Download): void {
    clearInterval(d.timer);
    if (this.downloads.get(d.meta.i) === d) this.downloads.delete(d.meta.i);
    const busy = d.plan.stats().sources.filter(x => x.pending).map(x => Number(x.id));
    if (d.s.client) this.signal(d.s, busy, FILE.want, { i: d.meta.i, r: [] });
  }

  // What a download that did not finish wrote is deleted now, not at the next start
  private discard(d: Download): void {
    if (!d.sink) return;
    const sink = d.sink;
    // Writes still on their way are no longer an error to report
    d.wfail = true;
    d.tail.then(() => sink.abort()).catch(() => {});
  }

  // The sound of a file arriving or failing. Profile pictures, banners and cards travel as files too
  // (direct between clients only): somebody changing their profile is not a file for you, so those are silent.
  private fileSound(id: string, ev: 'uploadDone' | 'uploadFailed'): void {
    if (!this.p2pOnly.has(id)) sounds.play(ev);
  }

  // The pieces written so far are recorded durably (desktop app, large files), so they are still there after a restart
  private async checkpoint(d: Download): Promise<void> {
    const sink = d.sink;
    if (!sink?.checkpoint || d.saving || !d.fresh.length) return;
    d.saving = true;
    const ks = d.fresh.splice(0);
    const digests = new Uint8Array(ks.length * 32);
    ks.forEach((k, i) => digests.set(d.flat.subarray(k * 32, (k + 1) * 32), i * 32));
    try {
      await sink.checkpoint(ks, digests);
    } catch {
      d.fresh.unshift(...ks);
    } finally {
      d.saving = false;
    }
  }

  // The download stops but what it wrote stays, with its journal: Download carries on from there, also after a restart
  private keepPartial(d: Download): void {
    const sink = d.sink!;
    d.wfail = true;
    void (async () => {
      await d.tail;
      while (d.saving) await new Promise(r => setTimeout(r, 50));
      await this.checkpoint(d);
      await sink.suspend!();
    })().catch(() => sink.abort().catch(() => {}));
  }

  // keep: the cause is not the file or the disk, so what arrived stays for a later try
  private fail(d: Download, error: string, keep = false): void {
    this.stop(d);
    if (keep && d.got > 0 && d.sink?.suspend) this.keepPartial(d);
    else this.discard(d);
    this.set(d.meta.i, { state: 'failed', error, rate: 0, sources: 0 });
    this.fileSound(d.meta.i, 'uploadFailed');
  }

  // How the pieces reach us from this person: straight over WebRTC when that connection is open, else through the server
  private kindOf(d: Download, id: number): SourceKind {
    return this.p2pOnly.has(d.meta.i) || this.runtime(d.s).p2p.isOpen(id) ? 'direct' : 'server';
  }

  private addSource(d: Download, id: number): void {
    d.sources.add(id);
    d.plan.addSource(String(id), this.kindOf(d, id), Date.now());
    this.sendPlan(d);
  }

  // Sends what the plan changed: each source gets its new set of pieces (an empty one means stop). This is the same
  // FILE.want as before, so senders need no change.
  private sendPlan(d: Download): void {
    for (const w of d.plan.drain()) this.signal(d.s, [Number(w.source)], FILE.want, { i: d.meta.i, r: w.ranges });
    this.set(d.meta.i, { sources: d.sources.size });
  }

  private dropSource(d: Download, id: number): void {
    if (!d.sources.delete(id)) return;
    d.plan.removeSource(String(id), Date.now());
    this.sendPlan(d);
    if (!d.sources.size && !d.paused && Date.now() > d.findUntil) this.noSources(d);
  }

  // Nobody has the file (or nobody is left). A download that has pieces keeps them and waits; one that has nothing
  // has nothing to keep, and profile pictures and the like have no one to wait for.
  private noSources(d: Download): void {
    if (d.got > 0 && !this.p2pOnly.has(d.meta.i)) this.pause(d);
    else this.fail(d, 'Nobody online has this file right now');
  }

  // Stops everyone from sending but keeps what has arrived, including the partly written file
  private pause(d: Download): void {
    if (d.paused) return;
    d.paused = true;
    d.askAt = Date.now() + REASK_MS;
    d.plan.pause(Date.now());
    this.sendPlan(d);
    this.set(d.meta.i, { state: 'paused', rate: 0 });
    void this.checkpoint(d);
  }

  // From the Resume button, or when somebody who has the file answers
  resumeDownload(id: string): void {
    const d = this.downloads.get(id);
    if (!d || !d.paused) return;
    const now = Date.now();
    d.paused = false;
    d.findUntil = now + FIND_MS;
    d.rateFrom = { at: now, bytes: d.bytes };
    // A source that was given up on is let in again
    for (const sid of d.sources) d.plan.addSource(String(sid), this.kindOf(d, sid), now);
    d.plan.resume(now);
    this.set(id, { state: d.bytes ? 'loading' : 'finding', error: '' });
    this.sendPlan(d);
    this.askWho(d);
  }

  private askWho(d: Download): void {
    const client = d.s.client;
    if (!client || this.p2pOnly.has(d.meta.i)) return;
    this.signal(d.s, [...client.users.keys()].filter(id => id !== client.session), FILE.who, { i: d.meta.i });
  }

  private watch(d: Download): void {
    if (this.downloads.get(d.meta.i) !== d) return clearInterval(d.timer);
    const now = Date.now();
    if (!d.s.client) return this.fail(d, 'Disconnected', true);
    void this.checkpoint(d);
    if (d.paused) {
      if (now >= d.askAt) { d.askAt = now + REASK_MS; this.askWho(d); }
      return;
    }
    if (!d.sources.size) {
      if (now > d.findUntil) this.noSources(d);
      return;
    }
    this.pullSums(d);
    // Whole but wrong, and nobody left who can say which pieces: nothing more can be done
    if (d.repairing && d.sums && !d.sums.ok && !d.sumsAsk && this.sumsSource(d) == null) return this.fail(d, 'The file did not arrive intact');
    // Direct connections come up and go down while the download runs
    for (const id of d.sources) d.plan.setKind(String(id), this.kindOf(d, id));
    // A silent source is found by its own clock (not by everybody's) and its pieces go to the others
    d.plan.tick(now);
    this.sendPlan(d);
    if (d.plan.activeSources() === 0) return this.pause(d);
    // Speed over the last few seconds
    if (now - d.rateFrom.at >= 4000) {
      this.set(d.meta.i, { rate: (d.bytes - d.rateFrom.bytes) / ((now - d.rateFrom.at) / 1000) });
      d.rateFrom = { at: now, bytes: d.bytes };
    }
  }

  // A chat message carrying a piece; only from people we asked
  piece(s: Session, from: number, html: string): void {
    const p = parsePiece(html);
    const d = p && this.downloads.get(p.id);
    if (!p || !d || d.s !== s || !d.sources.has(from) || p.index >= d.count || hasPiece(d, p.index)) return;
    const bytes = decode15(p.payload, pieceSize(d.meta, p.index));
    if (!bytes) return;
    this.ingest(d, from, p.index, bytes);
  }

  // A piece from a source, however it came
  private ingest(d: Download, from: number, index: number, bytes: Uint8Array): void {
    const p = { id: d.meta.i, index };
    if (!d.sources.has(from) || index >= d.count) return;
    // Arrived twice (the end of the file is asked from two sources, or a lease changed on the way): the plan keeps count and the bytes are dropped
    if (hasPiece(d, index)) {
      d.plan.onPiece(String(from), index, Date.now());
      return this.sendPlan(d);
    }
    d.by[p.index] = from;
    if (d.disk) {
      const k = p.index;
      d.have[k] = 1;
      const task = Promise.all([
        d.sink!.write(k * d.meta.c, bytes),
        sha256(bytes),
      ]).then(([, h]) => {
        if (this.sound(d, k, h)) d.fresh.push(k);
      }).catch(() => {
        if (!d.wfail) { d.wfail = true; this.fail(d, 'Could not write the file'); }
      });
      d.tail = d.tail.then(() => task);
    } else {
      d.parts[p.index] = new Blob([bytes as Uint8Array<ArrayBuffer>]);
      d.digests[p.index] = sha256(bytes).then(h => { this.sound(d, p.index, h); return h; });
    }
    d.got++;
    d.bytes += bytes.length;
    d.plan.onPiece(String(from), p.index, Date.now());
    this.sendPlan(d);
    if (this.transfers[d.meta.i]?.state === 'finding' && d.rateFrom.bytes === 0) d.rateFrom = { at: Date.now(), bytes: 0 };
    // A piece already on its way when the download paused is kept; the state stays paused
    this.set(d.meta.i, d.paused ? { got: d.bytes } : { state: 'loading', got: d.bytes });
    if (d.got === d.count) void this.settle(d);
  }

  // The piece's digest is known: keep it, and when the list of digests is known too, check it. A piece that does not match
  // is thrown away and the source that sent it is put aside.
  private sound(d: Download, k: number, digest: Uint8Array): boolean {
    d.flat.set(digest, k * 32);
    d.hashed[k] = 1;
    if (d.sums?.matches(k, digest) !== false) return true;
    this.dropBad(d, k);
    return false;
  }

  private dropBad(d: Download, k: number): void {
    const from = d.by[k];
    if (d.disk) d.have[k] = 0;
    else { d.parts[k] = undefined; delete d.digests[k]; }
    d.hashed[k] = 0;
    d.flat.fill(0, k * 32, (k + 1) * 32);
    d.by[k] = -1;
    const at = d.fresh.indexOf(k);
    if (at >= 0) d.fresh.splice(at, 1);
    d.got--;
    d.bytes -= pieceSize(d.meta, k);
    d.plan.markMissing(k);
    this.set(d.meta.i, { got: d.bytes });
    if (from >= 0) this.banSource(d, from);
    else this.sendPlan(d);
  }

  private banSource(d: Download, id: number): void {
    if (d.banned.has(id)) return;
    d.banned.add(id);
    d.sources.delete(id);
    d.plan.ban(String(id), Date.now());
    console.warn(`[Files] ${id} sent data for ${d.meta.i} that does not match the file; nothing more is asked of it`);
    this.sendPlan(d);
    if (!d.sources.size && !d.paused) this.noSources(d);
  }

  // Every piece is in: wait for the last writes and checks, and only if nothing was thrown away meanwhile, finish
  private async settle(d: Download): Promise<void> {
    if (d.disk) await d.tail;
    else await Promise.all(d.digests);
    if (this.downloads.get(d.meta.i) !== d || d.got !== d.count) return;
    // Pieces picked up from an earlier run were not hashed on their way in: read them once more, and fetch again any that are wrong
    if (d.unread && d.sink?.verify) {
      const bad = await d.sink.verify().catch(() => null);
      if (this.downloads.get(d.meta.i) !== d || d.got !== d.count) return;
      d.unread = false;
      if (bad?.length) {
        for (const k of bad) if (hasPiece(d, k)) this.dropBad(d, k);
        return;
      }
    }
    // Every piece was checked against the list, or what we hold adds up to the file's hash: done
    if (!d.sums?.ok && !await this.rootMatches(d)) {
      if (this.downloads.get(d.meta.i) === d && d.got === d.count) this.repair(d);
      return;
    }
    if (this.downloads.get(d.meta.i) === d && d.got === d.count) await this.finish(d);
  }

  private async rootMatches(d: Download): Promise<boolean> {
    const digests: Uint8Array[] = [];
    for (let k = 0; k < d.count; k++) digests.push(d.flat.subarray(k * 32, (k + 1) * 32));
    return await rootHash(digests) === d.meta.h;
  }

  // The file is whole but its hash is wrong, and no list of digests was there to check pieces against. Get the list from
  // anybody (over the server too: slow, but it only happens now), find the pieces that do not match, put aside whoever sent
  // them and fetch those again.
  private repair(d: Download): void {
    if (d.repairing && d.sums?.ok) return; // the list is in and was applied; a piece that comes again goes through settle
    if (d.repairs >= 3 || !isRoot(d.meta.h)) return this.fail(d, 'The file did not arrive intact');
    if (!d.repairing) {
      d.repairing = true;
      d.repairs++;
      d.sums ??= new SumsCollector(d.count, d.meta.h);
      d.sumsTried.clear();
      d.sumsAsk = null;
      d.sums.restart();
      console.warn(`[Files] ${d.meta.i} is whole but its hash is wrong; looking for the pieces that are damaged`);
    }
    this.set(d.meta.i, { state: 'loading', error: '' });
    this.pullSums(d);
  }

  // ─── The list of piece digests ──────────────────────────────────────────────

  // Asks one source at a time for the list, over a direct connection (it is a lot of small messages)
  private pullSums(d: Download): void {
    const sc = d.sums;
    if (!sc || sc.ok || d.paused) return;
    const rt = this.runtime(d.s);
    const now = Date.now();
    if (d.sumsAsk && now - d.sumsAsk.at > d.sumsAsk.wait) {
      d.sumsTried.add(d.sumsAsk.from);
      d.sumsAsk = null;
      sc.restart();
    }
    if (d.sumsAsk) return;
    const from = this.sumsSource(d);
    if (from == null) return;
    const w = sc.want();
    if (!w) return;
    // Through the server a chunk takes many messages, at about one a second
    d.sumsAsk = { from, a: w.a, at: now, wait: rt.p2p.isOpen(from) ? SUMS_WAIT_MS : SUMS_WAIT_MS * 8 };
    this.signal(d.s, [from], FILE.hashReq, d.repairing ? { i: d.meta.i, a: w.a, r: 1 } : { i: d.meta.i, a: w.a });
  }

  // Who to ask for the list: somebody with a direct connection; when repairing, anybody
  private sumsSource(d: Download): number | undefined {
    const rt = this.runtime(d.s);
    const left = [...d.sources].filter(id => !d.sumsTried.has(id));
    return left.find(id => rt.p2p.isOpen(id)) ?? (d.repairing ? left[0] : undefined);
  }

  // A piece of the list arrived
  private async onSums(d: Download, from: number, a: number, text: string): Promise<void> {
    const ask = d.sumsAsk;
    const sc = d.sums;
    if (!sc || !ask || ask.from !== from || ask.a !== a) return;
    d.sumsAsk = null;
    const bytes = decodeDigests(text, SUMS_CHUNK);
    const r = bytes ? await sc.accept(a, bytes) : 'ignored';
    if (this.downloads.get(d.meta.i) !== d) return;
    if (r === 'ok') {
      // Everything that arrived before the list is checked now, including pieces found on disk after a restart
      for (let k = 0; k < d.count; k++) {
        if (hasPiece(d, k) && d.hashed[k] && sc.matches(k, d.flat.subarray(k * 32, (k + 1) * 32)) === false) this.dropBad(d, k);
      }
      // Repairing and nothing needed fetching again: the file is as the list says
      if (d.repairing && d.got === d.count) void this.settle(d);
    } else if (r === 'bad') {
      this.banSource(d, from);
    } else if (r === 'ignored') {
      d.sumsTried.add(from);
      sc.restart();
    }
    this.pullSums(d);
  }

  // The digests of a file this computer has: hashed from the file once, or taken from when it was shared
  private sumsOf(meta: FileMeta, blob: Blob): Promise<Uint8Array | null> {
    let p = sumsCache.get(meta.i);
    if (!p) {
      p = (async () => {
        const count = pieceCount(meta);
        const digests: Uint8Array[] = [];
        for (let k = 0; k < count; k++) digests.push(await sha256(new Uint8Array(await blob.slice(k * meta.c, k * meta.c + pieceSize(meta, k)).arrayBuffer())));
        if (await rootHash(digests) !== meta.h) return null;
        const flat = new Uint8Array(count * 32);
        digests.forEach((x, i) => flat.set(x, i * 32));
        return flat;
      })().catch(() => null);
      rememberSums(meta.i, p);
    }
    return p;
  }

  private async finish(d: Download): Promise<void> {
    this.stop(d);
    if (d.disk) return this.finishDisk(d);
    const hash = await rootHash(await Promise.all(d.digests));
    if (hash !== d.meta.h) return this.fail(d, 'The file did not arrive intact');
    const blob = new Blob(d.parts as Blob[], { type: safeType(d.meta.m) });
    this.ready(d.meta, blob);
    this.keep(d.meta, blob);
    this.fileSound(d.meta.i, 'uploadDone');
  }

  // ─── Requests between clients ───────────────────────────────────────────────

  private async finishDisk(d: Download): Promise<void> {
    const sink = d.sink!;
    try {
      await d.tail;
      if (d.wfail) { await sink.abort().catch(() => {}); return; }
      const digests: Uint8Array[] = [];
      for (let k = 0; k < d.count; k++) digests.push(d.flat.subarray(k * 32, (k + 1) * 32));
      if (await rootHash(digests) !== d.meta.h) {
        await sink.abort().catch(() => {});
        return this.fail(d, 'The file did not arrive intact');
      }
      // Only a file that checked out is put in place; it is the only copy
      const where = await sink.finish();
      this.readyDisk(d.meta, where);
      this.fileSound(d.meta.i, 'uploadDone');
    } catch (e) {
      await sink.abort().catch(() => {});
      // Pieces picked up from an earlier run were read once more before the file was put in place, and one was not as recorded
      this.fail(d, /corrupt/.test(String((e as Error | null)?.message)) ? 'The file did not arrive intact' : 'Could not write the file');
    }
  }

  private readyDisk(meta: FileMeta, saved?: string): void {
    this.set(meta.i, { state: 'ready', got: meta.s, url: '', disk: true, saved, error: '', rate: 0, sources: 0 });
  }

  // Opens the folder holding a file that was saved (desktop app)
  reveal(id: string): void {
    void desktop?.files.reveal(id).catch(() => {});
  }

  // A large file an older version cached: ask where, then move it out of the cache, not copy it
  async saveKept(meta: FileMeta): Promise<void> {
    if (!desktop) return;
    const r = await desktop.files.export(meta.i, fileName(meta.n), meta.h).catch(() => null);
    if (r?.ok) {
      await this.forget(meta.i);
      this.set(meta.i, { saved: r.path, error: '' });
    } else if (r?.reason !== 'canceled') {
      const room = r?.reason === 'space' && r.free != null ? ` (${formatBytes(r.free)} free)` : '';
      this.set(meta.i, { error: r?.reason === 'space' ? `Not enough free space there${room}` : 'Could not save the file there' });
    }
  }

  // Takes a file out of the kept list once it lives somewhere else
  private async forget(id: string): Promise<void> {
    const index = await this.loadIndex();
    const list = index.filter(k => k.i !== id);
    this.index = list;
    this.usage = list.reduce((n, k) => n + k.s, 0);
    await putData(INDEX, list).catch(() => {});
  }

  private runtime(s: Session): Runtime {
    let rt = this.runtimes.get(s);
    if (!rt) {
      const sentLog = new SentLog(SENT_TTL_MS, 32768);
      rt = {
        assembler: new FileAssembler(), sender: new Sender(), sentLog, wantSeq: new Map(), pumping: false, queue: [], level: 0, levelAt: Date.now(), timer: undefined,
        ups: new Map(), upTimer: undefined, upShown: new Map(),
        p2p: new FileP2P({
          config: p2pConfig,
          signal: (to, type, file, sdp) => this.signal(s, [to], type === 'offer' ? FILE.offer : FILE.answer, { i: file, sdp }),
          expect: (from, file, index) => {
            const d = this.downloads.get(file);
            return d && d.s === s && d.sources.has(from) && index < d.count ? pieceSize(d.meta, index) : null;
          },
          piece: (from, file, index, bytes) => {
            const d = this.downloads.get(file);
            if (d && d.s === s) this.ingest(d, from, index, bytes);
          },
          done: (from, file) => { void this.sourceDone(s, from, file); },
          known: id => !!s.client?.users.has(id),
          profile: (from, text) => s.onManifest(from, text),
          control: (from, packet) => { void this.receive(s, from, FILE_DATA_ID, packet); },
          opened: peer => s.onLinkOpen(peer),
          lost: conn => sentLog.forget(conn)
        })
      };
      this.runtimes.set(s, rt);
    }
    return rt;
  }

  async receive(s: Session, from: number, dataId: string, data: Uint8Array): Promise<void> {
    if (dataId !== FILE_DATA_ID || !this.supported(s)) return;
    const rt = this.runtime(s);
    const signal = await rt.assembler.push(from, data);
    const body = parseBody(signal?.text);
    const client = s.client;
    if (!signal || !body || !okId(body.i) || !client || this.runtimes.get(s) !== rt) return;
    const id = body.i;
    const d = this.downloads.get(id);
    const mine = d && d.s === s ? d : null;
    switch (signal.type) {
      case FILE.who:
        // Profile files come from their owner over the direct channel only
        if (!this.p2pOnly.has(id) && await this.find(id)) this.signal(s, [from], FILE.have, { i: id });
        break;
      case FILE.have:
        if (!mine || mine.banned.has(from)) return;
        // Somebody who has it answered a paused download: go on
        if (mine.sources.has(from)) { if (mine.paused) this.resumeDownload(id); return; }
        if (mine.sources.size >= MAX_SOURCES) return;
        rt.p2p.connect(from, id);
        this.addSource(mine, from);
        if (mine.paused) this.resumeDownload(id);
        break;
      case FILE.want: {
        const found = await this.find(id);
        const pieces = found && fromRanges(body.r, pieceCount(found.meta));
        if (!found) return this.signal(s, [from], FILE.gone, { i: id });
        if (!pieces) return;
        const key = `${from}:${id}`;
        const seq = (rt.wantSeq.get(key) ?? 0) + 1;
        rt.wantSeq.set(key, seq);
        // The asker is setting up a direct connection; give it a moment so the pieces do not take the server's road
        const directOnly = this.p2pOnly.has(id) || found.meta.c > pieceBytes(client.config);
        if (pieces.length && !await rt.p2p.waitOpen(from, directOnly ? DIRECT_ONLY_MS : DIRECT_MS) && directOnly) {
          return this.signal(s, [from], FILE.gone, { i: id });
        }
        // A newer request arrived while we waited, or the person left
        if (rt.wantSeq.get(key) !== seq || this.runtimes.get(s) !== rt) return;
        if (!pieces.length) rt.wantSeq.delete(key);
        // On a direct connection (reliable and in order) a piece already sent is as good as received: leave it out. A stop, or a
        // download that starts over, clears the record so it gets everything again. Pieces carried by the server are not tracked.
        let send = pieces;
        const conn = rt.p2p.connId(from);
        if (conn) {
          if (!pieces.length) rt.sentLog.reset(conn, id);
          else if (pieces.length <= SENT_CHECK_MAX) send = rt.sentLog.filter(conn, id, pieces, Date.now());
        }
        rt.sender.want(id, from, send);
        if (pieces.length) this.upload(rt, id, from);
        this.refreshUploads(s, rt, id);
        this.pump(s, rt);
        break;
      }
      case FILE.done:
        await this.sourceDone(s, from, id);
        break;
      case FILE.offer:
        if (typeof body.sdp === 'string') await rt.p2p.onOffer(from, id, body.sdp);
        break;
      case FILE.answer:
        if (typeof body.sdp === 'string') await rt.p2p.onAnswer(from, body.sdp);
        break;
      case FILE.gone:
        if (mine) this.dropSource(mine, from);
        break;
      case FILE.hashReq: {
        // A long list of small messages: only to somebody we have a direct connection to
        const a = body.a;
        // (r: 1 is a download that is repairing itself and has no other way to get the list)
        if ((!rt.p2p.isOpen(from) && body.r !== 1) || typeof a !== 'number' || !Number.isSafeInteger(a) || a < 0) return;
        const found = await this.find(id);
        const sums = found && await this.sumsOf(found.meta, found.blob);
        if (!sums || this.runtimes.get(s) !== rt) return;
        const n = Math.min(SUMS_CHUNK, sums.length / 32 - a);
        if (n >= 1) this.signal(s, [from], FILE.hashes, { i: id, a, d: encodeDigests(sums, a, n) });
        break;
      }
      case FILE.hashes:
        if (mine && typeof body.a === 'number' && typeof body.d === 'string') await this.onSums(mine, from, body.a, body.d);
        break;
    }
  }

  // A source says it sent everything we asked for (by message or on the direct channel)
  private async sourceDone(s: Session, from: number, id: string): Promise<void> {
    const mine = this.downloads.get(id);
    if (!mine || mine.s !== s || !mine.sources.has(from)) return;
    // If pieces from its lease are still missing they got lost on the way: the plan asks again, then leaves it to the others
    mine.plan.onSourceDone(String(from), Date.now());
    this.sendPlan(mine);
  }

  private pump(s: Session, rt: Runtime): void {
    const client = s.client;
    if (rt.pumping || !client) return;
    rt.pumping = true;
    const alive = () => this.runtimes.get(s) === rt && s.client === client;
    // Pieces sent through the server before it confirmed it has read them
    let unconfirmed = 0;
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    // Several pieces go out side by side on direct connections, but the server takes about one message a second: one at a time there
    let serverTurn: Promise<unknown> = Promise.resolve();
    const viaServer = (file: string, k: number, bytes: Uint8Array, to: number[]): Promise<number[]> => {
      const run = serverTurn.then(() => viaServerNow(file, k, bytes, to));
      serverTurn = run.catch(() => {});
      return run;
    };
    const viaServerNow = async (file: string, k: number, bytes: Uint8Array, to: number[]): Promise<number[]> => {
      if (bytes.length > pieceBytes(client.config)) return to; // this server's limits are too small for the file's pieces
      const html = pieceMessage(pieceForm(client.config), file, k, encode15(bytes));
      await limiter.take(bytes.length, alive);
      // A slow upload slows the transfer down instead of piling up in front of chat and voice
      if (unconfirmed >= 3) {
        await client.flushed();
        unconfirmed = 0;
      }
      for (let w = client.bulkWait(); w > 0; w = client.bulkWait()) {
        await sleep(w);
        if (!alive()) return [];
      }
      const there = to.filter(r => client.users.has(r));
      if (there.length && client.sendBulk({ users: there }, html)) unconfirmed++;
      if (there.length) console.info(`[Files] piece ${k} of ${file} sent through the server (no direct connection to ${there.join(', ')})`);
      return [];
    };
    pumpRouted({
      sender: rt.sender, alive,
      read: async (file, k) => {
        const found = await this.find(file);
        if (!found) return null;
        const { meta, blob } = found;
        return new Uint8Array(await blob.slice(k * meta.c, k * meta.c + pieceSize(meta, k)).arrayBuffer());
      },
      deliver: async (file, k, bytes, to) => {
        const direct = to.filter(r => rt.p2p.isOpen(r));
        const rest = to.filter(r => !direct.includes(r));
        const failed: number[] = [];
        await Promise.all([
          ...direct.map(async r => {
            // Recorded before the first byte goes out: a request that arrives while the piece is being sent must not queue it again
            const conn = rt.p2p.connId(r);
            if (conn) rt.sentLog.record(conn, file, k, Date.now());
            if (!await rt.p2p.send(r, file, k, bytes, limiter, alive)) {
              if (conn) rt.sentLog.unrecord(conn, file, k);
              rest.push(r);
            }
          }),
        ]);
        if (rest.length && alive()) failed.push(...(this.p2pOnly.has(file) ? rest : await viaServer(file, k, bytes, rest)));
        return failed;
      },
      done: (rs, file) => {
        for (const r of rs) {
          if (!client.users.has(r)) continue;
          if (!rt.p2p.sendDone(r, file)) this.signal(s, [r], FILE.done, { i: file });
        }
      },
      gone: (rs, file) => { this.signal(s, rs, FILE.gone, { i: file }); this.refreshUploads(s, rt, file); },
      sent: (file, k, to) => {
        const meta = this.local.get(file)?.meta;
        const bytes = meta ? pieceSize(meta, k) : 0;
        for (const r of to) {
          const u = this.upload(rt, file, r);
          u.pieces++;
          u.bytes += bytes;
          const last = u.samples[u.samples.length - 1];
          if (!last || Date.now() - last.at >= 250) u.samples.push({ at: Date.now(), bytes: u.bytes });
        }
        this.refreshUploads(s, rt, file, true);
      }
    }).finally(() => {
      rt.pumping = false;
      // Asked again while the last piece went out
      if (alive() && rt.sender.busy) this.pump(s, rt);
    });
  }

  private async signal(s: Session, to: number[], type: FileType, body: unknown): Promise<void> {
    const rt = this.runtime(s);
    // Someone flooding us with questions does not get a growing pile of answers
    if (!to.length || rt.queue.length > 200) return;
    // Offers and answers set up the direct connection, so they must go through the server; the rest goes direct when it can
    const boot = type === FILE.offer || type === FILE.answer;
    const only = this.p2pOnly.has((body as { i?: string } | null)?.i ?? '');
    for (const packet of await encodeFileSignal(type, body)) rt.queue.push({ to, packet, boot, only });
    this.flush(s, rt);
  }

  private flush(s: Session, rt: Runtime): void {
    if (rt.timer) return;
    const client = s.client;
    while (rt.queue.length && client && this.runtimes.get(s) === rt) {
      const item = rt.queue[0];
      const direct = item.boot ? [] : item.to.filter(id => rt.p2p.isOpen(id));
      const rest = item.to.filter(id => !direct.includes(id) && client.users.has(id));
      const useServer = rest.length > 0 && (item.boot || !item.only);
      if (useServer) {
        const now = Date.now();
        rt.level = Math.max(0, rt.level - (now - rt.levelAt) / 1000 * PER_SECOND);
        rt.levelAt = now;
        if (rt.level > BURST - 1) {
          rt.timer = setTimeout(() => { rt.timer = undefined; this.flush(s, rt); }, 1000 / PER_SECOND);
          return;
        }
        rt.level++;
      }
      rt.queue.shift();
      for (const id of direct) rt.p2p.sendControl(id, item.packet);
      if (useServer) client.sendPluginData(rest, FILE_DATA_ID, item.packet);
    }
  }

  // ─── Called by the session ──────────────────────────────────────────────────

  userLeft(s: Session, session: number): void {
    const rt = this.runtimes.get(s);
    if (rt) {
      rt.sender.drop(session);
      rt.p2p.drop(session);
      for (const id of Object.keys(this.transfers)) if (this.transfers[id].sending) this.refreshUploads(s, rt, id);
    }
    for (const d of [...this.downloads.values()]) if (d.s === s) this.dropSource(d, session);
  }

  closed(s: Session): void {
    const rt = this.runtimes.get(s);
    if (rt) { clearTimeout(rt.timer); clearInterval(rt.upTimer); rt.p2p.close(); }
    this.runtimes.delete(s);
    for (const d of [...this.downloads.values()]) if (d.s === s) this.fail(d, 'Disconnected', true);
    for (const id of Object.keys(this.transfers)) if (this.transfers[id].sending) this.set(id, { sending: 0, peers: [] });
  }

  // ─── Who is downloading from here ───────────────────────────────────────────

  private upload(rt: Runtime, file: string, to: number): Upload {
    let byPerson = rt.ups.get(file);
    if (!byPerson) rt.ups.set(file, byPerson = new Map());
    let u = byPerson.get(to);
    if (!u) byPerson.set(to, u = { pieces: 0, bytes: 0, samples: [{ at: Date.now(), bytes: 0 }] });
    return u;
  }

  // Updates the people shown as downloading a file from here. While anyone is, a timer keeps the speeds
  // moving, also when nothing is going out at the moment. quiet: pieces go out many times a second, so
  // the list is only redrawn now and then, unless the number of people changed
  private refreshUploads(s: Session, rt: Runtime, file: string, quiet = false): void {
    const waiting = rt.sender.waiting(file);
    const now = Date.now();
    if (quiet && waiting.size === this.transfers[file]?.sending && now - (rt.upShown.get(file) ?? 0) < 500) return;
    rt.upShown.set(file, now);
    const mine = rt.ups.get(file);
    // Those who have everything, or left, are no longer listed
    for (const r of [...mine?.keys() ?? []]) if (!waiting.has(r)) mine!.delete(r);
    if (mine && !mine.size) rt.ups.delete(file);
    const peers: Uploading[] = [];
    for (const [r, left] of waiting) {
      const u = this.upload(rt, file, r);
      while (u.samples.length > 1 && now - u.samples[1].at > RATE_WINDOW) u.samples.shift();
      const from = u.samples[0];
      const rate = now - from.at >= 1000 ? (u.bytes - from.bytes) / ((now - from.at) / 1000) : 0;
      const total = u.pieces + left;
      peers.push({
        session: r,
        name: s.client?.users.get(r)?.name || 'Someone',
        rate: Math.max(0, rate),
        pct: total ? Math.min(100, Math.floor(u.pieces / total * 100)) : 0
      });
    }
    this.set(file, { sending: waiting.size, peers });
    if (!waiting.size) rt.upShown.delete(file);
    if (rt.ups.size && !rt.upTimer) {
      rt.upTimer = setInterval(() => {
        if (this.runtimes.get(s) !== rt) return clearInterval(rt.upTimer);
        for (const id of [...rt.ups.keys()]) this.refreshUploads(s, rt, id);
        if (!rt.ups.size) { clearInterval(rt.upTimer); rt.upTimer = undefined; }
      }, 1000);
    }
  }
}

export const files = new Files();
