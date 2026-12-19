// What is kept of the saved groups of one identity: for each group its name, its secret, the people who hold it, and when its messages were last
// read; and its messages, one file per group. Without a folder everything stays in memory (tests). See "Saved groups" in src/core/group-wire.ts.
import { promises as fs, mkdirSync, writeFileSync, renameSync, rmSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { parseEntry, MAX_ROLE_ENTRIES, type RoleEntry } from '../src/core/group-roles.ts';
import {
  MAX_GROUP_KEPT, byTime, cleanImgHash, cleanMsgId, cleanCallKey, type GroupDel, cleanGroupId, cleanGroupName, cleanGroupSecret, parseGroupMsg, parsePeople, mergePeople, unhex, toHex, type GroupMsg, type GroupPeople
} from '../src/core/group-wire.ts';

const mac = (key: Uint8Array, text: string): Uint8Array => new Uint8Array(createHmac('sha256', key).update(text).digest());

// The id of a group: made from its secret, so whoever has the id alone can not work the secret out
export const groupIdOf = (secret: Uint8Array): string => toHex(mac(secret, 'libertad/group/id/v1').subarray(0, 16));
export const newGroupSecret = (): Uint8Array => new Uint8Array(randomBytes(32));

// Ed25519 public key of a seed, in plain BigInt: it does not depend on what the crypto library of the runtime can do with key objects
// (Electron's can not always make a public key from a private one), and it is checked against HyperDHT's own key pairs in the tests.
const P = (1n << 255n) - 19n;
const D = ((P - 121665n) * modPow(121666n, P - 2n)) % P;
function modPow(b: bigint, e: bigint, m = P): bigint { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; }
type Pt = [bigint, bigint, bigint, bigint];
const md = (a: bigint): bigint => ((a % P) + P) % P;
const add = (p: Pt, q: Pt): Pt => {
  const A = md((p[1] - p[0]) * (q[1] - q[0])), B = md((p[1] + p[0]) * (q[1] + q[0])), C = md(2n * p[3] * q[3] * D), E = md(2n * p[2] * q[2]);
  const F = B - A, G = E - C, H = E + C, I = B + A;
  return [md(F * G), md(H * I), md(G * H), md(F * I)];
};
const BASE_Y = 4n * modPow(5n, P - 2n) % P;
const sqrtM1 = modPow(2n, (P - 1n) / 4n);
function baseX(): bigint {
  const y2 = BASE_Y * BASE_Y % P, x2 = md((y2 - 1n) * modPow(D * y2 + 1n, P - 2n));
  let x = modPow(x2, (P + 3n) / 8n);
  if (md(x * x - x2) !== 0n) x = x * sqrtM1 % P;
  return x & 1n ? P - x : x;
}
function edPublic(seed: Uint8Array): Uint8Array {
  const h = createHash('sha512').update(seed).digest();
  h[0] &= 248; h[31] &= 127; h[31] |= 64;
  let k = 0n;
  for (let i = 31; i >= 0; i--) k = (k << 8n) | BigInt(h[i]);
  const bx = baseX();
  let Q: Pt = [0n, 1n, 1n, 0n], N: Pt = [bx, BASE_Y, 1n, bx * BASE_Y % P];
  while (k > 0n) { if (k & 1n) Q = add(Q, N); N = add(N, N); k >>= 1n; }
  const zi = modPow(Q[2], P - 2n), x = md(Q[0] * zi), y = md(Q[1] * zi);
  const out = new Uint8Array(32);
  let v = y | ((x & 1n) << 255n);
  for (let i = 0; i < 32; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}

// The key pair of one member's door in a group: anyone who holds the secret can make it, nobody else can. HyperDHT's key pair is an Ed25519 seed
// followed by the public key.
export function doorKeyPair(secret: Uint8Array, memberKey: string): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const seed = mac(secret, `libertad/group/door/v1\n${memberKey}`);
  const pub = edPublic(seed);
  return { publicKey: pub, secretKey: new Uint8Array(Buffer.concat([seed, pub])) };
}

// What the dialer of a door says to prove that it holds the secret: tied to both keys, so it can not be replayed to another door or by another key
export const doorProof = (secret: Uint8Array, groupId: string, dialerKey: string, doorKey: string): string =>
  toHex(mac(secret, `libertad/group/hello/v1\n${groupId}\n${dialerKey}\n${doorKey}`));

export interface GroupRecord {
  id: string;
  name: string;
  secret: string;
  createdAt: number;
  people: GroupPeople;
  // Messages by others up to this time are read
  readAt: number;
  // The signed entries of the group's roles (src/core/group-roles.ts), all of them checked before they were kept
  roles?: RoleEntry[];
  // The owner of the group (call key), pinned when this computer learned it (see pickOwner in src/core/group-roles.ts)
  owner?: string;
}

export const cleanGroupRecord = (v: unknown): GroupRecord | null => {
  const o = v as Record<string, unknown> | null;
  const secret = cleanGroupSecret(o?.secret), id = cleanGroupId(o?.id), name = cleanGroupName(o?.name);
  if (!o || !secret || !id || !name || groupIdOf(unhex(secret)) !== id) return null;
  const people = parsePeople(o.people as Record<string, unknown>) ?? { members: [], gone: [] };
  const roles = Array.isArray(o.roles) ? (o.roles as unknown[]).slice(0, MAX_ROLE_ENTRIES).map(parseEntry).filter((e): e is RoleEntry => !!e) : [];
  return { id, name, secret, createdAt: Number(o.createdAt) > 0 ? Number(o.createdAt) : Date.now(), people, readAt: Number(o.readAt) > 0 ? Number(o.readAt) : 0, ...(roles.length && { roles }), ...(cleanCallKey(o.owner) && { owner: cleanCallKey(o.owner) }) };
};

// What is kept of the messages (Settings > Groups > Message history): on keeps them on disk, up to a number per group (0 = no limit); off keeps
// them in memory for this session only, and removes the files. One setting for every store, since the page sets it for the person.
export const groupHistory = { keep: true, limit: MAX_GROUP_KEPT };
// Messages deleted: only a deletion tag is kept in their place (the id, the author, the time and the author's signature of the deletion), so that
// nobody's history sharing brings them back and the tag can be handed on to a member who missed the deletion. They are not messages, so they do
// not count toward the limit above; this only stops the list of tags from growing without end (the oldest go first). A tag without a signature
// (a message deleted here while offline, which nobody was told) stays on this device only.
interface Dead { at: number; author: string; sig: string }
const MAX_DEAD = 5000;
const MAX_GONE = 500;
const stores = new Set<GroupStore>();
const capOf = (): number => groupHistory.keep ? (groupHistory.limit > 0 ? groupHistory.limit : Infinity) : MAX_GROUP_KEPT;
export const flushGroupStores = (): void => { for (const s of stores) s.flushSync(); };
export function setGroupHistory(keep: unknown, limit: unknown): void {
  groupHistory.keep = keep !== false;
  const n = Math.floor(Number(limit));
  groupHistory.limit = Number.isFinite(n) ? Math.min(10_000_000, Math.max(0, n)) : MAX_GROUP_KEPT;
  for (const s of stores) s.applyHistory();
}

// Settings > Groups > Share history with others. on: this device compares what it holds with the others who are in the group and sends and takes
// what is missing (older messages); off: it does none of it (messages sent while both are online still arrive). messages and images choose which
// kinds are compared, sent and taken. The page sets it, like the history setting above.
export const groupShare = { on: true, messages: true, images: true };
export function setGroupShare(on: unknown, messages: unknown, images: unknown): void {
  groupShare.on = on !== false;
  groupShare.messages = messages !== false;
  groupShare.images = images !== false;
}
// Whether a message may be compared, sent and taken as history now: a picture message by the pictures switch, any other by the messages switch
// Pictures and files are what the "images" setting is about
export const sharesMsg = (m: { img?: unknown; file?: unknown }): boolean => groupShare.on && (m.img || m.file ? groupShare.images : groupShare.messages);

export class GroupStore {
  groups = new Map<string, GroupRecord>();
  // Groups that were left or forgotten here, and when: a sync between the person's own devices passes the removal on, and does not bring back a
  // group that was removed later than it was joined (the newest MAX_GONE are kept)
  gone = new Map<string, number>();
  private msgs = new Map<string, GroupMsg[]>();
  // Deletion tags by group, by message id
  private dead = new Map<string, Map<string, Dead>>();
  // Pictures by group and hash: in memory, and on disk (a folder for each group) while the history is kept
  private imgs = new Map<string, Map<string, Uint8Array>>();
  private dir?: string;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private writing: Promise<void> = Promise.resolve();
  constructor(dir?: string) { this.dir = dir; stores.add(this); }

  // The setting changed: cut what is held to the limit and write it, or (history off) remove the files
  applyHistory(): void {
    const cap = capOf();
    for (const [id, list] of this.msgs) {
      if (list.length > cap) this.msgs.set(id, list.slice(-cap));
      if (groupHistory.keep) this.saveMsgs(id);
      else if (this.dir) { clearTimeout(this.timers.get(id)); this.timers.delete(id); try { rmSync(path.join(this.dir, `${id}.json`), { force: true }); rmSync(path.join(this.dir, `${id}.dead.json`), { force: true }); rmSync(path.join(this.dir, `${id}.img`), { recursive: true, force: true }); } catch { /* none */ } }
    }
    if (groupHistory.keep) for (const id of this.dead.keys()) this.saveDead(id);
    if (groupHistory.keep) for (const [id, held] of this.imgs) for (const [h, b] of held) this.writeImg(id, h, b);
  }

  async load(): Promise<void> {
    if (!this.dir) return;
    try {
      const list = JSON.parse(await fs.readFile(path.join(this.dir, 'groups.json'), 'utf8')) as unknown;
      for (const v of Array.isArray(list) ? list : []) { const g = cleanGroupRecord(v); if (g) this.groups.set(g.id, g); }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[groups] could not read groups.json:', (e as Error).message); }
    try {
      const list = JSON.parse(await fs.readFile(path.join(this.dir, 'groups-gone.json'), 'utf8')) as unknown;
      for (const e of Array.isArray(list) ? list : []) {
        const id = cleanGroupId((e as { id?: unknown })?.id), at = Number((e as { at?: unknown })?.at);
        if (id && at > 0 && !this.groups.has(id)) this.gone.set(id, Math.floor(at));
      }
    } catch { /* none yet */ }
    for (const id of this.groups.keys()) {
      try {
        const list = JSON.parse(await fs.readFile(path.join(this.dir, `${id}.json`), 'utf8')) as unknown[];
        this.msgs.set(id, (Array.isArray(list) ? list : []).map(m => parseGroupMsg(m as Record<string, unknown>)).filter((m): m is GroupMsg => !!m).sort(byTime));
      } catch { /* none yet */ }
      try {
        const list = JSON.parse(await fs.readFile(path.join(this.dir, `${id}.dead.json`), 'utf8')) as unknown[];
        const tags = new Map<string, Dead>();
        // [id, { at, author, sig }]; an older file has [id, at] (no author, no signature: held here only)
        for (const e of Array.isArray(list) ? list : []) {
          const [k, v] = Array.isArray(e) ? e as [unknown, unknown] : [];
          const mid = cleanMsgId(k);
          if (!mid) continue;
          const o = v && typeof v === 'object' ? v as Record<string, unknown> : null;
          const at = Number(o ? o.at : v);
          tags.set(mid, { at: at > 0 ? at : 0, author: o ? cleanCallKey(o.author) : '', sig: o && typeof o.sig === 'string' && /^[0-9a-f]{128}$/.test(o.sig) ? o.sig : '' });
        }
        if (tags.size) this.dead.set(id, tags);
      } catch { /* none yet */ }
      try {
        const held = new Map<string, Uint8Array>();
        for (const f of readdirSync(path.join(this.dir, `${id}.img`))) { const h = cleanImgHash(f); if (h) held.set(h, new Uint8Array(readFileSync(path.join(this.dir, `${id}.img`, f)))); }
        if (held.size) this.imgs.set(id, held);
      } catch { /* none yet */ }
    }
  }

  // Written at once, in one step (a file that is half written is never seen), so a group is on disk the moment it is made and a quit or
  // a crash right after loses nothing. A failure is said, not swallowed.
  private write(file: string, json: string): Promise<void> {
    if (!this.dir) return Promise.resolve();
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = path.join(this.dir, `${file}.tmp`);
      writeFileSync(tmp, json, { mode: 0o600 });
      renameSync(tmp, path.join(this.dir, file));
    } catch (e) { console.error(`[groups] could not save ${file}:`, (e as Error).message); }
    return Promise.resolve();
  }

  // Messages waiting for their delayed write go to disk now (the app is closing)
  flushSync(): void {
    for (const [id, t] of this.timers) { clearTimeout(t); this.timers.delete(id); if (groupHistory.keep) void this.write(`${id}.json`, JSON.stringify(this.msgs.get(id) ?? [])); }
  }

  save(): Promise<void> { return this.write('groups.json', JSON.stringify([...this.groups.values()])); }

  // Messages are written a moment after the last one came in, not one write for each
  private saveMsgs(id: string): void {
    if (!this.dir || !groupHistory.keep || this.timers.has(id)) return;
    const t = setTimeout(() => { this.timers.delete(id); void this.write(`${id}.json`, JSON.stringify(this.msgs.get(id) ?? [])); }, 400);
    t.unref?.();
    this.timers.set(id, t);
  }

  messages(id: string): GroupMsg[] { return this.msgs.get(id) ?? []; }
  has(id: string, msgId: string): boolean { return this.messages(id).some(m => m.id === msgId); }
  get(id: string, msgId: string): GroupMsg | undefined { return this.messages(id).find(m => m.id === msgId); }
  // Deleted: what others send of it is not taken. A tag made by somebody else than the author of a message does not cover it.
  isDead(id: string, msgId: string, author?: string): boolean {
    const d = this.dead.get(id)?.get(msgId);
    return !!d && (!d.author || !author || d.author === author);
  }
  // The deletions held that carry the author's signature, to hand on, newest first
  deletions(id: string): GroupDel[] {
    const out: GroupDel[] = [];
    for (const [mid, d] of this.dead.get(id) ?? []) if (d.sig && d.author) out.push({ id: mid, author: d.author, at: d.at, sig: d.sig });
    return out.sort((a, b) => b.at - a.at);
  }

  // False when it is held already, or was deleted here
  add(id: string, m: GroupMsg): boolean {
    const list = this.msgs.get(id) ?? [];
    if (list.some(x => x.id === m.id) || this.isDead(id, m.id, m.author)) return false;
    list.push(m);
    list.sort(byTime);
    const kept = list.slice(-capOf());
    this.msgs.set(id, kept);
    // A message older than all that are kept is not kept (it would be cut at once): say so
    if (!kept.includes(m)) return false;
    this.pruneImgs(id);
    this.pruneFiles(id);
    this.saveMsgs(id);
    return true;
  }

  // A newer version of a message that is held takes its place: the same message (id, author, time sent, picture), edited later than the held copy is.
  // False when there is nothing to change: not held, deleted here, not newer (an older copy that comes back from someone's history changes nothing).
  edit(id: string, m: GroupMsg): boolean {
    const list = this.msgs.get(id);
    const i = list ? list.findIndex(x => x.id === m.id) : -1;
    if (!list || i < 0 || this.isDead(id, m.id, m.author)) return false;
    const held = list[i];
    if (!m.edited || m.edited <= (held.edited ?? 0) || held.author !== m.author || held.at !== m.at || held.img?.h !== m.img?.h || held.file?.h !== m.file?.h || held.re !== m.re || held.ch !== m.ch || JSON.stringify(held.poll) !== JSON.stringify(m.poll) || !held.vote !== !m.vote) return false;
    list[i] = m;
    this.saveMsgs(id);
    return true;
  }

  // Deletes a message of mine: its text and picture are gone and a deletion tag stays in its place. sig: my signature of the deletion, when it is
  // made (so the tag can be handed on). False when the message is not held.
  discard(id: string, msgId: string, at = Date.now(), sig = ''): boolean {
    const held = this.get(id, msgId);
    return !!held && this.bury(id, { id: msgId, author: held.author, at, sig });
  }

  // Clears a group's chat on this device: every message held goes (the others' too), with its pictures, and a tag without a signature stays for each so
  // that nothing of it comes back when history is shared. Nothing is sent to the others. Answers how many messages were removed.
  discardAll(id: string, at = Date.now()): number {
    const list = this.msgs.get(id) ?? [];
    if (!list.length) return 0;
    const tags = this.dead.get(id) ?? new Map<string, Dead>();
    for (const m of list) { tags.delete(m.id); tags.set(m.id, { at, author: m.author, sig: '' }); }
    for (const k of tags.keys()) { if (tags.size <= MAX_DEAD) break; tags.delete(k); }
    this.dead.set(id, tags);
    const n = list.length;
    this.msgs.set(id, []);
    this.pruneImgs(id);
    this.pruneFiles(id);
    this.saveMsgs(id);
    this.saveDead(id);
    return n;
  }

  // Takes a deletion by the author of a message: the message goes if it is held (it must be the author's), and the tag stays in its place, held or
  // not (a message that was deleted before it reached this device does not get in later). False when there is nothing to change.
  bury(id: string, d: GroupDel): boolean {
    const held = this.get(id, d.id);
    if (held && held.author !== d.author) return false;
    const have = this.dead.get(id)?.get(d.id);
    // Already tagged: only a signed tag in place of one without a signature is news
    if (!held && have && (have.sig || !d.sig)) return false;
    const list = this.msgs.get(id);
    if (held && list) list.splice(list.indexOf(held), 1);
    const tags = this.dead.get(id) ?? new Map<string, Dead>();
    tags.delete(d.id);
    tags.set(d.id, { at: d.at, author: d.author, sig: d.sig });
    // Over the limit of tags: the oldest are let go (a map keeps the order they were added in)
    for (const k of tags.keys()) { if (tags.size <= MAX_DEAD) break; tags.delete(k); }
    this.dead.set(id, tags);
    if (held) { this.pruneImgs(id); this.pruneFiles(id); this.saveMsgs(id); }
    this.saveDead(id);
    return true;
  }
  private saveDead(id: string): void {
    if (!this.dir || !groupHistory.keep) return;
    void this.write(`${id}.dead.json`, JSON.stringify([...(this.dead.get(id) ?? [])]));
  }

  // ─── Pictures ───────────────────────────────────────────────────────────────
  hasImg(id: string, h: string): boolean { return !!this.imgs.get(id)?.has(h); }
  img(id: string, h: string): Uint8Array | null { return this.imgs.get(id)?.get(h) ?? null; }
  // The message that carries this picture, if one is held
  imgOwner(id: string, h: string): GroupMsg | undefined { return this.messages(id).find(m => m.img?.h === h); }
  putImg(id: string, h: string, bytes: Uint8Array): void {
    const held = this.imgs.get(id) ?? new Map<string, Uint8Array>();
    held.set(h, bytes);
    this.imgs.set(id, held);
    if (groupHistory.keep) this.writeImg(id, h, bytes);
  }
  private writeImg(id: string, h: string, bytes: Uint8Array): void {
    if (!this.dir) return;
    try {
      const dir = path.join(this.dir, `${id}.img`);
      if (existsSync(path.join(dir, h))) return;
      mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, `${h}.tmp`);
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, path.join(dir, h));
    } catch (e) { console.error('[groups] could not save a picture:', (e as Error).message); }
  }
  // ─── Files of any kind ──────────────────────────────────────────────────────
  // They stay on disk, one file per hash in <group>.files (not in memory: they can be big), and only while the group has a folder to keep them in.
  // A file that is coming is <hash>.part until it is whole and checked. One being handed over by the page is up-<id>.tmp until it is complete.
  private filesDir(id: string): string | null { return this.dir ? path.join(this.dir, `${id}.files`) : null; }
  filePath(id: string, h: string): string | null { const d = this.filesDir(id); return d && cleanImgHash(h) ? path.join(d, h) : null; }
  hasFile(id: string, h: string): boolean { const p = this.filePath(id, h); return !!p && existsSync(p); }
  partPath(id: string, h: string): string | null { const p = this.filePath(id, h); return p ? `${p}.part` : null; }
  partSize(id: string, h: string): number { const p = this.partPath(id, h); try { return p ? statSync(p).size : 0; } catch { return 0; } }
  uploadPath(id: string, up: string): string | null { const d = this.filesDir(id); return d && /^[0-9a-f]{16}$/.test(up) ? path.join(d, `up-${up}.tmp`) : null; }
  ensureFilesDir(id: string): string | null {
    const d = this.filesDir(id);
    if (!d) return null;
    try { mkdirSync(d, { recursive: true, mode: 0o700 }); return d; } catch { return null; }
  }
  // The message that carries this file, if one is held
  fileOwner(id: string, h: string): GroupMsg | undefined { return this.messages(id).find(m => m.file?.h === h); }
  // A file that is whole and checked takes its place (the hash is its name)
  finishFile(id: string, from: string, h: string): boolean {
    const to = this.filePath(id, h);
    if (!to) return false;
    try { renameSync(from, to); return true; } catch { return false; }
  }
  // Files of messages that are no longer kept go with them (and parts and unfinished uploads of what is not wanted any more)
  private pruneFiles(id: string): void {
    const d = this.filesDir(id);
    if (!d) return;
    const used = new Set(this.messages(id).flatMap(m => (m.file ? [m.file.h] : [])));
    try {
      for (const f of readdirSync(d)) {
        const h = cleanImgHash(f.replace(/\.part$/, ''));
        if (h && !used.has(h)) rmSync(path.join(d, f), { force: true });
      }
    } catch { /* none */ }
  }

  // Pictures of messages that are no longer kept go with them
  private pruneImgs(id: string): void {
    const held = this.imgs.get(id);
    if (!held) return;
    const used = new Set(this.messages(id).flatMap(m => (m.img ? [m.img.h] : [])));
    for (const h of [...held.keys()]) if (!used.has(h)) {
      held.delete(h);
      if (this.dir) try { rmSync(path.join(this.dir, `${id}.img`, h), { force: true }); } catch { /* none */ }
    }
  }

  // A group that is put (made, joined, or brought by a sync) is no longer a removed one
  put(g: GroupRecord): void {
    this.groups.set(g.id, g);
    if (this.gone.delete(g.id)) void this.saveGone();
    void this.save();
  }
  private saveGone(): Promise<void> {
    const newest = [...this.gone.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_GONE);
    this.gone = new Map(newest);
    return this.write('groups-gone.json', JSON.stringify(newest.map(([id, at]) => ({ id, at }))));
  }
  // Remembers that the group was removed at that time (a removal that came from another device keeps the time it was made there)
  // exact: the time replaces the one kept (a removal that was just made here is given the time it was made there); otherwise the later one stays
  markGone(id: string, at = Date.now(), exact = false): Promise<void> {
    if (this.groups.has(id) || !(at > 0)) return Promise.resolve();
    this.gone.set(id, exact ? Math.floor(at) : Math.max(this.gone.get(id) ?? 0, Math.floor(at)));
    return this.saveGone();
  }
  mergePeople(g: GroupRecord, other: GroupPeople): boolean {
    const merged = mergePeople(g.people, other);
    if (JSON.stringify(merged) === JSON.stringify(g.people)) return false;
    g.people = merged;
    void this.save();
    return true;
  }

  async remove(id: string, at = Date.now()): Promise<void> {
    const had = this.groups.delete(id);
    this.msgs.delete(id);
    this.dead.delete(id);
    this.imgs.delete(id);
    clearTimeout(this.timers.get(id)); this.timers.delete(id);
    if (had) { this.gone.set(id, Math.floor(at)); await this.saveGone(); }
    await this.save();
    if (this.dir) {
      await fs.rm(path.join(this.dir, `${id}.json`), { force: true }).catch(() => {});
      await fs.rm(path.join(this.dir, `${id}.dead.json`), { force: true }).catch(() => {});
      await fs.rm(path.join(this.dir, `${id}.img`), { recursive: true, force: true }).catch(() => {});
      await fs.rm(path.join(this.dir, `${id}.files`), { recursive: true, force: true }).catch(() => {});
    }
  }
}
