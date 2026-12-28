// Friends and calls over HyperDHT, with no Mumble server involved. This file holds the logic and takes the
// DHT as a parameter, so it can be tested against a local test network (test/p2p.test.ts); p2p.ts wires it
// to Electron.
//
// - Your DHT key pair is derived from your identity's private key, so one identity is one friend code, on
//   any computer it is imported to.
// - A friend is a public key. Both sides keep one encrypted connection open while they are online; that
//   connection is presence (online or not), friend requests, call signalling and the call's audio.
// - People who are not friends can only send a friend request. Nothing else they say is read.
import { MOD_OPS, type ModOp } from '../src/core/group-roles.ts';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, createPrivateKey, randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import {
  P2P, FrameReader, encodeFrame, encodeJson, decodeJson, encodeAudio, decodeAudio, encodeSignalFrame, decodeSignalFrame, SIGNAL_CHANNEL, MAX_SIGNAL, keepsOutgoing, MAX_NAME, MAX_CHAT, MAX_CHAT_KEPT,
  emptyP2pState, type P2pState, type P2pCall, type P2pChatMessage, cleanHash, cleanNonce,
  PROFILE_SLOTS, PROFILE_CHUNK, PROFILE_MIME, MAX_PROFILE_FILE, MAX_PROFILE_TEXT, cleanManifest, cleanProfileHash, cleanProfileItem, isProfileSlot,
  sameProfileItem, encodeProfileData, decodeProfileData,
  type ProfileSlot, type ProfileItem, type ProfileManifest, type FriendProfileData, type P2pGroupMessage, type P2pGroupFileEvent
} from '../src/core/p2p-wire.ts';
import { cleanCallKey } from '../src/core/group-wire.ts';
import { refreshNode, probeLink } from '../src/core/dht-net.ts';
import { GroupCalls, type DeviceFacts, type GroupTune } from './group-core.ts';
import { GroupHub } from './group-hub.ts';
import { GroupStore } from './group-store.ts';

// The seed of the DHT key pair: a keyed hash of the identity's private key. The certificate's fingerprint
// is public, so it must never be the seed.
export function keySeed(keyPem: string): Uint8Array {
  const der = createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'der' });
  return new Uint8Array(createHmac('sha256', der).update('libertad/hyperdht/v1').digest());
}

// The seed of the second key pair, the one group calls use. Keeping it apart from the friend key means a member of a call who is not
// my friend never learns my friend code, and the friend firewall stays as it is.
export function callKeySeed(keyPem: string): Uint8Array {
  const der = createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'der' });
  return new Uint8Array(createHmac('sha256', der).update('libertad/hyperdht/call/v1').digest());
}

// The seed of my MLS signature key in group calls: separate from the Noise key, derived from the identity
export function mlsSignSeed(keyPem: string): Uint8Array {
  const der = createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'der' });
  return new Uint8Array(createHmac('sha256', der).update('libertad/mls-sign/v1').digest());
}

// ─── What the DHT gives us ────────────────────────────────────────────────────

export interface DhtSocket extends Duplex {
  remotePublicKey: Uint8Array;
  writableLength: number;
  // Closes the link when nothing arrives for this long (see core/dht-net.ts)
  setTimeout?(ms: number): void;
}
// How long a call is held while the link to the other person is made again
const CALL_GRACE_MS = 40_000;
// A link that heard something this recently is alive (the links keep each other awake every 5 s)
const LIVE_LINK_MS = 7_000;
// While some friends are not connected, the node tells the network where it is again, and tries them, this often
const MAINTAIN_MS = 90_000;

export interface DhtServer {
  listen(keyPair: { publicKey: Uint8Array; secretKey: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  // Announces again (the network under the node changed)
  refresh?(): void;
}
export interface Dht {
  // What the node knows about its own network (HyperDHT): it reached the bootstrap nodes, no one can connect to it
  // from outside (a NAT that does not let a hole be punched), its public address as the others see it
  bootstrapped?: boolean;
  firewalled?: boolean;
  randomized?: boolean;
  host?: string | null;
  port?: number;
  // The nodes in its routing table (a node that knows only a handful cannot look anything up or punch through a router)
  nodes?: { length: number };
  ephemeral?: boolean;
  // Looks the network up again (the network under the node changed)
  refresh?(): void;
  connect(publicKey: Uint8Array, opts: { keyPair: { publicKey: Uint8Array; secretKey: Uint8Array } }): DhtSocket;
  createServer(opts: { firewall?: (remotePublicKey: Uint8Array) => boolean }, onconnection: (socket: DhtSocket) => void): DhtServer;
  destroy(): Promise<void>;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
// eslint-disable-next-line no-control-regex
// Message text: no control characters but line breaks and tabs
// eslint-disable-next-line no-control-regex
const cleanChat = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, MAX_CHAT) : '';
export const cleanName = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME) : '';

// ─── Saved friends ────────────────────────────────────────────────────────────

export interface Saved {
  // answer: the secret of a request I accepted, shown to them over the friend network until they answer
  // at: when it became a friend here (a sync of the person's devices compares it with a removal)
  // callKey: the call key they told me in their hello, kept so a saved group still knows this member is my friend (name, picture, card) while they are offline
  friends: { key: string; name: string; status: 'friend' | 'pending'; hash?: string; answer?: string; at?: number; callKey?: string }[];
  requests: { key: string; name: string; hash?: string; nonce?: string; callKey?: string }[];
  blocked: string[];
  // Friends removed on purpose, and when: a sync passes the removal on to the person's other devices (electron/pair-core.ts)
  removed: { key: string; at: number }[];
  acceptRequests: boolean;
  // Requests I sent through a server: the person's certificate hash, and the secret that only they received
  // callKey: a request I sent to a member of a group instead (no certificate hash; their friend code stays unknown to me until they answer)
  sent: { hash: string; nonce: string; at: number; callKey?: string }[];
}

const MAX_REMOVED = 500;
export function clearRemoved(d: Saved, key: string): void { d.removed = d.removed.filter(r => r.key !== key); }

// Takes a friend out of the list with everything that was kept about them in it: the friend entry itself, an open request, and the friend code
// (the hash and secret of requests sent to them). The removal is noted with its time. Their pictures and profile are the ProfileStore's.
export function purgeFriend(d: Saved, key: string, at = Date.now()): void {
  const hashes = d.friends.filter(f => f.key === key).map(f => f.hash).concat(d.requests.filter(r => r.key === key).map(r => r.hash)).filter((h): h is string => !!h);
  d.friends = d.friends.filter(f => f.key !== key);
  d.requests = d.requests.filter(r => r.key !== key);
  d.sent = d.sent.filter(s => !hashes.includes(s.hash));
  const old = d.removed.find(r => r.key === key);
  d.removed = [...d.removed.filter(r => r.key !== key), { key, at: Math.max(at, old?.at ?? 0) }].slice(-MAX_REMOVED);
}

export type ServerResult = 'none' | 'changed' | 'friend';

// The friend requests that travel through a Mumble server (see core/p2p-wire.ts). The server vouches for the
// certificate hash of whoever sent a message; a friend code that arrives with it is only ever a request or an
// answer to one of mine. Nothing here opens a connection.
const SENT_DAYS = 30;
const freshSent = (d: Saved) => d.sent.filter(s => Date.now() - s.at < SENT_DAYS * 86400000).slice(-100);
const sentFor = (d: Saved, hash: string) => d.sent.find(s => s.hash === hash);

export function noteSent(d: Saved, hash: string, nonce: string): boolean {
  const h = cleanHash(hash);
  const n = cleanNonce(nonce);
  if (!h || !n) return false;
  d.sent = freshSent({ ...d, sent: [...d.sent.filter(s => s.hash !== h), { hash: h, nonce: n, at: Date.now() }] });
  return true;
}

export function applyRequest(d: Saved, self: string, key: string, name: string, hash: string, nonce = ''): ServerResult {
  const h = cleanHash(hash);
  const label = cleanName(name);
  if (!h || key === self || d.blocked.includes(key)) return 'none';
  const friend = d.friends.find(f => f.key === key);
  const asked = sentFor(d, h);
  if (friend) {
    // They asked and we already are, or I had asked them by code: that settles it
    friend.hash = h;
    friend.status = 'friend';
    d.sent = d.sent.filter(s => s.hash !== h);
    return 'changed';
  }
  if (asked) {
    // We asked each other: nothing left to accept
    d.sent = d.sent.filter(s => s.hash !== h);
    d.requests = d.requests.filter(r => r.key !== key);
    d.friends.push({ key, name: label, status: 'friend', hash: h, at: Date.now() });
    clearRemoved(d, key);
    return 'friend';
  }
  if (!d.acceptRequests) return 'none';
  const n = cleanNonce(nonce);
  const known = d.requests.find(r => r.key === key);
  if (known) { known.hash = h; if (n) known.nonce = n; if (label) known.name = label; return 'changed'; }
  if (d.requests.length >= 50) return 'none';
  d.requests.push({ key, name: label, hash: h, ...(n && { nonce: n }) });
  return 'changed';
}

function befriend(d: Saved, key: string, name: string, hash = ''): ServerResult {
  const friend = d.friends.find(f => f.key === key);
  if (friend) { if (hash) friend.hash = hash; friend.status = 'friend'; if (!friend.name) friend.name = cleanName(name); return 'changed'; }
  d.friends.push({ key, name: cleanName(name), status: 'friend', ...(hash && { hash }), at: Date.now() });
  clearRemoved(d, key);
  return 'friend';
}

// Their answer to a request of mine through the server: only believed from the person it was sent to
export function applyAnswer(d: Saved, self: string, key: string, name: string, hash: string): ServerResult {
  const h = cleanHash(hash);
  if (!h || !sentFor(d, h) || key === self || d.blocked.includes(key)) return 'none';
  d.sent = d.sent.filter(s => s.hash !== h);
  return befriend(d, key, name, h);
}

// Their answer over the friend network, when we were not on a server together: it proves itself with the secret of my request
export function applyNonceAnswer(d: Saved, self: string, key: string, name: string, nonce: unknown): ServerResult {
  const n = cleanNonce(nonce);
  const asked = n ? d.sent.find(s => s.nonce === n) : undefined;
  if (!asked || key === self || d.blocked.includes(key)) return 'none';
  d.sent = d.sent.filter(s => s !== asked);
  return befriend(d, key, name, asked.hash);
}

// A request of mine to a member of a group (by their call key), with the secret only they received
const callKeyOk = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export function noteSentGroup(d: Saved, callKey: string, nonce: string): boolean {
  const n = cleanNonce(nonce);
  if (!callKeyOk(callKey) || !n) return false;
  d.sent = freshSent({ ...d, sent: [...d.sent.filter(s => s.callKey !== callKey), { hash: '', nonce: n, at: Date.now(), callKey }] });
  return true;
}

// A friend request from a member of a group. callKey is the member's call key, which the link it came on proved (a request is only ever
// taken from the link of the member it names); code is the friend code they offer. As with a server's request, nothing is opened here:
// the person accepts, and only then does their computer reach the sender, who learns the accepter's friend code by that connection.
export function applyGroupRequest(d: Saved, self: string, callKey: string, code: string, name: string, nonce: string): ServerResult {
  const n = cleanNonce(nonce);
  const label = cleanName(name);
  if (!callKeyOk(callKey) || !callKeyOk(code) || !n || code === self || d.blocked.includes(code)) return 'none';
  const friend = d.friends.find(f => f.key === code);
  const asked = d.sent.find(s => s.callKey === callKey);
  if (friend) {
    // They asked and we already are, or I had asked them by code: that settles it
    friend.status = 'friend';
    d.sent = d.sent.filter(s => s !== asked);
    return 'changed';
  }
  if (asked) {
    // We asked each other: nothing left to accept
    d.sent = d.sent.filter(s => s !== asked);
    d.requests = d.requests.filter(r => r.key !== code && r.callKey !== callKey);
    d.friends.push({ key: code, name: label, status: 'friend', at: Date.now(), callKey });
    clearRemoved(d, code);
    return 'friend';
  }
  if (!d.acceptRequests) return 'none';
  // One open request per member: a new one from them replaces the old
  const known = d.requests.find(r => r.callKey === callKey || r.key === code);
  if (known) { known.key = code; known.callKey = callKey; known.nonce = n; if (label) known.name = label; return 'changed'; }
  if (d.requests.length >= 50) return 'none';
  d.requests.push({ key: code, name: label, callKey, nonce: n });
  return 'changed';
}

export const sentHashes = (d: Saved): string[] => d.sent.map(s => s.hash).filter(Boolean);
export const sentCallKeys = (d: Saved): string[] => d.sent.map(s => s.callKey).filter((k): k is string => !!k);
export const friendHashes = (d: Saved): string[] => d.friends.map(f => f.hash).filter((h): h is string => !!h);

export class FriendStore {
  data: Saved = { friends: [], requests: [], blocked: [], removed: [], acceptRequests: true, sent: [] };
  private file: string;
  constructor(file: string) { this.file = file; }

  async load(): Promise<void> {
    try {
      const d = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<Saved>;
      this.data = {
        friends: Array.isArray(d.friends) ? d.friends.filter(f => /^[0-9a-f]{64}$/.test(f?.key)).map(f => ({ key: f.key, name: cleanName(f.name), status: f.status === 'pending' ? 'pending' as const : 'friend' as const, ...(cleanHash(f.hash) && { hash: cleanHash(f.hash) }), ...(cleanNonce(f.answer) && { answer: cleanNonce(f.answer) }), ...(Number(f.at) > 0 && { at: Number(f.at) }), ...(callKeyOk(f.callKey) && { callKey: f.callKey }) })) : [],
        requests: Array.isArray(d.requests) ? d.requests.filter(r => /^[0-9a-f]{64}$/.test(r?.key)).map(r => ({ key: r.key, name: cleanName(r.name), ...(cleanHash(r.hash) && { hash: cleanHash(r.hash) }), ...(cleanNonce(r.nonce) && { nonce: cleanNonce(r.nonce) }), ...(callKeyOk(r.callKey) && { callKey: r.callKey }) })) : [],
        blocked: Array.isArray(d.blocked) ? d.blocked.filter(k => /^[0-9a-f]{64}$/.test(k)) : [],
        removed: Array.isArray(d.removed) ? d.removed.filter(r => /^[0-9a-f]{64}$/.test(r?.key) && Number(r.at) > 0).map(r => ({ key: r.key, at: Number(r.at) })).slice(-MAX_REMOVED) : [],
        acceptRequests: d.acceptRequests !== false,
        sent: []
      };
      this.data.sent = Array.isArray(d.sent) ? d.sent.filter(s => s && (cleanHash(s.hash) || callKeyOk(s.callKey)) && cleanNonce(s.nonce)).map(s => ({ hash: cleanHash(s.hash), nonce: cleanNonce(s.nonce), at: Number(s.at) || Date.now(), ...(callKeyOk(s.callKey) && { callKey: s.callKey }) })) : [];
      this.data.sent = freshSent(this.data);
    } catch { /* first run */ }
  }

  private writing: Promise<void> = Promise.resolve();
  save(): Promise<void> {
    const json = JSON.stringify(this.data);
    this.writing = this.writing.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, json, { mode: 0o600 });
      await fs.rename(tmp, this.file);
    }).catch(() => {});
    return this.writing;
  }
}

// ─── What was kept of each friend's profile ───────────────────────────────────
// One folder per friend (their key): meta.json is the list they sent (text, colors, and for each picture its hash)
// and the pictures are files named by slot. A picture is only listed in meta.json once the file is complete, so
// what the page shows is never half of anything. Without a folder everything stays in memory (tests).

interface KeptProfile { text: string; slots: Partial<Record<ProfileSlot, ProfileItem>> }
const emptyKept = (): KeptProfile => ({ text: '', slots: {} });

export class ProfileStore {
  private dir?: string;
  private mem = new Map<string, { meta: KeptProfile; files: Map<ProfileSlot, Uint8Array> }>();
  private cache = new Map<string, KeptProfile>();
  constructor(dir?: string) { this.dir = dir; }

  private folder(key: string): string { return path.join(this.dir!, key); }
  private okKey = (key: string) => /^[0-9a-f]{64}$/.test(key);

  async meta(key: string): Promise<KeptProfile> {
    if (!this.okKey(key)) return emptyKept();
    if (!this.dir) return structuredClone(this.mem.get(key)?.meta ?? emptyKept());
    const hit = this.cache.get(key);
    if (hit) return structuredClone(hit);
    let meta = emptyKept();
    try {
      const m = cleanManifest(JSON.parse(await fs.readFile(path.join(this.folder(key), 'meta.json'), 'utf8')));
      if (m) meta = { text: m.text, slots: m.slots };
    } catch { /* nothing kept yet */ }
    this.cache.set(key, meta);
    return structuredClone(meta);
  }

  async file(key: string, slot: ProfileSlot): Promise<Uint8Array | null> {
    if (!this.okKey(key)) return null;
    if (!this.dir) return this.mem.get(key)?.files.get(slot) ?? null;
    try { return new Uint8Array(await fs.readFile(path.join(this.folder(key), slot))); } catch { return null; }
  }

  async has(key: string, slot: ProfileSlot): Promise<boolean> {
    if (!this.dir) return !!this.mem.get(key)?.files.has(slot);
    try { await fs.access(path.join(this.folder(key), slot)); return true; } catch { return false; }
  }

  // files: bytes to write, or null to delete. The files go first, so a cut-off save never lists what is not there.
  async save(key: string, meta: KeptProfile, files: Partial<Record<ProfileSlot, Uint8Array | null>> = {}): Promise<void> {
    if (!this.okKey(key)) return;
    if (!this.dir) {
      const e = this.mem.get(key) ?? { meta: emptyKept(), files: new Map<ProfileSlot, Uint8Array>() };
      for (const slot of PROFILE_SLOTS) { const b = files[slot]; if (b) e.files.set(slot, b); else if (b === null) e.files.delete(slot); }
      e.meta = structuredClone(meta);
      this.mem.set(key, e);
      return;
    }
    const dir = this.folder(key);
    await fs.mkdir(dir, { recursive: true });
    for (const slot of PROFILE_SLOTS) {
      const b = files[slot];
      if (b) await fs.writeFile(path.join(dir, slot), b);
      else if (b === null) await fs.rm(path.join(dir, slot), { force: true });
    }
    const tmp = path.join(dir, 'meta.json.tmp');
    await fs.writeFile(tmp, JSON.stringify(meta));
    await fs.rename(tmp, path.join(dir, 'meta.json'));
    this.cache.set(key, structuredClone(meta));
  }

  async remove(key: string): Promise<void> {
    if (!this.okKey(key)) return;
    this.mem.delete(key);
    this.cache.delete(key);
    if (this.dir) await fs.rm(this.folder(key), { recursive: true, force: true }).catch(() => {});
  }

  // For the page: the text, the colors and the pictures as bytes
  // limit: the most bytes a picture may have to be shown (Settings); one above it is kept but not handed to the page
  async read(key: string, limit = Infinity): Promise<FriendProfileData | null> {
    const meta = await this.meta(key);
    const out: FriendProfileData = { text: meta.text, slots: {} };
    for (const slot of PROFILE_SLOTS) {
      const item = meta.slots[slot];
      if (!item) continue;
      if (item.kind === 'color') { out.slots[slot] = item; continue; }
      if (!(item.size <= limit)) continue;
      const bytes = await this.file(key, slot);
      if (bytes) out.slots[slot] = { kind: 'file', hash: item.hash, mime: item.mime, bytes, ...(item.scope && { scope: item.scope }) };
    }
    return out;
  }
}

// ─── My own profile, as I hand it to friends ──────────────────────────────────

export interface OwnProfile { manifest: ProfileManifest; files: Map<string, Uint8Array> }

// What the page gives us: text, colors and the bytes of pictures. The hash of each picture is worked out
// here, so a friend can trust that a list and its pictures belong together.
export function buildOwnProfile(input: unknown): OwnProfile {
  const o = (input && typeof input === 'object' ? input : {}) as { text?: unknown; slots?: unknown };
  const given = (o.slots && typeof o.slots === 'object' ? o.slots : {}) as Record<string, unknown>;
  const manifest: ProfileManifest = { text: typeof o.text === 'string' && o.text.length <= MAX_PROFILE_TEXT ? o.text : '', slots: {} };
  const files = new Map<string, Uint8Array>();
  for (const slot of PROFILE_SLOTS) {
    const raw = given[slot] as { kind?: unknown; bytes?: unknown; mime?: unknown; color?: unknown; scope?: unknown } | undefined;
    if (!raw || typeof raw !== 'object') continue;
    if (raw.kind === 'file') {
      const bytes = raw.bytes;
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_PROFILE_FILE || typeof raw.mime !== 'string' || !PROFILE_MIME.test(raw.mime)) continue;
      const hash = createHash('sha256').update(bytes).digest('hex');
      const item = cleanProfileItem(slot, { kind: 'file', hash, mime: raw.mime, size: bytes.length, scope: raw.scope });
      if (item) { manifest.slots[slot] = item; files.set(hash, new Uint8Array(bytes)); }
    } else {
      const item = cleanProfileItem(slot, raw);
      if (item) manifest.slots[slot] = item;
    }
  }
  return { manifest, files };
}

// ─── The node ─────────────────────────────────────────────────────────────────

interface Conn {
  socket: DhtSocket;
  key: string;
  outgoing: boolean;       // I opened it
  lastData?: number;       // when something last arrived on it (a link that works hears a keepalive every few seconds)
  reader: FrameReader;
  known: boolean;          // a friend, or someone I asked
  greeted: boolean;        // their hello arrived: it is a Libertad client
  theirName: string;
  timer?: ReturnType<typeof setTimeout>;
  // Their profile: what I asked them for, the picture arriving now, and what they are to be sent
  wanted: Map<ProfileSlot, ProfileItem & { kind: 'file' }>;
  lastManifest?: ProfileManifest;
  incoming?: { slot: ProfileSlot; item: ProfileItem & { kind: 'file' }; chunks: Uint8Array[]; got: number };
  sendQueue: { slot: ProfileSlot; hash: string }[];
  pumping: boolean;
}

// How long start() waits for the announcement, and stop() for the network to answer that the node is gone
const LISTEN_WAIT_MS = 8000, CLOSE_WAIT_MS = 3000;

export interface P2pOptions {
  dht: Dht;
  keyPair: { publicKey: Uint8Array; secretKey: Uint8Array };
  name: string;
  // My certificate hash, told to friends so their profile cards know me
  hash?: string;
  store: FriendStore;
  onState: (state: P2pState) => void;
  onAudio: (key: string, frame: number, last: boolean, opus: Uint8Array) => void;
  // A setup message of something shared in the call (screen, camera, Watch Together) from the other person
  onSignal?: (key: string, channel: number, packet: Uint8Array) => void;
  // Waits before trying again to reach a friend who is not online, doubling up to the last one
  retryMs?: number[];
  // How long a call is held while the link to the other person is made again (tests make it short)
  callGraceMs?: number;
  // Resolves when the node knows enough of the network to punch through a router (dht-net.ts warmUp). Friends are tried at once, and the
  // ones who did not answer are tried again as soon as this resolves. Without it (tests) nothing is waited for.
  warm?: () => Promise<void>;
  ringMs?: number;
  // Where friends' profiles are kept, and who to tell when one of them changed (without these nothing is kept)
  profiles?: ProfileStore;
  onProfile?: (key: string) => void;
  // A packet of a group call member's voice, to be played: the member's number in the call's roster
  onGroupAudio?: (id: number, frame: number, last: boolean, opus: Uint8Array, music?: boolean, fx?: boolean) => void;
  // A setup message of something a member of the group call shares (screen, camera, Watch Together): the member's number in the call's roster
  onGroupSignal?: (id: number, channel: number, packet: Uint8Array) => void;
  // One line about a group call's relays and audio for libertad.log (the main process writes it)
  onLog?: (line: string) => void;
  // The saved groups of this identity (without one, groups are kept in memory), and who is told when a message of a group arrives
  groupStore?: GroupStore;
  onGroupChat?: (id: string, m: P2pGroupMessage) => void;
  // Who is writing in a saved group changed: their call keys, in the order they started
  onGroupTyping?: (id: string, keys: string[]) => void;
  onGroupFile?: (e: P2pGroupFileEvent) => void;
  // The key pair of group calls (callKeySeed); without it this node takes no part in group calls
  callKeyPair?: { publicKey: Uint8Array; secretKey: Uint8Array };
  // The seed of the MLS signature key (mlsSignSeed)
  mlsSeed?: Uint8Array;
  // Group calls, for tests: how long before a member makes the commit the admin was slow to make
  groupFallbackMs?: number;
  // Group calls: how long a lost link may be mended, and how long someone who accepted has to get through (tests make them short)
  groupGraceMs?: number;
  groupJoinMs?: number;
  // Group calls: the Opus bitrate (kbit/s) the relay's speed limit on a sender is figured from
  groupAudioKbps?: number;
  // Group calls, Step 4: what this device is and allows as a relay (the page keeps it current with setGroupDevice), and the timers of the
  // relay machinery (tests make them short)
  groupDevice?: Partial<DeviceFacts>;
  groupTune?: Partial<GroupTune>;
}

export class P2p {
  private o: P2pOptions;
  private selfKey: string;
  private server: DhtServer | null = null;
  private peers = new Map<string, Conn>();
  private strangers = new Set<Conn>();
  private connecting = new Set<string>();
  // Lookups in a row that found no announcement at all while the node was joined: the node's picture of the network is probably stale
  private emptyLookups = 0;
  private lastNudge = 0;
  private startedAt = 0;
  private retries = new Map<string, { timer: ReturnType<typeof setTimeout>; step: number }>();
  private stopped = true;
  private ringTimer: ReturnType<typeof setTimeout> | undefined;
  private call: P2pCall | null = null;
  private chat: P2pChatMessage[] = [];
  private myMute = { muted: false, deafened: false };
  private lastEnd: P2pState['lastEnd'] = null;
  private error = '';
  private starting = false;
  private mine: OwnProfile | null = null;
  private profileLater = new Set<string>();
  // The largest picture of a friend that is fetched (bytes): the limit in Settings. 0: none. 64 Mbit until the page says.
  private pictureLimit = 8_000_000;
  private profileWork = new Map<string, Promise<void>>();
  // The call key each friend told us in their hello, and the other way round. A call key is claimed by the first friend who says it.
  private callKeys = new Map<string, string>();
  private callOwners = new Map<string, string>();
  private groups: GroupCalls | null = null;
  private hub: GroupHub | null = null;

  constructor(o: P2pOptions) {
    this.o = o;
    this.selfKey = hex(o.keyPair.publicKey);
    // The call keys friends told me before (kept on disk): a member of a saved group is known as my friend even when that friend is offline
    for (const f of o.store.data.friends) if (f.callKey && !this.callOwners.has(f.callKey)) { this.callKeys.set(f.key, f.callKey); this.callOwners.set(f.callKey, f.key); }
    if (o.callKeyPair) {
      this.groups = new GroupCalls({
        dht: o.dht, keyPair: o.callKeyPair, ringMs: o.ringMs, graceMs: o.groupGraceMs, joinMs: o.groupJoinMs, audioKbps: o.groupAudioKbps, mlsSeed: o.mlsSeed, fallbackMs: o.groupFallbackMs, device: o.groupDevice, tune: o.groupTune,
        host: {
          selfKey: this.selfKey,
          selfName: () => this.o.name,
          online: key => !!this.peers.get(key)?.greeted,
          friendCallKey: key => this.callKeys.get(key),
          friendOfCallKey: callKey => this.callOwners.get(callKey),
          friendName: key => this.friend(key)?.name || this.peers.get(key)?.theirName || `${key.slice(0, 8)}…`,
          sendFriend: (key, frame) => this.sendTo(key, frame),
          inCall: () => !!this.call,
          changed: () => this.push(),
          audio: (id, frame, last, opus, music, fx) => this.o.onGroupAudio?.(id, frame, last, opus, music, fx),
          signal: (id, channel, packet) => this.o.onGroupSignal?.(id, channel, packet),
          log: line => this.o.onLog?.(line),
          groupInfo: id => this.hub?.info(id),
          granted: g => { void this.hub?.granted(g); },
          joined: (id, key, name) => this.hub?.joined(id, key, name),
          handover: h => this.hub?.handover(h)
        }
      });
      this.hub = new GroupHub({
        dht: o.dht, keyPair: o.callKeyPair, store: o.groupStore ?? new GroupStore(), calls: this.groups,
        name: () => this.o.name,
        friendOfCallKey: callKey => this.callOwners.get(callKey),
        friends: () => this.data.friends,
        friendName: key => this.friend(key)?.name || this.peers.get(key)?.theirName || `${key.slice(0, 8)}…`,
        changed: () => this.push(),
        onRemoved: id => { if (this.groups?.groupCall()?.groupId === id) this.groups.leave(); },
        onChat: (id, m) => this.o.onGroupChat?.(id, m),
        onTyping: (id, keys) => this.o.onGroupTyping?.(id, keys),
        onFile: e => this.o.onGroupFile?.(e),
        onFriendRequest: (callKey, code, name, nonce) => { void this.viaServer((d, self) => applyGroupRequest(d, self, callKey, code, name, nonce), code); }
      });
    }
  }

  get publicKey(): string { return this.selfKey; }
  private get data() { return this.o.store.data; }
  private friend = (key: string) => this.data.friends.find(f => f.key === key);

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.starting = true;
    this.startedAt = Date.now();
    this.error = '';
    this.push();
    try {
      const server = this.o.dht.createServer({ firewall: pk => !this.allowed(hex(pk)) }, socket => this.attach(socket, false));
      this.server = server;
      // listen() announces this node to the network and only answers when that is done: on a slow or blocked network that takes a
      // long time, or never. Calling friends does not need the announcement, so they are tried after a short wait, and the
      // announcement carries on in the background (a failure of it is shown as the error, not as a node that never starts).
      const listening = server.listen(this.o.keyPair);
      // A failed announcement is shown, and tried again with a growing wait while this node is on (before, a node whose first announcement
      // failed stayed unreachable until the person went offline and online again)
      listening.catch(e => { if (this.server === server && !this.stopped) { this.error = (e as Error).message || 'Could not announce on the network'; this.push(); this.reannounce(server, 0); } });
      listening.then(() => { if (this.server === server && this.error) { this.error = ''; this.push(); } }, () => {});
      await Promise.race([listening.catch(() => {}), new Promise<void>(r => setTimeout(r, LISTEN_WAIT_MS))]);
      if (this.stopped) return;
      for (const f of this.data.friends) this.reach(f.key, 0);
      // A node that has just started cannot tell what its router does, so a hole punch to a friend over the internet is given up at once
      // (friends on the same Wi-Fi need no punch and are fine). Once the node is warm the friends who did not answer are tried again now,
      // not after the next wait in the list.
      await this.hub?.start();
      // Once the node knows enough of the network its announcement is made again: the first one was made with an almost empty table, and
      // a friend who looks me up after that may not find it (the reason friends only showed up after something nudged the node)
      if (this.o.warm) void this.o.warm().catch(() => {}).then(() => { if (this.stopped) return; this.refreshAll(); this.reachMissing(); });
      this.maintain = setInterval(() => {
        if (this.stopped) return;
        if (!this.data.friends.some(f => !this.peers.has(f.key))) return;
        this.refreshAll();
        this.reachMissing(1000);
      }, MAINTAIN_MS);
      this.maintain.unref?.();
    } catch (e) {
      this.error = (e as Error).message || 'Could not join the network';
      this.stopped = true;
    } finally {
      this.starting = false;
      this.push();
    }
  }

  private reannounce(old: DhtServer, step: number): void {
    const wait = [5000, 15000, 45000, 120000][Math.min(step, 3)];
    const timer = setTimeout(() => {
      if (this.stopped || this.server !== old) return;
      let next: DhtServer;
      try { next = this.o.dht.createServer({ firewall: pk => !this.allowed(hex(pk)) }, socket => this.attach(socket, false)); } catch { return this.reannounce(old, step + 1); }
      this.server = next;
      void old.close().catch(() => {});
      const again = next.listen(this.o.keyPair);
      again.then(() => { if (this.server === next && this.error) { this.error = ''; this.push(); } }, e => {
        if (this.server === next && !this.stopped) { this.error = (e as Error).message || 'Could not announce on the network'; this.push(); this.reannounce(next, step + 1); }
      });
    }, wait);
    (timer as { unref?: () => void }).unref?.();
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.server) return;
    this.stopped = true;
    clearInterval(this.maintain);
    this.maintain = undefined;
    if (this.call) this.finishCall('hangup', true);
    // Before the friend links go: ending a group call takes back invites over them
    await this.groups?.stop();
    await this.hub?.stop();
    for (const r of this.retries.values()) clearTimeout(r.timer);
    this.retries.clear();
    for (const c of [...this.peers.values(), ...this.strangers]) { clearTimeout(c.timer); c.socket.destroy(); }
    this.peers.clear();
    this.strangers.clear();
    this.connecting.clear();
    const server = this.server;
    this.server = null;
    // close() tells the network to forget this node and waits for the answers, which never come on a bad network: not waited for long
    await Promise.race([server?.close().catch(() => {}), new Promise<void>(r => setTimeout(r, CLOSE_WAIT_MS))]);
    this.push();
  }

  // ─── Who may connect ────────────────────────────────────────────────────────

  private known = (key: string) => !!this.friend(key);
  // Strangers get in only to send a request, and only while requests are accepted
  private allowed(key: string): boolean {
    if (key === this.selfKey || this.data.blocked.includes(key)) return false;
    // A stranger may also be the answer to a request of mine, which only its secret can tell
    return this.known(key) || this.data.acceptRequests || this.data.sent.length > 0;
  }

  // ─── Connections ────────────────────────────────────────────────────────────

  private attach(socket: DhtSocket, outgoing: boolean): void {
    socket.on('error', () => {});
    const key = hex(socket.remotePublicKey);
    if (!this.allowed(key)) { socket.destroy(); return; }
    const conn: Conn = { socket, key, outgoing, lastData: Date.now(), reader: new FrameReader(), known: this.known(key), greeted: false, theirName: '', wanted: new Map(), sendQueue: [], pumping: false };
    socket.on('data', (chunk: Buffer) => this.onData(conn, chunk));
    socket.on('close', () => this.onClose(conn));

    if (!conn.known) {
      // A stranger: wait for a request, and no longer than a few seconds
      this.strangers.add(conn);
      conn.timer = setTimeout(() => socket.destroy(), 10000);
      return;
    }
    const old = this.peers.get(key);
    if (old) {
      // The same friend on two computers (one identity, two devices) dials me in turn. Taking each newer link over the older one made them
      // push each other out for ever: the friend showed online, then offline, and a call on the one that lost was cut. A link that is
      // working (something arrived in the last few seconds) is kept, and the second one of the same side is turned away.
      if (old.outgoing === outgoing && !old.socket.destroyed && Date.now() - (old.lastData ?? 0) < LIVE_LINK_MS) { socket.destroy(); return; }
      // Both of us connected at once: keep the one the smaller key opened. Two from the same side: the newer.
      const keepNew = old.outgoing === outgoing || outgoing === keepsOutgoing(this.selfKey, key);
      if (!keepNew) { socket.destroy(); return; }
      this.peers.delete(key);
      old.socket.destroy();
    }
    this.peers.set(key, conn);
    this.retries.delete(key);
    if (this.call?.key === key) this.callBack();
    socket.write(encodeJson(P2P.hello, { name: this.o.name, ...(this.o.hash && { hash: this.o.hash }), ...(this.groups && { callKey: this.groups.callKey }) }));
    const f = this.friend(key)!;
    socket.write(f.status === 'pending' ? encodeJson(P2P.request, { name: this.o.name }) : f.answer ? encodeJson(P2P.accept, { nonce: f.answer }) : encodeFrame(P2P.accept));
    if (this.call?.key === key && this.call.state === 'active') this.sendTo(key, encodeJson(P2P.state, this.myMute));
    this.sendProfileTo(key);
  }

  private onClose(conn: Conn): void {
    clearTimeout(conn.timer);
    this.strangers.delete(conn);
    if (this.peers.get(conn.key) !== conn) return;
    this.peers.delete(conn.key);
    // A call in progress is held while the link is made again (a network change, a VPN, a Wi-Fi that dropped), not ended
    const held = this.call?.key === conn.key && this.call.state === 'active' && !this.stopped;
    if (this.call?.key === conn.key && !held) this.finishCall('lost', false);
    if (held) this.holdCall();
    this.push();
    if (!this.stopped) this.reach(conn.key, 0, held ? 0 : 1500);
  }

  private callGrace: ReturnType<typeof setTimeout> | undefined;
  private maintain: ReturnType<typeof setInterval> | undefined;
  private holdCall(): void {
    if (!this.call) return;
    this.call = { ...this.call, reconnecting: true };
    if (this.callGrace) return;
    this.callGrace = setTimeout(() => {
      this.callGrace = undefined;
      if (this.call?.reconnecting) this.finishCall('lost', false);
    }, this.o.callGraceMs ?? CALL_GRACE_MS);
    this.callGrace.unref?.();
  }
  private callBack(): void {
    clearTimeout(this.callGrace);
    this.callGrace = undefined;
    if (this.call?.reconnecting) { this.call = { ...this.call, reconnecting: false }; this.push(); }
  }

  // Tries to reach a friend now or after a delay, and again later while they are away
  private reach(key: string, step: number, delay = 0): void {
    if (this.stopped || !this.friend(key) || this.peers.has(key) || this.connecting.has(key)) return;
    const old = this.retries.get(key);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => this.connect(key, step), delay);
    timer.unref?.();
    this.retries.set(key, { timer, step });
  }

  // The node, the friend server, the call servers and the doors of the saved groups all announce themselves again
  private refreshAll(): void {
    refreshNode(this.o.dht, this.server ? [this.server] : []);
    this.groups?.refreshServers();
    this.hub?.refreshDoors();
  }

  // Every friend who is not connected is tried now, with the waits starting over (the ones in the middle of a try are left alone)
  private reachMissing(delay = 0): void {
    if (this.stopped) return;
    for (const f of this.data.friends) if (!this.peers.has(f.key) && !this.connecting.has(f.key)) this.reach(f.key, 0, delay);
  }

  // The network under the node changed (Wi-Fi to mobile data, a new Wi-Fi, the phone woke up): the node and its server tell the DHT where
  // they are now, and the friends who are away are tried again at once instead of after a wait of up to a minute. A friend whose link is
  // still up is left alone: a link that died with the old network closes by itself, and onClose dials again.
  networkChanged(): void {
    if (this.stopped) return;
    this.refreshAll();
    this.reachMissing(500);
    // The links that are up are held to a shorter silence for a moment: one that died with the old network closes within seconds
    // (and is dialed again, with the call held meanwhile), one that still works answers with its next keepalive and goes on
    for (const c of this.peers.values()) probeLink(c.socket);
    this.groups?.probeLinks();
    this.hub?.probeLinks();
  }

  private connect(key: string, step: number): void {
    this.retries.delete(key);
    if (this.stopped || !this.friend(key) || this.peers.has(key) || this.connecting.has(key)) return;
    this.connecting.add(key);
    const waits = this.o.retryMs ?? [5000, 15000, 30000, 60000];
    const next = () => { this.connecting.delete(key); this.reach(key, step + 1, waits[Math.min(step, waits.length - 1)]); };
    let socket: DhtSocket;
    try { socket = this.o.dht.connect(unhex(key), { keyPair: this.o.keyPair }); } catch { return next(); }
    // The reason is what tells a phone that cannot reach the network (no bootstrap), a friend who is not online
    // (PEER_NOT_FOUND) and routers that do not let a connection through (HOLEPUNCH_*, CONNECTION_FAILED) apart
    let why = '';
    socket.on('error', e => { why = (e as { code?: string })?.code || (e as Error)?.message || 'error'; });
    let opened = false;
    socket.once('open', () => {
      opened = true;
      this.emptyLookups = 0;
      this.connecting.delete(key);
      if (this.stopped) return socket.destroy();
      this.attach(socket, true);
    });
    socket.once('close', () => {
      if (opened) return;
      const d = this.o.dht;
      console.log(`[p2p] could not reach ${key.slice(0, 8)} (try ${step + 1}): ${why || 'closed'} | bootstrapped ${d.bootstrapped} | firewalled ${d.firewalled} | randomized ${d.randomized} | nodes ${d.nodes?.length ?? '-'} | public ${d.host ?? '-'}:${d.port ?? '-'}`);
      // A node that has not joined yet finds nobody, and that says nothing about the friend: look again in a moment, with the
      // waits (which are for friends who are really away) not used up
      if (!d.bootstrapped && Date.now() - this.startedAt < 45_000) {
        this.connecting.delete(key);
        this.reach(key, step, 1500);
        return;
      }
      // Joined, yet the lookup found no announcement at all. One friend can simply be offline, but several in a row (or the
      // same one again and again) mean the node's routing table or its announcement is stale, which is what a phone has after
      // the network under it changed or the app slept. Look the network up again and announce again, at most once every 30 s.
      if (why === 'PEER_NOT_FOUND' && ++this.emptyLookups >= 3 && Date.now() - this.lastNudge > 30_000) {
        this.emptyLookups = 0;
        this.lastNudge = Date.now();
        this.refreshAll();
        if (this.o.warm) void this.o.warm().catch(() => {});
      }
      next();
    });
  }

  private sendTo(key: string, frame: Uint8Array): boolean {
    const c = this.peers.get(key);
    if (!c || c.socket.destroyed) return false;
    c.socket.write(frame);
    return true;
  }

  // ─── Messages ───────────────────────────────────────────────────────────────

  private onData(conn: Conn, chunk: Buffer): void {
    // A plain Uint8Array, so that slices are copies and what goes to the page is not a Buffer view
    conn.lastData = Date.now();
    const frames = conn.reader.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if (!frames) return void conn.socket.destroy();
    for (const f of frames) {
      if (conn.socket.destroyed) return;
      if (!conn.known) { this.onStranger(conn, f.type, f.payload); continue; }
      // The connection may have turned into a friend's since it opened
      if (this.peers.get(conn.key) !== conn) return;
      this.onFriend(conn, f.type, f.payload);
    }
  }

  private onStranger(conn: Conn, type: number, payload: Uint8Array): void {
    const key = conn.key;
    if (type === P2P.hello) { conn.theirName = cleanName(decodeJson(payload)?.name); return; }
    if (type === P2P.accept) {
      // The answer to a request I sent through a server, from someone I was not on a server with: it carries the request's secret
      if (applyNonceAnswer(this.data, this.selfKey, key, conn.theirName, decodeJson(payload)?.nonce) === 'none') return;
      this.o.store.save();
      this.push();
      conn.socket.destroy();
      this.reach(key, 0, 300);
      return;
    }
    if (type !== P2P.request || !this.data.acceptRequests) return;
    if (this.data.requests.length < 50 && !this.data.requests.some(r => r.key === key)) {
      this.data.requests.push({ key, name: cleanName(decodeJson(payload)?.name) });
      this.o.store.save();
      this.push();
    }
    // Their answer comes by a new connection, from whichever side
    conn.socket.destroy();
  }

  private onFriend(conn: Conn, type: number, payload: Uint8Array): void {
    const key = conn.key;
    const f = this.friend(key);
    if (!f) return;
    switch (type) {
      case P2P.hello: {
        conn.greeted = true;
        conn.theirName = cleanName(decodeJson(payload)?.name);
        const hash = cleanHash(decodeJson(payload)?.hash);
        this.noteCallKey(key, cleanCallKey(decodeJson(payload)?.callKey));
        if (!f.name && conn.theirName) { f.name = conn.theirName; this.o.store.save(); }
        // Which Mumble certificate they have, so a profile card knows they are a friend
        if (hash && f.hash !== hash) { f.hash = hash; this.o.store.save(); }
        this.push();
        break;
      }
      case P2P.request:
        // They asked and I had asked them (or we already are): that settles it
        f.status = 'friend';
        this.sendTo(key, encodeFrame(P2P.accept));
        this.o.store.save();
        this.push();
        this.sendProfileTo(key);
        break;
      case P2P.accept:
        // Heard back: the secret of the request I accepted has done its work
        if (f.status === 'pending' || f.answer) { f.status = 'friend'; delete f.answer; this.o.store.save(); this.push(); this.sendProfileTo(key); }
        break;
      case P2P.invite:
        if (f.status !== 'friend' || !conn.greeted) break;
        // A call with this very friend that is being held while the link was down: they are ringing again, so it is over on their side.
        // Answering "busy" to the person I am in a call with (who is no longer in it) is what made every redial fail for up to 40 s.
        if (this.call?.key === key && (this.call.reconnecting || this.call.state === 'ringing')) this.finishCall('lost', true);
        if (this.call || this.groups?.busy()) { this.sendTo(key, encodeJson(P2P.decline, { busy: true })); break; }
        this.call = { key, dir: 'in', state: 'ringing', muted: false, deafened: false };
        this.lastEnd = null;
        this.startRing();
        this.push();
        break;
      case P2P.gcallInvite:
        if (f.status === 'friend' && conn.greeted) this.groups?.onInvite(key, payload);
        break;
      case P2P.gcallReply:
        if (f.status === 'friend' && conn.greeted) this.groups?.onReply(key, payload);
        break;
      case P2P.answer:
        if (this.call?.key === key && this.call.dir === 'out' && this.call.state === 'ringing') this.activate();
        break;
      case P2P.decline:
        if (this.call?.key === key && this.call.state === 'ringing') this.finishCall(decodeJson(payload)?.busy ? 'busy' : 'declined', false);
        break;
      case P2P.hangup:
        if (this.call?.key === key) this.finishCall('hangup', false);
        break;
      case P2P.state: {
        // They hold a call that is over here (the link was down while it ended): they are told, so that it ends there as well
        if (!this.call) { this.sendTo(key, encodeFrame(P2P.hangup)); break; }
        if (this.call.key !== key) break;
        const s = decodeJson(payload);
        this.call = { ...this.call, muted: s?.muted === true, deafened: s?.deafened === true };
        this.push();
        break;
      }
      case P2P.chat: {
        if (this.call?.key !== key || this.call.state !== 'active') break;
        const text = cleanChat(decodeJson(payload)?.text);
        if (text) this.addChat(false, text);
        break;
      }
      case P2P.profile: {
        if (f.status !== 'friend') break;
        const m = cleanManifest(decodeJson(payload));
        if (m) this.later(key, () => this.takeManifest(conn, m));
        break;
      }
      case P2P.profileWant: {
        if (f.status !== 'friend') break;
        const w = decodeJson(payload);
        const slot = w?.slot;
        const hash = cleanProfileHash(w?.hash);
        if (!isProfileSlot(slot) || !hash) break;
        const item = this.mine?.manifest.slots[slot];
        if (item?.kind !== 'file' || item.hash !== hash || !this.mine?.files.has(hash)) break;
        if (!conn.sendQueue.some(q => q.slot === slot && q.hash === hash)) conn.sendQueue.push({ slot, hash });
        void this.pump(conn);
        break;
      }
      case P2P.profileFile: {
        if (f.status !== 'friend') break;
        const h = decodeJson(payload);
        const slot = h?.slot;
        const item = isProfileSlot(slot) ? conn.wanted.get(slot) : undefined;
        // Only what I asked for, exactly as announced
        if (!isProfileSlot(slot) || !item || h?.hash !== item.hash || h?.size !== item.size || h?.mime !== item.mime) { conn.incoming = undefined; break; }
        conn.incoming = { slot, item, chunks: [], got: 0 };
        break;
      }
      case P2P.profileData: {
        const inc = conn.incoming;
        const d = decodeProfileData(payload);
        if (f.status !== 'friend' || !inc || !d || d.slot !== inc.slot) break;
        inc.got += d.bytes.length;
        if (inc.got > inc.item.size) { conn.incoming = undefined; break; }
        inc.chunks.push(d.bytes.slice());
        if (inc.got < inc.item.size) break;
        conn.incoming = undefined;
        this.later(key, () => this.takeFile(conn, inc));
        break;
      }
      case P2P.signal: {
        if (this.call?.key !== key || this.call.state !== 'active') break;
        const s = decodeSignalFrame(payload);
        if (s) this.o.onSignal?.(key, s.channel, s.packet);
        break;
      }
      case P2P.audio: {
        if (this.call?.key !== key || this.call.state !== 'active') break;
        const a = decodeAudio(payload);
        if (a) this.o.onAudio(key, a.frame, a.last, a.opus);
        break;
      }
    }
  }

  // The call key in a friend's hello: how a member of a group call is recognized as a friend. Not proof of anything by itself (the
  // friend only says it), so the first friend to claim a key keeps it, and it decides a label and never who may join.
  private noteCallKey(friend: string, callKey: string): void {
    if (!callKey || callKey === this.groups?.callKey) return;
    const owner = this.callOwners.get(callKey);
    if (owner && owner !== friend) return;
    const old = this.callKeys.get(friend);
    if (old && old !== callKey) this.callOwners.delete(old);
    this.callKeys.set(friend, callKey);
    this.callOwners.set(callKey, friend);
    const saved = this.friend(friend);
    if (saved && saved.callKey !== callKey) { saved.callKey = callKey; void this.o.store.save(); }
  }

  // ─── Profiles ───────────────────────────────────────────────────────────────

  // Work on one friend's saved profile goes one piece at a time, so two lists that arrive close together never mix
  private later(key: string, run: () => Promise<void>): void {
    const next = (this.profileWork.get(key) ?? Promise.resolve()).then(run).catch(() => {});
    this.profileWork.set(key, next);
    void next.then(() => { if (this.profileWork.get(key) === next) this.profileWork.delete(key); });
  }

  // The limit in Settings changed (bytes; 0: never fetch): what a friend's list holds is looked at again against it, so pictures that
  // are now allowed are asked for, pictures that are no longer allowed stop being fetched, and the page shows what fits.
  setPictureLimit(bytes: unknown): void {
    const n = Number(bytes);
    const next = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    if (next === this.pictureLimit) return;
    this.pictureLimit = next;
    for (const conn of this.peers.values()) {
      if (conn.lastManifest) { const m = conn.lastManifest; this.later(conn.key, () => this.takeManifest(conn, m)); }
      conn.incoming = conn.incoming && conn.incoming.item.size <= next ? conn.incoming : undefined;
    }
    for (const f of this.data.friends) this.o.onProfile?.(f.key);
  }

  // My profile, as the page has it now. Friends are told when it differs from what they were told last.
  setProfile(input: unknown): void {
    const next = buildOwnProfile(input);
    const changed = !this.mine || JSON.stringify(this.mine.manifest) !== JSON.stringify(next.manifest);
    this.mine = next;
    if (!changed) return;
    for (const f of this.data.friends) this.sendProfileTo(f.key);
  }

  // Only my description changed: it is a few lines of text, so friends get it at once, even while a call is on
  // (a picture change still waits for the call to end, see setProfile). The pictures in my list stay as they were.
  setProfileText(text: unknown): void {
    const t = typeof text === 'string' && text.length <= MAX_PROFILE_TEXT ? text : '';
    if (!this.mine) this.mine = buildOwnProfile({ text: t });
    else if (this.mine.manifest.text === t) return;
    else this.mine = { ...this.mine, manifest: { ...this.mine.manifest, text: t } };
    for (const f of this.data.friends) this.sendProfileTo(f.key, true);
  }

  private sendProfileTo(key: string, now = false): void {
    if (!this.mine || this.friend(key)?.status !== 'friend') return;
    if (this.call && !now) { this.profileLater.add(key); return; }
    this.sendTo(key, encodeJson(P2P.profile, this.mine.manifest));
  }

  // Their list: what changed against what I kept (by hash) is asked for, the rest stays as it is. Text and colors
  // are taken at once; a picture replaces the old one only when all of it has arrived.
  private async takeManifest(conn: Conn, m: ProfileManifest): Promise<void> {
    const store = this.o.profiles;
    const key = conn.key;
    if (!store || this.peers.get(key) !== conn) return;
    conn.lastManifest = m;
    const had = await store.meta(key);
    const next: KeptProfile = { text: m.text, slots: {} };
    const drop: Partial<Record<ProfileSlot, null>> = {};
    const wanted = new Map<ProfileSlot, ProfileItem & { kind: 'file' }>();
    let changed = m.text !== had.text;
    for (const slot of PROFILE_SLOTS) {
      const item = m.slots[slot];
      const old = had.slots[slot];
      if (!item) { if (old) { changed = true; if (old.kind === 'file') drop[slot] = null; } continue; }
      if (item.kind === 'color') {
        next.slots[slot] = item;
        if (!sameProfileItem(old, item)) changed = true;
        if (old?.kind === 'file') drop[slot] = null;
        continue;
      }
      if (old?.kind === 'file' && old.hash === item.hash && await store.has(key, slot)) {
        // The same picture: only its placement can differ
        next.slots[slot] = item;
        if (!sameProfileItem(old, item)) changed = true;
        continue;
      }
      // Larger than the limit in Settings: not fetched. An older, different picture is outdated and goes.
      if (!(item.size <= this.pictureLimit)) {
        if (old) changed = true;
        if (old?.kind === 'file') drop[slot] = null;
        continue;
      }
      // New or different: the old one stays until the new one is complete
      if (old?.kind === 'file') next.slots[slot] = old;
      wanted.set(slot, item);
    }
    conn.wanted = wanted;
    if (conn.incoming && conn.wanted.get(conn.incoming.slot)?.hash !== conn.incoming.item.hash) conn.incoming = undefined;
    if (changed) {
      await store.save(key, next, drop);
      this.o.onProfile?.(key);
    }
    this.askWanted(conn);
  }

  // Asks for the pictures that are missing. Not while a call is on (with anybody): the voice has the connection and the line to
  // the friend; the pictures are asked for again when the call is over.
  private askWanted(conn: Conn): void {
    if (this.call || this.peers.get(conn.key) !== conn) return;
    for (const [slot, item] of conn.wanted) this.sendTo(conn.key, encodeJson(P2P.profileWant, { slot, hash: item.hash }));
  }

  // A picture arrived whole: it must be the one that was announced
  private async takeFile(conn: Conn, inc: NonNullable<Conn['incoming']>): Promise<void> {
    const store = this.o.profiles;
    const key = conn.key;
    if (!store || this.friend(key)?.status !== 'friend') return;
    const bytes = new Uint8Array(inc.item.size);
    let at = 0;
    for (const c of inc.chunks) { bytes.set(c, at); at += c.length; }
    if (createHash('sha256').update(bytes).digest('hex') !== inc.item.hash) return;
    // Their list may have moved on while it was coming
    if (conn.wanted.get(inc.slot)?.hash !== inc.item.hash) return;
    conn.wanted.delete(inc.slot);
    const meta = await store.meta(key);
    meta.slots[inc.slot] = inc.item;
    await store.save(key, meta, { [inc.slot]: bytes });
    this.o.onProfile?.(key);
  }

  // Sends the pictures a friend asked for, one at a time, and not while we are in a call with them: the call's
  // voice has the connection first
  private async pump(conn: Conn): Promise<void> {
    if (conn.pumping) return;
    conn.pumping = true;
    try {
      while (conn.sendQueue.length && !conn.socket.destroyed && this.peers.get(conn.key) === conn) {
        if (this.call) return;
        const { slot, hash } = conn.sendQueue[0];
        const item = this.mine?.manifest.slots[slot];
        const bytes = this.mine?.files.get(hash);
        if (item?.kind !== 'file' || item.hash !== hash || !bytes) { conn.sendQueue.shift(); continue; }
        conn.socket.write(encodeJson(P2P.profileFile, { slot, hash, size: bytes.length, mime: item.mime }));
        let cut = false;
        for (let at = 0; at < bytes.length; at += PROFILE_CHUNK) {
          if (conn.socket.destroyed) return;
          if (this.call) { cut = true; break; }
          if (!conn.socket.write(encodeProfileData(slot, bytes.subarray(at, at + PROFILE_CHUNK)))) {
            await new Promise<void>(done => {
              const end = () => { conn.socket.off('drain', end); conn.socket.off('close', end); done(); };
              conn.socket.once('drain', end);
              conn.socket.once('close', end);
            });
          }
        }
        // A call began in the middle: it starts again from the top afterwards
        if (cut) return;
        conn.sendQueue.shift();
      }
    } finally {
      conn.pumping = false;
    }
  }

  // ─── Friends ────────────────────────────────────────────────────────────────

  async addFriend(key: string, name = ''): Promise<void> {
    if (key === this.selfKey) throw new Error('That is your own friend code.');
    const label = cleanName(name);
    const existing = this.friend(key);
    if (existing) {
      if (label) existing.name = label;
    } else {
      // Asking someone who already asked me is accepting
      const asked = this.data.requests.find(r => r.key === key);
      this.data.requests = this.data.requests.filter(r => r.key !== key);
      this.data.blocked = this.data.blocked.filter(k => k !== key);
      this.data.friends.push({ key, name: label || asked?.name || '', status: asked ? 'friend' : 'pending', at: Date.now() });
      clearRemoved(this.data, key);
    }
    await this.o.store.save();
    this.push();
    const c = this.peers.get(key);
    if (c) this.sendTo(key, this.friend(key)!.status === 'pending' ? encodeJson(P2P.request, { name: this.o.name }) : encodeFrame(P2P.accept));
    else this.reach(key, 0);
  }

  async acceptRequest(key: string): Promise<void> {
    const r = this.data.requests.find(x => x.key === key);
    if (!r) return;
    await this.addFriend(key, r.name);
    const f = this.friend(key);
    if (f && (r.hash || r.nonce)) {
      if (r.hash) f.hash = r.hash;
      // Shown to them over the friend network, so the answer arrives even when they are not on the server now
      if (r.nonce) f.answer = r.nonce;
      await this.o.store.save();
      this.push();
      const c = this.peers.get(key);
      if (c && f.answer) this.sendTo(key, encodeJson(P2P.accept, { nonce: f.answer }));
    }
  }

  // A request or answer that came through a Mumble server (see applyRequest, applyAnswer). A new friend is reached
  // right away, which is only when both sides have agreed.
  async viaServer(run: (d: Saved, self: string) => ServerResult, key = ''): Promise<ServerResult> {
    const result = run(this.data, this.selfKey);
    if (result === 'none') return result;
    await this.o.store.save();
    this.push();
    if (result === 'friend' && key) this.reach(key, 0);
    return result;
  }

  // Declining also blocks: that key can no longer connect at all
  async declineRequest(key: string): Promise<void> {
    this.data.requests = this.data.requests.filter(r => r.key !== key);
    if (!this.data.blocked.includes(key)) this.data.blocked.push(key);
    await this.o.store.save();
    this.push();
  }

  // Ends everything with that friend: a call, the connection, trying to reach them again
  dropConnection(key: string): void {
    if (this.call?.key === key) this.hangUp();
    const r = this.retries.get(key);
    if (r) clearTimeout(r.timer);
    this.retries.delete(key);
    this.profileWork.delete(key);
    const c = this.peers.get(key);
    this.peers.delete(key);
    c?.socket.destroy();
  }

  // Removing a friend removes everything kept about them: the entry, a request, their friend code, and their whole profile folder (pictures, cards, text).
  // at: when it was removed (a removal that came from another of the person's devices keeps its time)
  async removeFriend(key: string, at = Date.now()): Promise<void> {
    this.dropConnection(key);
    purgeFriend(this.data, key, at);
    await this.o.store.save();
    await this.o.profiles?.remove(key);
    this.push();
  }

  async unblock(key: string): Promise<void> {
    this.data.blocked = this.data.blocked.filter(k => k !== key);
    await this.o.store.save();
  }

  async renameFriend(key: string, name: string): Promise<void> {
    const f = this.friend(key);
    if (!f) return;
    f.name = cleanName(name);
    await this.o.store.save();
    this.push();
  }

  async setAcceptRequests(on: boolean): Promise<void> {
    this.data.acceptRequests = on;
    await this.o.store.save();
    if (!on) for (const c of this.strangers) c.socket.destroy();
    this.push();
  }

  // ─── Calls ──────────────────────────────────────────────────────────────────

  callFriend(key: string): boolean {
    const c = this.peers.get(key);
    // Calling the friend whose call is being held (the link dropped): the old call is let go, this is a new one
    if (this.call?.key === key && this.call.reconnecting) this.finishCall('lost', true);
    if (this.call || this.groups?.busy() || !c?.greeted || this.friend(key)?.status !== 'friend') return false;
    this.call = { key, dir: 'out', state: 'ringing', muted: false, deafened: false };
    this.lastEnd = null;
    this.sendTo(key, encodeFrame(P2P.invite));
    this.startRing();
    this.push();
    return true;
  }

  // A message to the person in the call; false when there is no call in progress to send it in
  sendChat(text: unknown): boolean {
    const c = this.call;
    const clean = cleanChat(text);
    if (!clean || c?.state !== 'active' || !this.sendTo(c.key, encodeJson(P2P.chat, { text: clean }))) return false;
    this.addChat(true, clean);
    return true;
  }

  private addChat(mine: boolean, text: string): void {
    this.chat = [...this.chat, { mine, text, at: Date.now() }].slice(-MAX_CHAT_KEPT);
    this.push();
  }

  acceptCall(): boolean {
    const c = this.call;
    if (!c || c.dir !== 'in' || c.state !== 'ringing' || !this.sendTo(c.key, encodeFrame(P2P.answer))) return false;
    this.activate();
    return true;
  }

  declineCall(): void {
    const c = this.call;
    if (!c || c.dir !== 'in' || c.state !== 'ringing') return;
    this.sendTo(c.key, encodeJson(P2P.decline, {}));
    this.finishCall('declined', true);
  }

  // Ends a call that is ringing or active (cancels a call I started)
  hangUp(): void {
    const c = this.call;
    if (!c) return;
    this.sendTo(c.key, encodeFrame(P2P.hangup));
    this.finishCall('hangup', true);
  }

  setMute(muted: boolean, deafened: boolean): void {
    this.myMute = { muted, deafened };
    if (this.call?.state === 'active') this.sendTo(this.call.key, encodeJson(P2P.state, this.myMute));
    this.groups?.setMute(muted, deafened);
  }

  // ─── Group calls (the logic is in group-core.ts) ────────────────────────────

  // Starts a group call and invites these friends (who have to be online); false when nobody could be invited or a call is on
  async startGroup(friendKeys: unknown, name = ''): Promise<boolean> {
    if (!this.groups || this.stopped || this.call || !Array.isArray(friendKeys)) return false;
    const keys = friendKeys.filter((k): k is string => typeof k === 'string' && this.friend(k)?.status === 'friend');
    return this.groups.create(keys, name);
  }

  // ─── Saved groups (the logic is in group-hub.ts) ────────────────────────────

  // Makes a group and, when friends are given, calls them into its first call (they get the group by accepting it). The group's id.
  async createSavedGroup(name: unknown, friendKeys: unknown): Promise<string> {
    if (!this.hub) throw new Error('Group calls are not available on this build');
    if (this.stopped) throw new Error('You are offline');
    if (typeof name !== 'string') throw new Error('The group needs a name');
    const id = await this.hub.create(name);
    if (!id) throw new Error('The group could not be made (name not accepted, or the network is not ready)');
    const keys = Array.isArray(friendKeys) ? friendKeys.filter((k): k is string => typeof k === 'string' && this.friend(k)?.status === 'friend') : [];
    if (keys.length && !this.call) await this.groups?.create(keys, '', { id, secret: this.hub.secretOf(id)!, name: this.hub.nameOf(id)! });
    return id;
  }
  adoptSavedGroups(): Promise<void> { return this.hub ? this.hub.adopt() : Promise.resolve(); }
  forgetSavedGroup(id: unknown): Promise<boolean> { return typeof id === 'string' && this.hub ? this.hub.forget(id) : Promise.resolve(false); }
  renameSavedGroup(id: unknown, name: unknown): boolean { return typeof id === 'string' && typeof name === 'string' && !!this.hub?.rename(id, name); }
  // Starts a call in a group: its people who are online are rung, or with ring false nobody is (the others see the call is on and can join)
  async callSavedGroup(id: unknown, ring: unknown = true): Promise<boolean> {
    if (!this.hub || this.stopped || this.call || typeof id !== 'string') return false;
    return this.hub.call(id, ring === false ? [] : undefined);
  }
  // Joins the call of a group that is on, late or not
  joinSavedGroup(id: unknown): boolean {
    if (!this.hub || this.stopped || this.call || typeof id !== 'string') return false;
    return this.hub.join(id);
  }
  // Rings members of the group into the call I am in, friends or not; friends that are not members yet are called in by the admin as before
  inviteSavedGroup(id: unknown, who: unknown): number {
    if (!this.hub || typeof id !== 'string' || !who || typeof who !== 'object') return 0;
    const o = who as Record<string, unknown>;
    const members = Array.isArray(o.members) ? o.members.filter((k): k is string => typeof k === 'string') : [];
    const friends = Array.isArray(o.friends) ? o.friends.filter((k): k is string => typeof k === 'string' && this.friend(k)?.status === 'friend') : [];
    // Bringing in people who are not in the group yet is a power of the group's roles; ringing its members is not
    return this.hub.ring(id, members) + (friends.length && this.hub.allowed(id, 'invite') ? this.groups?.invite(friends) ?? 0 : 0);
  }
  // Roles of a saved group (src/core/group-roles.ts): a change to them (see GroupHub.rolesAct), and a command for a person in the call: mute, deafen or
  // take out of the call. Both answer what to tell the person, '' when done.
  async groupRoles(id: unknown, act: unknown): Promise<string> {
    if (!this.hub || this.stopped) return 'You are offline. Go online in Friends.';
    return typeof id === 'string' ? this.hub.rolesAct(id, act) : 'That group could not be found.';
  }
  async groupMod(id: unknown, member: unknown, op: unknown): Promise<string> {
    if (!this.hub || this.stopped) return 'You are offline. Go online in Friends.';
    if (typeof id !== 'string' || typeof member !== 'string' || typeof op !== 'string' || !(MOD_OPS as readonly string[]).includes(op)) return 'Nothing to do.';
    return this.hub.mod(id, member, op as ModOp);
  }
  // Add friend, from a member of a group who is not a friend (their call key): my friend code goes to them over the group's own link and nothing
  // of theirs is learned until they accept. Both have to be online. Answers what to tell the person, or '' when it was sent (or accepted).
  async requestGroupFriend(id: unknown, callKey: unknown): Promise<string> {
    if (!this.hub || this.stopped) return 'You are offline. Go online in Friends.';
    if (typeof id !== 'string' || !callKeyOk(callKey)) return 'That person could not be found.';
    const owner = this.callOwners.get(callKey) ?? this.hub.guessedFriend(id, callKey);
    if (owner && this.friend(owner)?.status === 'friend') return 'They are already your friend.';
    // They asked me first: adding them back is accepting
    const theirs = this.data.requests.find(r => r.callKey === callKey);
    if (theirs) { await this.acceptRequest(theirs.key); return ''; }
    if (this.data.sent.some(s => s.callKey === callKey)) return 'You already sent them a request. It waits for them to accept.';
    const nonce = randomBytes(16).toString('hex');
    if (!(await this.hub.friendRequest(id, callKey, { code: this.selfKey, name: this.o.name, nonce }))) return 'They are not online right now (or their app cannot take a request from a group yet). A request can be sent while you are both online.';
    noteSentGroup(this.data, callKey, nonce);
    await this.o.store.save();
    this.push();
    return '';
  }
  // The page's channel in a saved group: a chat channel (where my messages go) or a voice channel (where the call I start or join is). See GroupHub.use.
  useGroupChannel(id: unknown, kind: unknown, ch: unknown): boolean { return typeof id === 'string' && !!this.hub?.use(id, kind, ch); }
  sendSavedGroup(id: unknown, text: unknown, re?: unknown): boolean { return typeof id === 'string' && typeof text === 'string' && !!this.hub?.send(id, text, re); }
  // A poll (question, answers, whether more than one may be picked, whether names are hidden, when voting ends or nothing), and my vote in one
  sendSavedGroupPoll(id: unknown, question: unknown, opts: unknown, multi: unknown, hide: unknown, end?: unknown): boolean { return typeof id === 'string' && !!this.hub?.sendPoll(id, question, opts, multi, hide, end); }
  voteSavedGroup(id: unknown, pollId: unknown, picks: unknown): boolean { return typeof id === 'string' && !!this.hub?.vote(id, pollId, picks); }
  // A picture, as its bytes (a Uint8Array over IPC), with a few words
  sendSavedGroupImage(id: unknown, bytes: unknown, text: unknown, re?: unknown): boolean {
    const b = bytes instanceof Uint8Array ? bytes : bytes && typeof bytes === 'object' && 'byteLength' in bytes ? new Uint8Array(bytes as ArrayBuffer) : null;
    return typeof id === 'string' && !!b && !!this.hub?.sendImage(id, b, typeof text === 'string' ? text : '', re);
  }
  // Edits a message of mine (everybody linked gets the new text) / deletes one on this device (a deletion tag stays, nothing is sent)
  editSavedGroupMessage(id: unknown, msgId: unknown, text: unknown): boolean { return typeof id === 'string' && typeof msgId === 'string' && typeof text === 'string' && !!this.hub?.edit(id, msgId, text); }
  deleteSavedGroupMessage(id: unknown, msgId: unknown): boolean { return typeof id === 'string' && typeof msgId === 'string' && !!this.hub?.deleteMessage(id, msgId); }
  clearSavedGroupMessages(id: unknown): boolean { return typeof id === 'string' && !!this.hub?.clearMessages(id); }
  savedGroupImage(id: unknown, h: unknown): Uint8Array | null { return typeof id === 'string' ? this.hub?.image(id, h) ?? null : null; }
  // Files of any kind in a group: handed over in pieces by the page, asked for from the others, and read back for saving (electron/group-hub.ts)
  beginGroupFile(id: unknown, name: unknown, size: unknown, mime: unknown): string | null { return typeof id === 'string' ? this.hub?.beginUpload(id, name, size, mime) ?? null : null; }
  // Answers once the piece is taken (queued for the disk); later than that only when the disk is far behind
  groupFilePiece(up: unknown, offset: unknown, bytes: unknown): Promise<boolean> {
    const b = bytes instanceof Uint8Array ? bytes : bytes && typeof bytes === 'object' && 'byteLength' in bytes ? new Uint8Array(bytes as ArrayBuffer) : null;
    return this.hub ? this.hub.uploadPiece(up, offset, b) : Promise.resolve(false);
  }
  endGroupFile(up: unknown, text: unknown, re?: unknown): Promise<boolean> { return this.hub ? this.hub.endUpload(up, typeof text === 'string' ? text : '', re) : Promise.resolve(false); }
  groupLinkStats() { return this.hub?.linkStats() ?? []; }
  loadGroupFile(up: unknown, file: unknown): Promise<boolean> { return this.hub ? this.hub.loadUpload(up, file) : Promise.resolve(false); }
  groupFileProgress(up: unknown): number { return this.hub?.uploadProgress(up) ?? -1; }
  abortGroupFile(up: unknown): void { if (typeof up === 'string') this.hub?.abortUpload(up); }
  getGroupFile(id: unknown, h: unknown): boolean { return typeof id === 'string' && !!this.hub?.getFile(id, h); }
  cancelGroupFile(id: unknown, h: unknown): boolean { return typeof id === 'string' && !!this.hub?.cancelFile(id, h); }
  groupFileInfo(id: unknown, h: unknown): { path: string; name: string; n: number; mime: string } | null { return typeof id === 'string' ? this.hub?.fileInfo(id, h) ?? null : null; }
  readGroupFile(id: unknown, h: unknown, off: unknown, len: unknown): Promise<Uint8Array | null> { return typeof id === 'string' && this.hub ? this.hub.readFile(id, h, off, len) : Promise.resolve(null); }
  savedGroupShareChanged(): void { this.hub?.shareChanged(); }
  savedGroupMessages(id: unknown): P2pGroupMessage[] { return typeof id === 'string' ? this.hub?.messages(id) ?? [] : []; }
  // I am writing in this group (or stopped): the members I am linked with are told, over the same links as the messages
  typingSavedGroup(id: unknown, on: unknown): boolean { return typeof id === 'string' && typeof on === 'boolean' && !!this.hub?.typing(id, on); }
  readSavedGroup(id: unknown): void { if (typeof id === 'string') this.hub?.read(id); }
  // More friends into the call I started: how many were invited
  inviteGroup(friendKeys: unknown): number {
    if (!Array.isArray(friendKeys)) return 0;
    return this.groups?.invite(friendKeys.filter((k): k is string => typeof k === 'string' && this.friend(k)?.status === 'friend')) ?? 0;
  }
  acceptGroup(): boolean { return this.groups?.accept() ?? false; }
  declineGroup(): void { this.groups?.decline(); }
  // A member leaves; for the admin this ends the call for everyone
  leaveGroup(): void { this.groups?.leave(); }
  endGroup(): boolean { return this.groups?.end() ?? false; }
  // One packet of my voice in the group call; late ones are dropped rather than queued. level: my input level in dBFS.
  sendGroupAudio(frame: unknown, last: boolean, level: unknown, opus: unknown): void {
    if (typeof frame !== 'number' || !(opus instanceof Uint8Array)) return;
    this.groups?.sendAudio(frame, last, typeof level === 'number' ? level : -100, opus);
  }
  // One packet of my music in the group call (a stream of its own, sent whatever my mute and deafen are), and the name of the song
  sendGroupMusic(frame: unknown, last: boolean, opus: unknown): void {
    if (typeof frame !== 'number' || !(opus instanceof Uint8Array)) return;
    this.groups?.sendMusic(frame, last, opus);
  }
  // One packet of a sound effect I play in the group call (a stream of its own: not music, and no name of it is told to the call)
  sendGroupFx(frame: unknown, last: boolean, opus: unknown): void {
    if (typeof frame !== 'number' || !(opus instanceof Uint8Array)) return;
    this.groups?.sendFx(frame, last, opus);
  }
  setGroupMusic(name: unknown): void { this.groups?.setMusic(typeof name === 'string' ? name : ''); }
  groupAudioStats() { return this.groups?.audioStats() ?? null; }
  // What this device spends on carrying a group call for others now (kbit/s); 0 when it relays nothing
  groupLoadKbps(): number { return this.groups?.loadKbps() ?? 0; }
  // The two shared relay settings and the device's metered / battery / charging state, for the relay decision (Step 4)
  setGroupDevice(d: unknown): void {
    if (!d || typeof d !== 'object') return;
    const o = d as Record<string, unknown>;
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    this.groups?.setDevice({
      ...(typeof o.relayForOthers === 'boolean' && { relayForOthers: o.relayForOthers }), ...(num(o.relayMaxUploadKbps) !== undefined && { relayMaxUploadKbps: Math.max(0, num(o.relayMaxUploadKbps)!) }),
      ...(typeof o.metered === 'boolean' && { metered: o.metered }), ...(num(o.batteryPct) !== undefined && { batteryPct: Math.max(-1, Math.min(100, num(o.batteryPct)!)) }),
      ...(typeof o.charging === 'boolean' && { charging: o.charging }), ...(num(o.cpu) !== undefined && { cpu: Math.max(0, Math.min(1, num(o.cpu)!)) }),
      ...(typeof o.busy === 'boolean' && { busy: o.busy })
    });
  }
  // Test and diagnostics hooks
  groupInternals() { return this.groups; }
  kickGroup(id: unknown): boolean { return typeof id === 'number' && Number.isInteger(id) ? this.groups?.kick(id) ?? false : false; }

  // A setup message for what is shared in the call; false when there is no call in progress to send it in
  sendSignal(channel: unknown, packet: unknown): boolean {
    const c = this.call;
    if (c?.state !== 'active' || (channel !== SIGNAL_CHANNEL.share && channel !== SIGNAL_CHANNEL.watch && channel !== SIGNAL_CHANNEL.draw)) return false;
    if (!(packet instanceof Uint8Array) || !packet.length || packet.length > MAX_SIGNAL) return false;
    return this.sendTo(c.key, encodeSignalFrame(channel, packet));
  }

  // A setup message for what I share in the group call, to one member (by roster number); false when it could not be sent
  sendGroupSignal(to: unknown, channel: unknown, packet: unknown): boolean {
    if (!this.groups || typeof to !== 'number' || (channel !== SIGNAL_CHANNEL.share && channel !== SIGNAL_CHANNEL.watch && channel !== SIGNAL_CHANNEL.draw)) return false;
    if (!(packet instanceof Uint8Array) || !packet.length || packet.length > MAX_SIGNAL) return false;
    return this.groups.sendSignal(to, channel, packet);
  }

  // One packet of my voice; late ones are dropped rather than queued behind a slow connection
  sendAudio(frame: number, last: boolean, opus: Uint8Array): void {
    const c = this.call;
    if (!c || c.state !== 'active') return;
    const conn = this.peers.get(c.key);
    if (!conn || conn.socket.destroyed || (conn.socket.writableLength > 32 * 1024 && !last)) return;
    conn.socket.write(encodeAudio(frame, last, opus));
  }

  private activate(): void {
    if (!this.call) return;
    clearTimeout(this.ringTimer);
    this.call = { ...this.call, state: 'active' };
    this.sendTo(this.call.key, encodeJson(P2P.state, this.myMute));
    this.push();
  }

  private startRing(): void {
    clearTimeout(this.ringTimer);
    this.ringTimer = setTimeout(() => {
      if (this.call?.state !== 'ringing') return;
      const mine = this.call.dir === 'out';
      if (mine) this.sendTo(this.call.key, encodeFrame(P2P.hangup));
      this.finishCall('unanswered', true);
    }, this.o.ringMs ?? 45000);
    this.ringTimer.unref?.();
  }

  private finishCall(reason: NonNullable<P2pState['lastEnd']>['reason'], quiet: boolean): void {
    const c = this.call;
    clearTimeout(this.ringTimer);
    clearTimeout(this.callGrace);
    this.callGrace = undefined;
    this.call = null;
    // What was typed during a call goes with it
    this.chat = [];
    if (c) this.lastEnd = { key: c.key, reason };
    if (!quiet || c) this.push();
    // My list for the friends it was held back from, and the pictures that waited for the call to end
    const later = [...this.profileLater]; this.profileLater.clear();
    for (const k of later) this.sendProfileTo(k);
    for (const conn of this.peers.values()) {
      if (conn.wanted.size) this.askWanted(conn);
      if (conn.sendQueue.length) void this.pump(conn);
    }
  }

  // ─── State for the page ─────────────────────────────────────────────────────

  snapshot(): P2pState {
    return {
      ...emptyP2pState(),
      running: !this.stopped,
      starting: this.starting,
      error: this.error,
      self: { key: this.selfKey, name: this.o.name },
      acceptRequests: this.data.acceptRequests,
      friends: this.data.friends.map(f => ({ key: f.key, name: f.name || this.peers.get(f.key)?.theirName || '', status: f.status, online: !!this.peers.get(f.key)?.greeted, ...(f.hash && { hash: f.hash }) })),
      requests: this.data.requests.map(r => ({ ...r })),
      friendHashes: friendHashes(this.data),
      sentHashes: sentHashes(this.data),
      sentCallKeys: sentCallKeys(this.data),
      call: this.call ? { ...this.call } : null,
      chat: this.chat.map(m => ({ ...m })),
      lastEnd: this.lastEnd,
      group: this.groups?.snapshot() ?? null,
      groupEnd: this.groups?.lastEnd ? { ...this.groups.lastEnd } : null,
      groups: this.hub?.snapshot() ?? []
    };
  }

  private push(): void {
    this.hub?.refresh();
    this.o.onState(this.snapshot());
  }
}
