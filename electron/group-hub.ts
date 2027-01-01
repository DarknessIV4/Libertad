// Saved groups on the network: a "door" for each group (a HyperDHT server on a key pair every holder of the group's secret can work out for me),
// links to the doors of the other members, and on those links: who is online, the list of people, rings into a call, the news that a call is on,
// and the group's messages. Calls themselves are made by group-core.ts; this decides who is rung and who is told. No server: only the members'
// own computers (see the serverless guarantee, test/group.test.ts). Takes the DHT as a parameter, so it is tested on a local test network.
import { createHash, createHmac, randomBytes, type Hash } from 'node:crypto';
import { regularFileSize, readBlocksAhead, Slab, openForPlaced, cutTo, openForWrite, closeFd, removeFile, fileSizeAsync, openForRead, PlacedWriter, PrefixHasher, fileDataFrame, waitForRoom, SEND_HIGH, type FileHandle } from './group-file-io.ts';
import type { Dht, DhtServer, DhtSocket } from './p2p-core.ts';
import { probeLink } from '../src/core/dht-net.ts';
import { RangePlan, type Seg } from '../src/core/range-plan.ts';
import { GroupCalls, signBytes, verifyBytes, groupCallSecret } from './group-core.ts';
import { GroupStore, groupHistory, groupShare, sharesMsg, doorKeyPair, doorProof, groupIdOf, newGroupSecret, type GroupRecord } from './group-store.ts';
import { FrameReader } from '../src/core/p2p-wire.ts';
import { TypingTracker } from '../src/core/typing.ts';
import {
  foldRoles, signEntry, verifyEntry, parseEntry, addEntries, wouldCount, lateOk, pickOwner, rolesView, nextPos, modAllowed, modBytes, parseMod, can, entryId, cleanRoleId, cleanRoleName, cleanPerms, cleanChannelName, cleanChannelId,
  mayEnterChannel, messageRefusal, rulesOf, rulesKey, parentOf,
  EVERYONE, MOD_WINDOW_MS, MAX_ROLE_ENTRIES, MAX_CHANNELS, HOME_VOICE, HOME_TEXT, isHome, kindOf, standing, viewFallback, type RolesState, type RoleEntry, type RoleBody, type ModOp, type GroupPerm
} from '../src/core/group-roles.ts';
import { cleanDeny, cleanSlow } from '../src/core/channel-rules.ts';
import type { P2pSavedGroup, P2pGroupMessage, P2pGroupFileEvent } from '../src/core/p2p-wire.ts';
import {
  DOOR, TYPING_REFRESH_MS, parseTyping, HAVE_IDS, SYNC_MAX, MAX_GROUP_PEOPLE, MAX_GROUP, MAX_GROUP_IMG, IMG_CHUNK, MAX_GROUP_FILE, FILE_CHUNK, cleanFileName, MAX_FILE_MIME, cleanImgHash, cleanMsgId, delBytes, editsOf, haveSum, sameSum, parseHaveMsg, sniffImage, cleanGroupName, cleanGroupText, cleanMemberName, decodeJson, mergePeople, msgBytes, parseCallState, parseDoorHello, parseDoorRing,
  parseGroupMsg, parseGroupDel, parseFriendReq, parsePeople, toHex, unhex, cleanPollOpt, MIN_POLL_OPTS, MAX_POLL_OPTS, MAX_POLL_SPAN, type GroupPoll, type DoorCallState, type GroupGrant, type GroupMsg, type GroupFile, type GroupPeople
} from '../src/core/group-wire.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unref = (t: ReturnType<typeof setTimeout>) => { t.unref?.(); return t; };
const HELLO_MS = 5000;
// How long start() waits for the doors to be announced on the network; a slow network does not hold the rest back (the announcement goes on)
const DOOR_WAIT_MS = 1500;
const DOOR_RETRY = [5000, 15000, 45000, 120000];
const DOOR_STUCK_MS = 60_000;
const MAX_DIALS = 6;
const HANDOVER_MS = 5000;
// How long the host of a call that lost to another one waits for its people to move before it ends it
const MERGE_WAIT_MS = 6000;
const BACKOFF = [5000, 15000, 45000, 120000, 300000];
// A message this young that arrives as chat is live; an older one is history, and is taken only while Share history is on for its kind
const LIVE_MS = 120000;
// A picture is handed to whoever asks for it this long after it was sent, whatever the sharing setting says (it belongs to a live message)
const LIVE_IMG_MS = 600000;

const ENC = new TextEncoder();
function frame(type: number, value: unknown): Uint8Array {
  const body = ENC.encode(JSON.stringify(value));
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, 1 + body.length);
  out[4] = type;
  out.set(body, 5);
  return out;
}

const rawFrame = (type: number, body: Uint8Array): Uint8Array => {
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, 1 + body.length);
  out[4] = type;
  out.set(body, 5);
  return out;
};

export interface GroupLinkStat { group: string; name: string; host: string; port: number; mtu: number; rtt: number; cwnd: number; inflight: number; retransmits: number; timeouts: number; recoveries: number; rx: number; tx: number; queued: number; sending: number }

interface Link {
  // Pieces of pictures on their way in, by hash
  imgIn?: Map<string, { buf: Uint8Array; got: number }>;
  socket: DhtSocket;
  key: string;
  out: boolean;
  reader: FrameReader;
  ready: boolean;
  // What this person says about the call of the group they are in
  call?: DoorCallState;
  waiting: (() => void)[];
  // Files being sent to this person, by hash (stop: they said to stop, or it is over)
  sending?: Map<string, { stop: boolean }>;
}

// A file of a group on its way in: from one link at a time, written to <hash>.part as it comes (src/core/group-wire.ts, DOOR.fileWant)
// Several people may send different stretches of it at once (src/core/range-plan.ts): `srcs` is who sends which, `tried` who has said no or failed
interface Download { id: string; h: string; total: number; got: number; fd: number; writer: PlacedWriter; hasher: PrefixHasher; paused: Set<Link>; plan: RangePlan; srcs: Map<Link, Seg>; probing: Link | null; tried: Set<string>; last: number; checking: boolean; retries: number; wait?: ReturnType<typeof setTimeout> }
// A link that drops is dialed again at once; its member stays shown as online this long, so a short break makes no flicker and no sounds
const AWAY_GRACE_MS = 10_000;
// A download whose sender was linked this recently waits for the link to come back before it gives up
const RELINK_WAIT_MS = 45_000;
interface Upload { id: string; path: string; fd: number; writer: PlacedWriter; hash: Hash; size: number; got: number; name: string; mime: string; at: number; loading?: boolean }
// Bytes of an upload waiting for the disk before the page is made to wait too
const UPLOAD_QUEUE = 8 * 1024 * 1024;
const MAX_UPLOADS = 4;
// How much of a file the main process reads at once when it loads it itself
const LOAD_BLOCK = 4 * 1024 * 1024;
const MAX_SENDS = 4;
const UPLOAD_IDLE_MS = 10 * 60 * 1000;

interface Live { typers: TypingTracker; typeTimer?: ReturnType<typeof setTimeout>; mine: { on: boolean; at: number }; expect?: { old: string; until: number }; merging?: { callId: string; since: number }; mergeTimer?: ReturnType<typeof setTimeout>; rec: GroupRecord; st: RolesState; pending: RoleEntry[]; secret: Uint8Array; door?: DhtServer; doorUp?: boolean; doorBusy?: boolean; doorSince?: number; doorStep?: number; doorNext?: number; away: Map<string, ReturnType<typeof setTimeout>>; lost: Map<string, number>; links: Map<string, Link>; dialing: Map<string, { step: number; next: number; busy: boolean }>; sentCall: string;
  // The channels the page is in: where my next message goes (a chat channel; '' is the group's own Chat) and where the next call I start or join is (a voice channel; '' is the group's own Call). Set by the page (use), not kept.
  // The group's own Call or Chat may have been removed: then '' stands for the first channel of its kind that is left (see chOf).
  sendCh: string; callCh: string }

export interface HubOptions {
  dht: Dht;
  keyPair: { publicKey: Uint8Array; secretKey: Uint8Array };
  store: GroupStore;
  calls: GroupCalls;
  name(): string;
  friendOfCallKey(callKey: string): string | undefined;
  // My saved friends, for members whose call key has not been learned yet (see guessFriends)
  friends?(): FriendLine[];
  friendName(friend: string): string;
  // Something changed that the page shows
  changed(): void;
  // A message arrived (or was sent by me: mine)
  onChat(id: string, m: P2pGroupMessage): void;
  // Who is writing in a group changed: their call keys, in the order they started. The page names them.
  onTyping?(id: string, keys: string[]): void;
  // A file of a group is coming, is here, or could not be had
  onFile?(e: P2pGroupFileEvent): void;
  // I was removed from a group (kicked or banned): its record is gone from here, and a call of it that I was in has to be left
  onRemoved?(id: string): void;
  // A member sent me a friend request over our link (callKey: theirs, proven by the link itself)
  onFriendRequest?(callKey: string, code: string, name: string, nonce: string): void;
  now?: () => number;
  // How often the missing doors are tried (15 s)
  tickMs?: number;
}

export class GroupHub {
  private o: HubOptions;
  private live = new Map<string, Live>();
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  // Calls I moved into or passed on from: never moved into a second time, so a call that cannot be reached is not tried over and over
  private left = new Set<string>();
  readonly selfKey: string;

  private since = Date.now();
  constructor(o: HubOptions) { this.o = o; this.selfKey = hex(o.keyPair.publicKey); }

  private now() { return this.o.now ? this.o.now() : Date.now(); }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    // All doors at once, and not for longer than DOOR_WAIT_MS: announcing a door answers only when the network has answered, which on
    // a slow or blocked network takes very long or never. Going online used to wait for each door in turn, so with a few saved groups
    // it hung, the timer below never started and no member was ever dialed.
    await Promise.all([...this.o.store.groups.values()].map(rec => this.open(rec)));
    if (!this.running) return;
    this.timer = unref(setInterval(() => this.tick(), this.o.tickMs ?? 15000));
    this.tick();
  }

  // Groups that were put in the store from outside (a sync with another of the person's devices) start working like the others
  async adopt(): Promise<void> {
    if (!this.running) return;
    await Promise.all([...this.o.store.groups.values()].map(rec => this.open(rec)));
    this.tick();
    this.o.changed();
  }

  async stop(): Promise<void> {
    this.running = false;
    clearInterval(this.timer);
    for (const a of [...this.asking.values()]) a.done(false);
    for (const u of [...this.uploads.keys()]) this.abortUpload(u);
    for (const d of [...this.dls.values()]) this.endDownload(d, 'failed', 'Stopped.');
    const closing: Promise<void>[] = [];
    for (const g of this.live.values()) closing.push(this.shut(g));
    this.live.clear();
    await Promise.all(closing);
  }

  private async shut(g: Live): Promise<void> {
    for (const l of g.links.values()) { l.socket.destroy(); }
    g.links.clear();
    for (const t of g.away.values()) clearTimeout(t);
    g.away.clear();
    clearTimeout(g.typeTimer);
    clearTimeout(g.mergeTimer);
    await g.door?.close().catch(() => {});
  }

  private async open(rec: GroupRecord): Promise<void> {
    if (this.live.has(rec.id)) return;
    const secret = unhex(rec.secret);
    const g: Live = { typers: new TypingTracker(), mine: { on: false, at: 0 }, rec, st: foldCached(rec.roles ?? [], rec.owner ?? ''), pending: [], secret, away: new Map(), lost: new Map(), links: new Map(), dialing: new Map(), sentCall: '', sendCh: '', callCh: '' };
    this.live.set(rec.id, g);
    // I am one of my group's people, seen now
    this.mergeIn(g, { members: [{ key: this.selfKey, name: this.o.name(), at: this.now() }], gone: [] });
    await this.listenDoor(g, DOOR_WAIT_MS);
  }

  // Announces the door of a group. Waits at most `waitMs` for the answer; the announcement goes on after that, and a door that failed is
  // tried again by tick() with a growing wait (before, a failed door stayed dead until the app was restarted).
  private async listenDoor(g: Live, waitMs: number): Promise<void> {
    if (g.doorUp || g.doorBusy || this.live.get(g.rec.id) !== g) return;
    g.doorBusy = true;
    g.doorSince = this.now();
    let server: DhtServer | undefined;
    try {
      server = this.o.dht.createServer({ firewall: pk => hex(pk) === this.selfKey }, socket => this.onDoor(g, socket));
      g.door = server;
      const mine = server;
      const listening = mine.listen(doorKeyPair(g.secret, this.selfKey)).then(() => {
        if (g.door === mine) { g.doorUp = true; g.doorStep = 0; }
      }, () => {
        // Failed: the door is closed and tried again later
        if (g.door === mine) g.door = undefined;
        g.doorStep = Math.min((g.doorStep ?? 0) + 1, DOOR_RETRY.length);
        g.doorNext = this.now() + DOOR_RETRY[g.doorStep - 1];
        void mine.close().catch(() => {});
      }).finally(() => { if (g.door === mine || !g.door) g.doorBusy = false; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([listening, new Promise<void>(r => { timer = unref(setTimeout(r, waitMs)); })]); } finally { clearTimeout(timer); }
    } catch {
      g.door = undefined; g.doorBusy = false;
      g.doorStep = Math.min((g.doorStep ?? 0) + 1, DOOR_RETRY.length);
      g.doorNext = this.now() + DOOR_RETRY[g.doorStep - 1];
      void server?.close().catch(() => {});
    }
  }

  // ─── Making, joining and leaving groups ─────────────────────────────────────

  // A new group with me in it; its id
  async create(name: string): Promise<string | null> {
    const n = cleanGroupName(name);
    if (!n || !this.running) return null;
    const secret = newGroupSecret();
    const rec: GroupRecord = { id: groupIdOf(secret), name: n, secret: hex(secret), createdAt: this.now(), people: { members: [], gone: [] }, readAt: this.now() };
    // Whoever makes the group is its owner: the claim is dated with the group, so it is the earliest there can be
    rec.owner = this.selfKey;
    rec.roles = [signEntry(rec.id, { k: 'owner' }, this.selfKey, rec.createdAt, b => signBytes(this.o.keyPair.secretKey, b))];
    this.o.store.put(rec);
    await this.open(rec);
    this.o.changed();
    return rec.id;
  }

  secretOf(id: string): Uint8Array | undefined { const g = this.live.get(id); return g?.secret; }
  nameOf(id: string): string | undefined { return this.live.get(id)?.rec.name; }
  has(id: string): boolean { return this.live.has(id); }

  rename(id: string, name: string): boolean {
    const g = this.live.get(id), n = cleanGroupName(name);
    if (!g || !n) return false;
    g.rec.name = n;
    void this.o.store.save();
    this.o.changed();
    return true;
  }

  // Leaves: the others are told, and the group, its secret and its messages are gone from here
  async forget(id: string): Promise<boolean> {
    const g = this.live.get(id);
    if (!g) return false;
    const gone = frame(DOOR.bye, { at: this.now() });
    for (const l of g.links.values()) if (l.ready && !l.socket.destroyed) l.socket.write(gone);
    this.live.delete(id);
    // The goodbye is on its way before the links are cut
    unref(setTimeout(() => { void this.shut(g); }, 500));
    await this.o.store.remove(id);
    this.o.changed();
    return true;
  }

  // The admin of a call that I accepted gives me its group: from now on it is mine like a server
  async granted(grant: GroupGrant): Promise<void> {
    if (groupIdOf(unhex(grant.secret)) !== grant.groupId || !this.running) return;
    const have = this.live.get(grant.groupId);
    const people: GroupPeople = { members: grant.members.map(m => ({ key: m.key, name: m.name, at: this.now() })), gone: [] };
    if (have) { this.mergeIn(have, people); if (grant.owner && !have.rec.owner) this.pinOwner(have, grant.owner); this.o.changed(); return; }
    const rec: GroupRecord = { id: grant.groupId, name: cleanGroupName(grant.name) || 'Group', secret: grant.secret, createdAt: this.now(), people: { members: [], gone: [] }, readAt: this.now() };
    // The member who let me in says who the owner is
    if (grant.owner) rec.owner = grant.owner;
    this.o.store.put(rec);
    await this.open(rec);
    this.mergeIn(this.live.get(rec.id)!, people);
    this.tick();
    this.o.changed();
  }

  // A person came into a call of the group (the admin tells me): they are a member of the group
  joined(id: string, key: string, name: string): void {
    const g = this.live.get(id);
    if (!g || key === this.selfKey || g.st.banned.has(key)) return;
    this.mergeIn(g, { members: [{ key, name, at: this.now() }], gone: [] });
  }

  info(id: string): { name: string; secret: Uint8Array; members: { key: string; name: string }[]; owner?: string } | undefined {
    const g = this.live.get(id);
    return g && { name: g.rec.name, secret: g.secret, members: g.rec.people.members.map(m => ({ key: m.key, name: m.name })), ...(g.rec.owner && { owner: g.rec.owner }) };
  }

  // ─── The people ─────────────────────────────────────────────────────────────

  // Takes what another list says into mine; passes it on when it changed anything
  private mergeIn(g: Live, p: GroupPeople, from?: Link): void {
    if (!this.o.store.mergePeople(g.rec, p)) return;
    const msg = frame(DOOR.members, { members: g.rec.people.members, gone: g.rec.people.gone });
    for (const l of g.links.values()) if (l.ready && l !== from && !l.socket.destroyed) l.socket.write(msg);
    this.o.changed();
    this.tick();
  }

  private isMember(g: Live, key: string): boolean { return g.rec.people.members.some(m => m.key === key); }

  // ─── Links between doors ────────────────────────────────────────────────────

  private tick(): void {
    if (!this.running) return;
    let busy = 0;
    for (const g of this.live.values()) for (const d of g.dialing.values()) if (d.busy) busy++;
    const now = this.now();
    for (const g of this.live.values()) {
      this.converge(g);
      // A door that is not up (it failed, or is still being announced) is tried again, so others can reach me
      if (!g.door && !g.doorBusy && now >= (g.doorNext ?? 0)) void this.listenDoor(g, 0);
      // An announcement that has not been answered for a minute is let go and made again
      else if (g.door && !g.doorUp && g.doorBusy && now - (g.doorSince ?? now) > DOOR_STUCK_MS) {
        const stuck = g.door;
        g.door = undefined; g.doorBusy = false;
        void stuck.close().catch(() => {});
        void this.listenDoor(g, 0);
      }
      for (const m of g.rec.people.members) {
        if (m.key === this.selfKey || busy >= MAX_DIALS || g.st.banned.has(m.key)) continue;
        const l = g.links.get(m.key);
        const d = g.dialing.get(m.key);
        if ((l?.ready) || d?.busy || (d && d.next > now)) continue;
        this.dial(g, m.key);
        busy++;
      }
    }
  }

  private dial(g: Live, key: string, then?: () => void): void {
    const state = g.dialing.get(key) ?? { step: 0, next: 0, busy: false };
    state.busy = true;
    g.dialing.set(key, state);
    let socket: DhtSocket;
    try { socket = this.o.dht.connect(doorKeyPair(g.secret, key).publicKey, { keyPair: this.o.keyPair }); } catch { return void this.failed(g, key, state); }
    socket.on('error', () => {});
    const doorKey = hex(doorKeyPair(g.secret, key).publicKey);
    const link: Link = { socket, key, out: true, reader: new FrameReader({ slab: true }), ready: false, waiting: then ? [then] : [] };
    const giveUp = unref(setTimeout(() => { if (!link.ready) socket.destroy(); }, HELLO_MS * 3));
    socket.once('open', () => {
      socket.write(frame(DOOR.hello, { groupId: g.rec.id, name: this.o.name(), proof: doorProof(g.secret, g.rec.id, this.selfKey, doorKey) }));
    });
    this.wire(g, link, () => clearTimeout(giveUp));
    socket.once('close', () => { clearTimeout(giveUp); if (!link.ready) this.failed(g, key, state); });
  }

  private failed(g: Live, key: string, state: { step: number; next: number; busy: boolean }): void {
    state.busy = false;
    state.next = this.now() + BACKOFF[Math.min(state.step++, BACKOFF.length - 1)];
  }

  // A link to a door, dialed or received: one frame reader, one place where frames are handled
  private wire(g: Live, link: Link, onReady?: () => void): void {
    const socket = link.socket;
    socket.on('data', (chunk: Buffer) => {
      const frames = link.reader.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      if (!frames) return void socket.destroy();
      for (const f of frames) {
        if (socket.destroyed) return;
        this.onFrame(g, link, f.type, f.payload, onReady);
      }
    });
    socket.on('close', () => {
      if (g.links.get(link.key) === link) {
        g.links.delete(link.key);
        if (link.ready) this.linkLost(g, link.key);
        // What they said about a call goes with the link, and so does their "writing"
        if (link.call) this.o.changed();
        for (const s of link.sending?.values() ?? []) s.stop = true;
        for (const d of [...this.dls.values()]) if (d.srcs.has(link)) this.lostSource(g, d, link, 'The connection was lost.', true);
        this.typed(g, link.key, false);
        if (link.ready) this.o.changed();
      }
    });
  }

  // A working link closed by itself (not because the group was shut or the person left or was banned)
  private linkLost(g: Live, key: string): void {
    if (!this.running || this.live.get(g.rec.id) !== g || g.st.banned.has(key) || !this.isMember(g, key)) return;
    g.lost.set(key, this.now());
    clearTimeout(g.away.get(key));
    g.away.set(key, unref(setTimeout(() => { g.away.delete(key); this.o.changed(); }, AWAY_GRACE_MS)));
    // Not left to the next tick. The short wait lets a link that replaces this one arrive first
    unref(setTimeout(() => {
      if (!this.running || this.live.get(g.rec.id) !== g || g.links.has(key) || g.dialing.get(key)?.busy || !this.isMember(g, key)) return;
      this.dial(g, key);
    }, 300));
  }

  private onDoor(g: Live, socket: DhtSocket): void {
    socket.on('error', () => {});
    const key = hex(socket.remotePublicKey);
    if (!this.live.has(g.rec.id) || key === this.selfKey) return void socket.destroy();
    const link: Link = { socket, key, out: false, reader: new FrameReader({ slab: true }), ready: false, waiting: [] };
    const t = unref(setTimeout(() => { if (!link.ready) socket.destroy(); }, HELLO_MS));
    this.wire(g, link, () => clearTimeout(t));
  }

  private onFrame(g: Live, link: Link, type: number, payload: Uint8Array, onReady?: () => void): void {
    if (!link.ready) {
      if (link.out && type === DOOR.helloOk) {
        const o = decodeJson(payload);
        this.ready(g, link, cleanMemberName(o?.name));
        onReady?.();
      } else if (!link.out && type === DOOR.hello) {
        const h = parseDoorHello(payload);
        const proof = h && doorProof(g.secret, g.rec.id, link.key, hex(doorKeyPair(g.secret, this.selfKey).publicKey));
        if (!h || h.groupId !== g.rec.id || h.proof !== proof || g.st.banned.has(link.key)) return void link.socket.destroy();
        link.socket.write(frame(DOOR.helloOk, { name: this.o.name() }));
        // Whoever proved the secret is a member
        this.ready(g, link, h.name);
        onReady?.();
      } else link.socket.destroy();
      return;
    }
    switch (type) {
      case DOOR.members: {
        const p = parsePeople(decodeJson(payload));
        if (p) this.mergeIn(g, p, link);
        return;
      }
      case DOOR.callState: {
        const c = parseCallState(payload);
        if (!c) return;
        if (c.age !== undefined) {
          // The same call told again keeps the earliest start, so the counter does not jump with the delay of each message
          const had = link.call?.callId === c.callId ? link.call.since : undefined;
          c.since = Math.min(had ?? Infinity, Date.now() - c.age);
        }
        link.call = c.active ? c : undefined;
        // Its host says so itself, now: the call is there, whatever I concluded when I lost it. A device whose network dropped counts its
        // old call as dead (handover), and without this the two sides would stay in separate calls for good.
        if (c.active && link.key === c.relayKey) this.left.delete(c.callId);
        this.o.changed();
        this.mergeSoon(g);
        return;
      }
      case DOOR.ring: return this.onRing(g, link, payload);
      case DOOR.ringReply: return;
      case DOOR.ringCancel: { const o = decodeJson(payload); if (typeof o?.callId === 'string') this.o.calls.cancelRing(o.callId); return; }
      case DOOR.chat: return this.onChat(g, link, payload, false);
      case DOOR.sync: return this.onChat(g, link, payload, true);
      case DOOR.have: return this.onHave(g, link, payload);
      case DOOR.del: return this.onDel(g, link, payload);
      case DOOR.friendReq: {
        const r = parseFriendReq(payload);
        if (!r) return;
        this.o.onFriendRequest?.(link.key, r.code, r.name, r.nonce);
        // Only that it arrived: nothing says whether it was kept, so the sender learns nothing of the answer before it comes
        link.socket.write(frame(DOOR.friendAck, { nonce: r.nonce }));
        return;
      }
      case DOOR.friendAck: {
        const nonce = decodeJson(payload)?.nonce;
        const ask = typeof nonce === 'string' ? this.asking.get(nonce) : undefined;
        if (ask && ask.key === link.key) ask.done(true);
        return;
      }
      case DOOR.roles: return this.onRoles(g, link, payload);
      case DOOR.mod: return this.onMod(g, link, payload);
      case DOOR.typing: {
        // Only from a member (the link has proved the secret) who is not banned; only about themselves, since the link says who it is
        const on = parseTyping(payload);
        if (on !== null && this.isMember(g, link.key) && !g.st.banned.has(link.key)) this.typed(g, link.key, on);
        return;
      }
      case DOOR.imgWant: return this.onImgWant(g, link, payload);
      case DOOR.imgData: return this.onImgData(g, link, payload);
      case DOOR.fileWant: return void this.onFileWant(g, link, payload);
      case DOOR.fileData: return this.onFileData(g, link, payload);
      case DOOR.fileNo: return this.onFileNo(g, link, payload);
      case DOOR.bye: {
        const at = Number(decodeJson(payload)?.at);
        this.mergeIn(g, { members: [], gone: [{ key: link.key, at: Number.isFinite(at) && at > 0 ? Math.floor(at) : this.now() }] }, link);
        link.socket.destroy();
        return;
      }
    }
  }

  // A link became usable: both sides tell each other what they have
  private ready(g: Live, link: Link, name: string): void {
    if (g.st.banned.has(link.key)) return void link.socket.destroy();
    const old = g.links.get(link.key);
    if (old && old !== link && old.ready) {
      // Both sides dialed at once: the link dialed by the lower key stays, on both sides
      const lower = (l: Link) => (l.out ? this.selfKey : l.key);
      if (lower(link) > lower(old)) { link.socket.destroy(); return; }
      old.socket.destroy();
    }
    link.ready = true;
    g.links.set(link.key, link);
    g.dialing.delete(link.key);
    clearTimeout(g.away.get(link.key));
    g.away.delete(link.key);
    this.mergeIn(g, { members: [{ key: link.key, name, at: this.now() }], gone: [] }, link);
    const s = link.socket;
    s.write(frame(DOOR.members, { members: g.rec.people.members, gone: g.rec.people.gone }));
    this.sendRoles(g, link);
    const call = this.o.calls.groupCall();
    if (call?.groupId === g.rec.id && mayEnterChannel(g.st, link.key, call.ch || HOME_VOICE)) s.write(frame(DOOR.callState, { callId: call.callId, name: call.name, relayKey: call.admin, size: call.size, active: true, ...(call.ch && { ch: call.ch }), ...this.ageOf(call.since) }));
    this.sendSum(g, link);
    // I am in the middle of a message: the one who just came online hears it too
    if (g.mine.on && this.now() - g.mine.at < TYPING_REFRESH_MS * 2) s.write(frame(DOOR.typing, { on: true }));
    for (const fn of link.waiting.splice(0)) fn();
    this.o.changed();
  }

  // Runs fn once there is a working link to this member (dialing now if there is none)
  private withLink(g: Live, key: string, fn: (l: Link) => void): void {
    const l = g.links.get(key);
    if (l?.ready && !l.socket.destroyed) return fn(l);
    this.dial(g, key, () => { const k = g.links.get(key); if (k?.ready) fn(k); });
  }

  // A friend request to a member, over our link (dialed if there is none): true once they said it arrived, false when they could not be reached
  // within a few seconds (they are offline). The member is told my friend code and nothing else; I learn theirs only when they accept.
  private asking = new Map<string, { key: string; done: (ok: boolean) => void }>();
  friendRequest(id: string, key: string, body: { code: string; name: string; nonce: string }): Promise<boolean> {
    const g = this.live.get(id);
    if (!g || !this.running || key === this.selfKey || !this.isMember(g, key)) return Promise.resolve(false);
    return new Promise(resolve => {
      let over = false;
      const done = (ok: boolean) => { if (over) return; over = true; clearTimeout(t); this.asking.delete(body.nonce); resolve(ok); };
      const t = unref(setTimeout(() => done(false), 8000));
      this.asking.set(body.nonce, { key, done });
      this.withLink(g, key, l => {
        if (over) return;
        if (l.socket.destroyed) return done(false);
        l.socket.write(frame(DOOR.friendReq, body));
      });
    });
  }

  // ─── Roles ──────────────────────────────────────────────────────────────────
  // The rules are a log of signed entries (src/core/group-roles.ts) that every member holds. Entries are taken from whoever sends them when their
  // signature is good; whether one counts is decided by the log itself. What is kept of each author is limited, so one member can not fill the log.

  private static readonly PER_AUTHOR = 200;

  // Is this person allowed to do this in the group, by the rules I hold
  allowed(id: string, perm: GroupPerm, key = this.selfKey): boolean {
    const g = this.live.get(id);
    return !!g && can(g.st, key, perm);
  }

  private sendRoles(g: Live, link: Link): void {
    const all = [...(g.rec.roles ?? [])].sort((a, b) => a.at - b.at);
    for (let i = 0; i < all.length && !link.socket.destroyed; i += 60) link.socket.write(frame(DOOR.roles, { entries: all.slice(i, i + 60) }));
  }

  // Keeps entries that are new (checked already), works the rules out again, passes the new ones on, and does what they ask
  private commitRoles(g: Live, incoming: RoleEntry[], from?: Link): RoleEntry[] {
    const { list, fresh } = addEntries(g.rec.roles ?? [], incoming);
    if (!fresh.length) return [];
    g.rec.roles = list;
    g.st = foldCached(list, g.rec.owner ?? '');
    void this.o.store.save();
    const msg = frame(DOOR.roles, { entries: fresh });
    for (const l of g.links.values()) if (l.ready && l !== from && !l.socket.destroyed) l.socket.write(msg);
    this.afterRoles(g, fresh);
    this.o.changed();
    this.retryPending(g);
    return fresh;
  }

  // Does this entry count here: by the rules of its time (the log), and, when it is old news, by the rules of now (see lateOk)
  private counts(g: Live, held: readonly RoleEntry[], e: RoleEntry): boolean {
    const owner = g.rec.owner ?? '';
    return !!owner && wouldCount(held, e, owner) && lateOk(held, e, owner);
  }

  // Entries that did not count when they came (their author's power may be granted by an entry that is still on its way) wait a while in memory
  // (not kept, not passed on); they are tried again whenever something is added. This also keeps entries of nobody in particular out of the log.
  private retryPending(g: Live): void {
    if (!g.pending.length) return;
    const held = g.rec.roles ?? [];
    const have = new Set(held.map(entryId));
    g.pending = g.pending.filter(p => !have.has(entryId(p)));
    const now = g.pending.filter(p => this.counts(g, held, p));
    if (!now.length) return;
    g.pending = g.pending.filter(p => !now.includes(p));
    this.commitRoles(g, now);
  }

  // The owner is learned (see pickOwner): the rules are worked out again with them, and what was waiting is tried again
  private pinOwner(g: Live, key: string): void {
    if (g.rec.owner || !/^[0-9a-f]{64}$/.test(key)) return;
    g.rec.owner = key;
    g.st = foldCached(g.rec.roles ?? [], key);
    void this.o.store.save();
    this.o.changed();
    this.retryPending(g);
  }

  private afterRoles(g: Live, fresh: RoleEntry[]): void {
    const st = g.st;
    // Me: removed from the group (kicked after I came in, or banned)
    if (this.selfKey !== st.owner && (st.banned.has(this.selfKey) || (st.kicked.get(this.selfKey) ?? 0) > g.rec.createdAt)) {
      const id = g.rec.id;
      void this.forget(id).then(() => this.o.onRemoved?.(id));
      return;
    }
    // Others who were just kicked or banned are no longer people of the group here; their links are cut once the news is on its way
    const now = this.now();
    for (const e of fresh) {
      if ((e.k !== 'kick' && e.k !== 'ban') || !st.ok.has(entryId(e)) || e.who === this.selfKey || now - e.at > 86400000) continue;
      this.mergeIn(g, { members: [], gone: [{ key: e.who, at: Math.max(now, e.at) }] });
      this.cut(g, e.who);
    }
    for (const key of st.banned.keys()) this.cut(g, key);
    // Channels that were removed: what was written in them goes from this computer (the same on every computer once it has the news)
    if (st.goneChannels.size) {
      const id = g.rec.id;
      for (const m of [...this.o.store.messages(id)]) {
        // A message with no channel is in the group's own Chat
        if (!st.goneChannels.has(m.ch || HOME_TEXT)) continue;
        const shown = this.view(id, m);
        if (this.o.store.discard(id, m.id)) this.o.onChat(id, { ...shown, deleted: true });
      }
    }
  }

  private cut(g: Live, key: string): void {
    const l = g.links.get(key);
    if (l) unref(setTimeout(() => l.socket.destroy(), 400));
  }

  private onRoles(g: Live, link: Link, payload: Uint8Array): void {
    const o = decodeJson(payload);
    if (!o || !Array.isArray(o.entries)) return;
    const held = g.rec.roles ?? [];
    const count = new Map<string, number>();
    for (const e of held) count.set(e.by, (count.get(e.by) ?? 0) + 1);
    const ok: RoleEntry[] = [];
    for (const raw of (o.entries as unknown[]).slice(0, 80)) {
      const e = parseEntry(raw);
      // Not dated in the future (a date far ahead would put it after everything), not too many from one author, and signed by its author
      if (!e || e.at > this.now() + 600000 || (count.get(e.by) ?? 0) >= GroupHub.PER_AUTHOR || held.length + ok.length >= MAX_ROLE_ENTRIES) continue;
      if (!verifyEntry(g.rec.id, e, verifyBytes)) continue;
      count.set(e.by, (count.get(e.by) ?? 0) + 1);
      ok.push(e);
    }
    if (!ok.length) return;
    // A group with no owner pinned here: take the earliest claim among what arrives (a member who let me in has said who it is, and then this is skipped)
    if (!g.rec.owner) { const claim = pickOwner(ok); if (claim) this.pinOwner(g, claim); }
    ok.sort((x, y) => x.at - y.at);
    const take: RoleEntry[] = [];
    for (const e of ok) {
      if (this.counts(g, [...held, ...take], e)) take.push(e);
      else if (!g.pending.some(p => entryId(p) === entryId(e)) && !held.some(h => entryId(h) === entryId(e))) { g.pending.push(e); if (g.pending.length > 100) g.pending.shift(); }
    }
    if (take.length) this.commitRoles(g, take, link);
    else this.retryPending(g);
  }

  // Makes an entry of mine (a change to the roles) if the rules let me; answers what to tell the person, '' when it was done
  async rolesAct(id: string, act: unknown): Promise<string> {
    const g = this.live.get(id);
    const a = act as Record<string, unknown> | null;
    if (!g || !this.running) return 'You are offline. Go online in Friends.';
    if (!a || typeof a !== 'object') return 'Nothing to do.';
    const st = g.st;
    let body: RoleBody;
    const member = typeof a.member === 'string' ? a.member : '';
    switch (a.t) {
      case 'owner':
        if (st.owner) return 'This group has an owner already.';
        body = { k: 'owner' };
        break;
      case 'role': {
        const rid = a.id ? cleanRoleId(a.id) : toHex(new Uint8Array(randomBytes(4)));
        const old = st.roles.get(rid);
        const name = rid === EVERYONE ? '' : cleanRoleName(a.name);
        if (!rid || (rid !== EVERYONE && !name)) return 'The role needs a name.';
        const color = typeof a.color === 'string' && /^#[0-9a-f]{6}$/i.test(a.color) ? a.color.toLowerCase() : old?.color ?? '#99aab5';
        const pos = rid === EVERYONE ? 1e9 : typeof a.pos === 'number' && Number.isFinite(a.pos) ? a.pos : old?.pos ?? nextPos(st);
        // Whether people below the role may mention it: as asked, or as it was (an edit that says nothing about it leaves it alone)
        const mentionable = rid !== EVERYONE && (typeof a.mentionable === 'boolean' ? a.mentionable : old?.mentionable ?? false);
        body = { k: 'role', role: rid, name, color, perms: cleanPerms(a.perms), pos, ...(mentionable ? { mentionable: true } : {}) };
        break;
      }
      case 'delRole': { const rid = cleanRoleId(a.id); if (!rid || rid === EVERYONE) return 'That role can not be removed.'; body = { k: 'delRole', role: rid }; break; }
      case 'assign': {
        if (!/^[0-9a-f]{64}$/.test(member) || !Array.isArray(a.roles)) return 'Nothing to do.';
        body = { k: 'assign', who: member, roles: [...new Set(a.roles.map(cleanRoleId).filter(x => x && x !== EVERYONE))] };
        break;
      }
      case 'kick': case 'ban': case 'unban': {
        if (!/^[0-9a-f]{64}$/.test(member)) return 'Nothing to do.';
        const name = cleanMemberName(g.rec.people.members.find(m => m.key === member)?.name ?? st.banned.get(member)?.name ?? '');
        body = a.t === 'ban' ? { k: 'ban', who: member, name } : { k: a.t, who: member };
        break;
      }
      case 'channel': {
        const name = cleanChannelName(a.name);
        const kind = a.kind === 'voice' ? 'voice' : a.kind === 'text' ? 'text' : null;
        if (!name || !kind) return 'The channel needs a name.';
        if (st.channels.size >= MAX_CHANNELS) return 'The group has the most channels it can have.';
        const parent = a.parent === undefined || a.parent === '' ? '' : cleanChannelId(a.parent);
        if (parent) {
          if (kind !== 'text') return 'Only a chat channel can go under a voice channel.';
          if (kindOf(st, parent) !== 'voice') return 'That voice channel is gone.';
          if ([...st.channels.values()].some(c => c.parent === parent)) return 'That voice channel has its chat already.';
        }
        // Not an id the group's own Call and Chat go by, and not one in use or removed
        let cid = '';
        do cid = toHex(new Uint8Array(randomBytes(4))); while (isHome(cid) || st.channels.has(cid) || st.goneChannels.has(cid));
        body = { k: 'channel', id: cid, name, kind, ...(parent && { parent }) };
        break;
      }
      case 'orderChannels': {
        const ids = Array.isArray(a.ids) ? [...new Set(a.ids.map(cleanChannelId).filter(x => x && kindOf(st, x) !== null))] : [];
        if (!ids.length) return 'Nothing to do.';
        body = { k: 'orderChannels', ids };
        break;
      }
      case 'renameChannel': {
        const ch = cleanChannelId(a.id), name = cleanChannelName(a.name);
        if (!ch || kindOf(st, ch) === null) return 'That channel is gone.';
        if (!name) return 'The channel needs a name.';
        body = { k: 'renameChannel', id: ch, name };
        break;
      }
      case 'channelRules': {
        const ch = cleanChannelId(a.id);
        if (!ch || kindOf(st, ch) === null) return 'That channel is gone.';
        if (parentOf(st, ch)) return 'A chat made for a voice channel follows the settings of its voice channel. Change them there.';
        const slow = cleanSlow(a.slow === undefined ? 0 : a.slow);
        if (slow === null) return 'The time between messages has to be a whole number of seconds, up to six hours.';
        const roles = Array.isArray(a.roles) ? [...new Set(a.roles.map(cleanRoleId).filter(Boolean))] : [];
        if (roles.some(r => !st.roles.has(r))) return 'One of those roles is gone.';
        const priv = a.private === true;
        if (priv && !roles.length) return 'Pick at least one role that may see a private channel (only the owner and those who edit channels would see it otherwise).';
        body = { k: 'channelRules', id: ch, priv, roles: priv ? roles : [], deny: cleanDeny(a.deny), slow };
        break;
      }
      case 'delChannel': {
        const ch = cleanChannelId(a.id);
        const kind = ch ? kindOf(st, ch) : null;
        if (!ch || !kind) return 'That channel is gone.';
        // The group keeps one voice channel and one chat channel at least (a chat made for a voice channel is one)
        if (standing(st, kind) < 2) return kind === 'voice' ? 'The group needs at least one voice channel. Add another one first.' : 'The group needs at least one chat channel. Add another one first.';
        body = { k: 'delChannel', id: ch };
        break;
      }
      default: return 'Nothing to do.';
    }
    // Later than anything held, so the order of time is the order of what I did
    const last = (g.rec.roles ?? []).reduce((m, e) => Math.max(m, e.at), 0);
    const e = signEntry(g.rec.id, body, this.selfKey, Math.max(this.now(), last + 1), b => signBytes(this.o.keyPair.secretKey, b));
    if (!wouldCount(g.rec.roles ?? [], e, g.rec.owner || (body.k === 'owner' ? this.selfKey : ''))) {
      return body.k === 'owner' ? 'Could not take ownership.' : body.k === 'channel' ? 'You are not allowed to create channels in this group.' : body.k === 'orderChannels' ? 'You are not allowed to rearrange channels in this group.' : body.k === 'renameChannel' || body.k === 'delChannel' ? 'You are not allowed to rename or delete channels in this group.' : body.k === 'channelRules' ? 'You are not allowed to change the settings of channels in this group.' : 'You are not allowed to do that. (A role, or a person, that is as high as yours or higher can not be changed.)';
    }
    if ((g.rec.roles ?? []).length >= MAX_ROLE_ENTRIES) return 'The group has reached the most changes it can keep.';
    if (body.k === 'owner') this.pinOwner(g, this.selfKey);
    this.commitRoles(g, [e]);
    return '';
  }

  // A moderation command for a person in the call: mute, deafen, or take out of the call. It goes straight to them, signed; their own computer
  // checks it against the rules it holds and only then does it. They have to be online.
  mod(id: string, target: string, op: ModOp): Promise<string> {
    const g = this.live.get(id);
    if (!g || !this.running) return Promise.resolve('You are offline. Go online in Friends.');
    if (!/^[0-9a-f]{64}$/.test(target) || target === this.selfKey) return Promise.resolve('That person could not be found.');
    if (!modAllowed(g.st, this.selfKey, target, op)) return Promise.resolve('You are not allowed to do that to this person.');
    const base = { op, by: this.selfKey, target, at: this.now() };
    const cmd = { ...base, sig: signBytes(this.o.keyPair.secretKey, modBytes(id, base)) };
    return new Promise(resolve => {
      let over = false;
      const done = (m: string) => { if (over) return; over = true; clearTimeout(t); resolve(m); };
      const t = unref(setTimeout(() => done('They are not online right now.'), 6000));
      this.withLink(g, target, l => {
        if (over) return;
        if (l.socket.destroyed) return done('They are not online right now.');
        l.socket.write(frame(DOOR.mod, cmd));
        done('');
      });
    });
  }

  private seenMods = new Set<string>();
  private onMod(g: Live, link: Link, payload: Uint8Array): void {
    const c = parseMod(payload);
    // For me, from the person whose link this is, signed by them, fresh, not heard before, and allowed by the rules I hold
    if (!c || c.target !== this.selfKey || c.by !== link.key || Math.abs(this.now() - c.at) > MOD_WINDOW_MS) return;
    if (!verifyBytes(c.by, modBytes(g.rec.id, c), c.sig) || !modAllowed(g.st, c.by, this.selfKey, c.op)) return;
    const k = `${c.by}/${c.op}/${c.at}`;
    if (this.seenMods.has(k)) return;
    this.seenMods.add(k);
    if (this.seenMods.size > 200) this.seenMods.delete(this.seenMods.values().next().value!);
    this.o.calls.applyMod(g.rec.id, c.op);
  }

  // ─── Calls ──────────────────────────────────────────────────────────────────

  // The friend a member of the group is shown as when their call key is not known yet (see guessFriends): the same answer the member list gives
  guessedFriend(id: string, callKey: string): string | undefined {
    const g = this.live.get(id);
    if (!g || !this.o.friends) return undefined;
    return guessFriends(this.o.friends(), g.rec.people.members.filter(m => m.key !== this.selfKey), k => this.o.friendOfCallKey(k)).get(callKey);
  }

  // ─── Private channels and the rules of a channel (src/core/channel-rules.ts) ─────
  // Every honest app holds the same signed rules, so each one keeps them for itself: it does not keep or show what is written in a channel it
  // may not see, does not send a private channel's messages or calls to someone who may not see it, and does not take what a member writes
  // against the channel's rules. A modified app can ignore all of this (the group's secret is held by every member): it keeps honest members
  // in order, it is not a lock.

  // The chat channel a message is in, as the rules know it ('' is the group's own Chat)
  private textId = (m: { ch?: string }): string => m.ch || HOME_TEXT;
  // May I see what is written in this message's channel?
  private shows(st: RolesState, m: { ch?: string }): boolean { return mayEnterChannel(st, this.selfKey, this.textId(m)); }
  // When this person last wrote in this channel before `before` (null: never): what slow mode counts from
  private lastBy(id: string, author: string, ch: string | undefined, before: number): number | null {
    let best: number | null = null;
    for (const x of this.o.store.messages(id)) if (x.author === author && (x.ch || '') === (ch || '') && x.at < before && (best === null || x.at > best)) best = x.at;
    return best;
  }
  // Why a message of this author, as it stands, may not be in its channel (null: it may). Slow mode looks at what is held of the author's.
  private refusal(g: Live, m: GroupMsg, edit: boolean): string | null {
    const slow = rulesOf(g.st, this.textId(m)).slow;
    return messageRefusal(g.st, m, { edit, prevAt: slow > 0 && !edit ? this.lastBy(g.rec.id, m.author, m.ch, m.at) : null });
  }
  // The messages this device holds that this person may be given (history sharing): not those of a private channel they may not see
  private sharedFor(g: Live, key: string): GroupMsg[] { return this.shared(g).filter(m => mayEnterChannel(g.st, key, this.textId(m))); }

  // A channel that is still there ('' is the group's own Chat or Call). What a removed channel falls back to is the group's own while it is there,
  // else the first channel of that kind that is left (the group always keeps one).
  private chOf(g: Live, ch: string | undefined, kind: 'text' | 'voice' = 'voice'): string {
    if (ch && g.st.channels.get(ch)?.kind === kind) return ch;
    return !ch && !g.st.goneChannels.has(kind === 'voice' ? HOME_VOICE : HOME_TEXT) ? '' : viewFallback(rolesView(g.st, this.selfKey), kind);
  }

  // The page says which channel it is in: a chat channel (where my next message goes) or a voice channel (where the next call I start or join is).
  // '' is the group's own Chat or Call. A channel that does not exist (here) is taken as the group's own.
  use(id: string, kind: unknown, ch: unknown): boolean {
    const g = this.live.get(id);
    if (!g || (kind !== 'text' && kind !== 'voice')) return false;
    const to = this.chOf(g, cleanChannelId(ch), kind);
    if (kind === 'text') g.sendCh = to; else g.callCh = to;
    return true;
  }

  // Starts a call in the group (in the voice channel the page is in) and rings its people who are online
  async call(id: string, only?: string[], channel?: string, since?: number): Promise<boolean> {
    const g = this.live.get(id);
    if (!g) return false;
    const ch = this.chOf(g, channel ?? g.callCh);
    // Someone started one in this channel already (the page may not have shown it yet): that one is joined, never a second one made
    const there = this.hostedCall(g, ch);
    if (there && !this.o.calls.busy()) {
      if (!this.enter(g, there)) return false;
      this.ring(id, (only ?? g.rec.people.members.map(m => m.key)).filter(k => k !== this.selfKey && k !== there.relayKey && (only || g.links.get(k)?.ready)));
      return true;
    }
    // A private voice channel is for its roles: nobody starts a call in one they may not enter
    if (!mayEnterChannel(g.st, this.selfKey, ch || HOME_VOICE)) return false;
    if (!(await this.o.calls.create([], g.rec.name, { id, secret: g.secret, name: g.rec.name, ...(ch && { channel: ch }), ...(since !== undefined && { since }) }))) return false;
    this.ring(id, (only ?? g.rec.people.members.map(m => m.key)).filter(k => k !== this.selfKey && (only || g.links.get(k)?.ready)));
    return true;
  }

  // Joins the call of the group that someone told me is on
  join(id: string): boolean {
    const g = this.live.get(id);
    if (!g) return false;
    // Rung into this very call already: joining is accepting
    if (this.o.calls.ringingGroup() === id) return this.o.calls.accept();
    if (!mayEnterChannel(g.st, this.selfKey, this.chOf(g, g.callCh) || HOME_VOICE)) return false;
    const ch = this.chOf(g, g.callCh);
    const c = this.hostedCall(g, ch) ?? this.remoteCall(g, ch);
    return !!c && !this.o.calls.busy() && this.enter(g, c);
  }

  private enter(g: Live, c: DoorCallState): boolean {
    const r = this.o.calls.ringIn({ id: g.rec.id, secret: g.secret }, { callId: c.callId, name: c.name, relayKey: c.relayKey, ...(c.ch && { ch: c.ch }) }, () => {});
    return r === 'ringing' && this.o.calls.accept();
  }

  // ─── One call for each voice channel ────────────────────────────────────────
  // People who press Call at the same moment have not heard of each other's call yet, so each makes one. When they hear of it, everyone follows
  // the same rule: in one channel the call with the lowest id stays and the others move into it. Calls in different channels are left alone.

  // The call that stays, of those in this channel whose host says it themselves. What other members say is not enough to move on: the host
  // they name may be gone.
  // skip: calls not to go back to by itself (pressing Call or Join may still go into them), until their host is heard again. What is
  // left on a link from before is not hearing it: a host that is gone says nothing more
  private hostedCall(g: Live, ch: string, skip?: Set<string>): DoorCallState | null {
    let best: DoorCallState | null = null;
    for (const l of g.links.values()) {
      const c = l.call;
      if (!c || l.key !== c.relayKey || c.size >= MAX_GROUP || skip?.has(c.callId) || !this.mayJoin(g, c) || this.chOf(g, c.ch) !== ch) continue;
      if (!best || c.callId < best.callId) best = c;
    }
    return best;
  }

  // Not at once: this is also reached from the middle of a change to my own call
  private mergeSoon(g: Live, ms = 0): void {
    clearTimeout(g.mergeTimer);
    g.mergeTimer = unref(setTimeout(() => this.converge(g), ms));
  }

  private converge(g: Live): void {
    // With no link there is no other call to hear of
    if (!this.running || this.live.get(g.rec.id) !== g || !g.links.size) return;
    const group = { id: g.rec.id, secret: g.secret };
    const ringing = this.o.calls.ringingCall();
    const current = this.o.calls.groupCall();
    const mine = current?.groupId === g.rec.id ? current : ringing?.groupId === g.rec.id ? ringing : null;
    if (!mine) return;
    const to = this.hostedCall(g, this.chOf(g, mine.ch), this.left);
    if (!to || to.callId >= mine.callId) { g.merging = undefined; return; }
    const ring = { callId: to.callId, name: to.name, relayKey: to.relayKey, ...(to.ch && { ch: to.ch }) };
    // Still ringing: the ring is now for the call that stays
    if (mine === ringing) {
      this.o.calls.cancelRing(mine.callId);
      this.o.calls.ringIn(group, ring, () => {});
      return;
    }
    // As the host with people in my call, I give them a moment to move first
    if (current!.admin === this.selfKey && current!.size > 1) {
      if (g.merging?.callId !== current!.callId) g.merging = { callId: current!.callId, since: this.now() };
      if (this.now() - g.merging.since < MERGE_WAIT_MS) return this.mergeSoon(g, 500);
    }
    g.merging = undefined;
    this.left.add(to.callId);
    this.o.calls.switchTo(group, ring);
  }

  // Rings these members into the call that I am in (any member can: the token is the group's, not the admin's)
  ring(id: string, keys: string[]): number {
    const g = this.live.get(id);
    const call = this.o.calls.groupCall();
    if (!g || !call || call.groupId !== id) return 0;
    let n = 0;
    for (const key of new Set(keys)) {
      if (key === this.selfKey || !this.isMember(g, key) || g.st.banned.has(key)) continue;
      // A call in a private voice channel rings only the members who may enter it
      if (!mayEnterChannel(g.st, key, call.ch || HOME_VOICE)) continue;
      const token = toHex(new Uint8Array(createHmac('sha256', groupCallSecret(g.secret, call.callId)).update(Buffer.concat([unhex(call.callId), unhex(key)])).digest()));
      this.withLink(g, key, l => l.socket.write(frame(DOOR.ring, { callId: call.callId, name: call.name, relayKey: call.admin, token, ...(call.ch && { ch: call.ch }) })));
      n++;
    }
    return n;
  }

  // The host of a call is gone. The people still in it pass the call on: the first of them, by key, starts it again and rings the others, whose
  // clients take the ring without asking (they were in the call). If the first does not, the next does after a few seconds, and so on.
  handover(h: { groupId: string; callId: string; name: string; successors: string[]; staying: boolean; channel?: string; since?: number }): void {
    const g = this.live.get(h.groupId);
    if (!g || !this.running) return;
    const keys = [...new Set(h.successors)].sort();
    const rank = keys.indexOf(this.selfKey);
    if (keys.length < 2) return;
    // Taking a ring without asking: I was in the call, and it comes from the one who took it over
    g.expect = { old: h.callId, until: this.now() + keys.length * HANDOVER_MS + 20000 };
    this.left.add(h.callId);
    if (rank < 0) return;
    unref(setTimeout(() => { void this.takeOver(g, h, keys); }, 1200 + rank * HANDOVER_MS));
  }

  private async takeOver(g: Live, h: { callId: string; name: string; staying: boolean; channel?: string; since?: number }, keys: string[]): Promise<void> {
    if (!this.running || this.live.get(g.rec.id) !== g || g.expect?.old !== h.callId) return;
    const mine = this.o.calls.groupCall();
    if (mine?.groupId === g.rec.id && mine.callId !== h.callId) return;
    const other = this.remoteCall(g, h.channel ?? '');
    // A call is on in this channel already (the old one may have ended to merge into it): go there instead of starting one more
    const there = this.hostedCall(g, this.chOf(g, h.channel), this.left);
    if (other && other.callId !== h.callId && !there) return;
    // Still in the old call, which limps on without its host
    if (mine?.groupId === g.rec.id && mine.callId === h.callId) this.o.calls.leave();
    // The same call going on under a new host: it keeps counting from where it was
    if (!(await this.call(g.rec.id, keys, h.channel ?? '', h.since))) return;
    g.expect = undefined;
  }

  private onRing(g: Live, link: Link, payload: Uint8Array): void {
    const r = parseDoorRing(payload);
    if (!r || r.relayKey === this.selfKey) return;
    const reply = (accept: boolean, busy: boolean) => { if (link.ready && !link.socket.destroyed) link.socket.write(frame(DOOR.ringReply, { callId: r.callId, accept, busy })); };
    // A ring into a private voice channel I may not enter: declined, and the page is never told
    if (!mayEnterChannel(g.st, this.selfKey, this.chOf(g, r.ch) || HOME_VOICE)) return reply(false, false);
    // The call I was in goes on under a new host: come along
    const e = g.expect;
    if (e && this.now() < e.until && r.callId !== e.old) {
      const here = this.o.calls.groupCall();
      if (here?.groupId === g.rec.id && here.callId === e.old) this.o.calls.leave();
      if (this.o.calls.ringIn({ id: g.rec.id, secret: g.secret }, r, reply) === 'ringing' && this.o.calls.accept()) { g.expect = undefined; return; }
    }
    if (this.o.calls.ringIn({ id: g.rec.id, secret: g.secret }, r, reply) === 'busy') reply(false, true);
  }

  // May I enter the voice channel this call is in (a call in a private channel I may not enter is not shown to me at all)?
  private mayJoin(g: Live, c: DoorCallState): boolean { return mayEnterChannel(g.st, this.selfKey, this.chOf(g, c.ch) || HOME_VOICE); }

  // The call of the group that someone else is in (the biggest, when two are on)
  // ch: only a call in this voice channel ('' is the group's own Call); without it any call
  private remoteCall(g: Live, ch?: string): DoorCallState | null {
    let best: DoorCallState | null = null;
    const want = ch === undefined ? undefined : this.chOf(g, ch);
    for (const l of g.links.values()) if (l.call && this.mayJoin(g, l.call) && (want === undefined || this.chOf(g, l.call.ch) === want) && (!best || l.call.size > best.size)) best = l.call;
    return best;
  }

  // Every call of the group that someone else is in, one for each call (the biggest count anybody reports)
  private remoteCalls(g: Live): DoorCallState[] {
    const by = new Map<string, DoorCallState>();
    for (const l of g.links.values()) if (l.call && this.mayJoin(g, l.call)) { const had = by.get(l.call.callId); if (!had || l.call.size > had.size) by.set(l.call.callId, l.call); }
    return [...by.values()];
  }

  // The network changed (see p2p-core): the links are held to a shorter silence for a moment, and the waits before dialing a member again
  // start over, so that the members are linked again as soon as the new network is up
  // The doors tell the network where they are again
  refreshDoors(): void {
    for (const g of this.live.values()) { try { (g.door as { refresh?: () => void } | undefined)?.refresh?.(); } catch { /* closing */ } }
  }

  probeLinks(): void {
    for (const g of this.live.values()) {
      for (const l of g.links.values()) probeLink(l.socket);
      for (const d of g.dialing.values()) { d.step = 0; d.next = 0; }
    }
  }

  private ageOf(since: number | undefined): { age?: number } { return since === undefined ? {} : { age: Math.max(0, Date.now() - since) }; }

  // When a call that others are in started, by my clock: the earliest anyone in it says
  private startOf(g: Live, callId: string): { since?: number } {
    let since = Infinity;
    for (const l of g.links.values()) if (l.call?.callId === callId && l.call.since !== undefined) since = Math.min(since, l.call.since);
    return since === Infinity ? {} : { since };
  }

  // The page's calls changed: the people of the group are told that a call is on, or that it is over
  refresh(): void {
    if (!this.running) return;
    const call = this.o.calls.groupCall();
    for (const g of this.live.values()) {
      if (!g.merging) this.mergeSoon(g);
      const mine = call?.groupId === g.rec.id ? call : null;
      // Knowing the start (or not yet) is news too; the start itself does not change after that
      const key = mine ? `${mine.callId}/${mine.size}/${mine.admin}/${mine.ch ?? ''}/${mine.since !== undefined}` : '';
      if (key === g.sentCall) continue;
      const msg = mine
        ? frame(DOOR.callState, { callId: mine.callId, name: mine.name, relayKey: mine.admin, size: mine.size, active: true, ...(mine.ch && { ch: mine.ch }), ...this.ageOf(mine.since) })
        : frame(DOOR.callState, { callId: g.sentCall.split('/')[0], active: false });
      g.sentCall = key;
      for (const l of g.links.values()) if (l.ready && !l.socket.destroyed && (!mine || mayEnterChannel(g.st, l.key, mine.ch || HOME_VOICE))) l.socket.write(msg);
    }
  }

  // ─── Who is writing ─────────────────────────────────────────────────────────
  // Said over the door links, straight to each member I am linked with and no further: a hint for the moment, not a record. Nothing is kept
  // of it on disk, and a member who hears it counts it for a few seconds unless it is said again (see TYPING_TTL_MS in group-wire.ts).

  // I am writing in this group (on) or stopped (off). The page says it as I type; saying it again within a moment is not sent again.
  typing(id: string, on: boolean): boolean {
    const g = this.live.get(id);
    if (!g) return false;
    const now = this.now();
    if (on && g.mine.on && now - g.mine.at < TYPING_REFRESH_MS) return true;
    if (!on && !g.mine.on) return true;
    g.mine = { on, at: now };
    const msg = frame(DOOR.typing, { on });
    let sent = false;
    for (const l of g.links.values()) if (l.ready && !l.socket.destroyed) { l.socket.write(msg); sent = true; }
    return sent || !on;
  }

  // Someone started or stopped writing (or dropped out): the page is told when the list changed
  private typed(g: Live, key: string, on: boolean): void {
    if (!g.typers.set(key, on, this.now())) return;
    this.typedSchedule(g);
    this.o.onTyping?.(g.rec.id, g.typers.keys(this.now()));
  }

  // When the next hint runs out, the list is looked at again, so a "stopped" that never came does not leave a name on the screen
  private typedSchedule(g: Live): void {
    clearTimeout(g.typeTimer);
    clearTimeout(g.mergeTimer);
    const next = g.typers.nextExpiry();
    if (next === null) return;
    g.typeTimer = unref(setTimeout(() => {
      if (g.typers.expire(this.now())) this.o.onTyping?.(g.rec.id, g.typers.keys(this.now()));
      this.typedSchedule(g);
    }, Math.max(50, next - this.now() + 20)));
  }

  // ─── Messages ───────────────────────────────────────────────────────────────

  // re: the message this one answers (it has to be held here), or nothing
  send(id: string, text: string, re?: unknown): boolean {
    const g = this.live.get(id);
    const t = cleanGroupText(text);
    if (!g || !t) return false;
    return this.post(id, g, t, undefined, this.replyTo(id, re));
  }


  // A picture, with a few words if there are any. The bytes are checked by what they are (not by what the sender says) and kept as they are.
  sendImage(id: string, bytes: Uint8Array, text = '', re?: unknown): boolean {
    const g = this.live.get(id);
    const mime = bytes instanceof Uint8Array ? sniffImage(bytes) : null;
    if (!g || !mime || bytes.length < 1 || bytes.length > MAX_GROUP_IMG) return false;
    const h = createHash('sha256').update(bytes).digest('hex');
    this.o.store.putImg(id, h, bytes);
    return this.post(id, g, cleanGroupText(text), { h, mime, n: bytes.length }, this.replyTo(id, re));
  }
  private replyTo(id: string, re: unknown): string | undefined {
    const r = cleanMsgId(re);
    return r && this.o.store.has(id, r) ? r : undefined;
  }

  // A poll: the question, 2 to MAX_POLL_OPTS different answers, whether more than one may be picked, whether the page hides who picked what, and when
  // voting ends (a time in UTC, later than now and within MAX_POLL_SPAN; nothing: it stays open). It is a message like the others (same channel, same rules).
  sendPoll(id: string, question: unknown, opts: unknown, multi: unknown, hide: unknown, end?: unknown): boolean {
    const g = this.live.get(id);
    const t = cleanGroupText(typeof question === 'string' ? question : '');
    const list = Array.isArray(opts) ? (opts as unknown[]).map(cleanPollOpt).filter(Boolean) : [];
    const answers = list; // the same answer may be given twice: votes name an answer by its place, not its words
    if (!g || !t || answers.length < MIN_POLL_OPTS || answers.length > MAX_POLL_OPTS) return false;
    const at = this.now();
    const until = typeof end === 'number' && Number.isFinite(end) && end > 0 ? Math.floor(end) : 0;
    if (until && (until <= at || until > at + MAX_POLL_SPAN)) return false;
    return this.post(id, g, t, undefined, undefined, undefined, { opts: answers, multi: multi === true, hide: hide === true, ...(until ? { end: until } : {}) });
  }

  // My vote in a poll: the indexes of the answers I pick (none takes my vote back; a poll that takes one answer takes the first). It is one message
  // per poll and member (voteId): the first vote is a new message, the next ones are edits of it, signed again, so a vote changes everywhere.
  vote(id: string, pollId: unknown, picks: unknown): boolean {
    const g = this.live.get(id);
    const poll = this.o.store.get(id, cleanMsgId(pollId));
    if (!g || !poll?.poll || !Array.isArray(picks)) return false;
    const now = this.now();
    if (poll.poll.end && now > poll.poll.end) return false;
    const mine = (picks as unknown[]).filter((x, i, a): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < poll.poll!.opts.length && a.indexOf(x) === i);
    const chosen = poll.poll.multi ? mine : mine.slice(0, 1);
    const vid = voteId(id, poll.id, this.selfKey);
    const held = this.o.store.get(id, vid);
    if (!held) {
      if (!chosen.length) return true;
      const base = { id: vid, author: this.selfKey, name: cleanMemberName(this.o.name()), at: now, text: '', re: poll.id, vote: chosen, ...(poll.ch && { ch: poll.ch }) };
      const m: GroupMsg = { ...base, sig: signBytes(this.o.keyPair.secretKey, msgBytes(id, base)) };
      if (!this.o.store.add(id, m)) return false;
      this.spread(g, m);
      this.o.onChat(id, this.view(id, m));
      this.o.changed();
      return true;
    }
    if (held.author !== this.selfKey || (held.vote ?? []).join() === chosen.join()) return true;
    // Later than the copy held, even when the clock stands still or went back
    const edited = Math.max(now, held.at, (held.edited ?? 0) + 1);
    const base = { id: held.id, author: held.author, name: held.name, at: held.at, text: '', edited, re: held.re, vote: chosen, ...(held.ch && { ch: held.ch }) };
    const m: GroupMsg = { ...base, sig: signBytes(this.o.keyPair.secretKey, msgBytes(id, base)) };
    if (!this.o.store.edit(id, m)) return false;
    this.spread(g, m);
    this.o.onChat(id, this.view(id, m));
    this.o.changed();
    return true;
  }

  // Changes the text of a message of mine. The new text replaces the old on this device, marked as edited (so a copy of the old text that
  // someone's history sharing hands back later changes nothing), and is signed anew and sent to everyone linked; the ones who are not
  // online get it when they next compare histories. A picture message keeps its picture and may lose its words, a message without one needs words.
  edit(id: string, msgId: string, text: string): boolean {
    const g = this.live.get(id);
    const held = this.o.store.get(id, cleanMsgId(msgId));
    const t = cleanGroupText(text);
    if (!g || !held || held.author !== this.selfKey || held.poll || held.vote || (!t && !held.img && !held.file)) return false;
    // Nothing to change: a success, and nothing is sent
    if (t === held.text) return true;
    // Later than the copy held, even when the clock stands still or went back
    const edited = Math.max(this.now(), held.at, (held.edited ?? 0) + 1);
    const base = { id: held.id, author: held.author, name: held.name, at: held.at, text: t, edited, ...(held.img && { img: held.img }), ...(held.file && { file: held.file }), ...(held.re && { re: held.re }), ...(held.ch && { ch: held.ch }) };
    const m: GroupMsg = { ...base, sig: signBytes(this.o.keyPair.secretKey, msgBytes(id, base)) };
    if (this.refusal(g, m, true)) return false;
    if (!this.o.store.edit(id, m)) return false;
    this.spread(g, m);
    this.o.onChat(id, this.view(id, m));
    this.o.changed();
    return true;
  }

  // Deletes a message of mine, for everybody: its text and picture are gone here and a deletion tag stays in its place, signed by me. The ones
  // who are online get the deletion now. The others get it later when histories are compared, and only if they share history and so do I (see
  // onHave): until then they keep their copy. A tag that stays is what keeps a copy from coming back to me through somebody's history.
  // The chat of a group cleared on this device (every message, whoever wrote it; nothing is sent)
  clearMessages(id: string): boolean {
    if (!this.live.has(id) && !this.o.store.groups.has(id)) return false;
    if (this.o.store.discardAll(id)) this.o.changed();
    return true;
  }

  deleteMessage(id: string, msgId: string): boolean {
    const g = this.live.get(id);
    const held = g ? this.o.store.get(id, cleanMsgId(msgId)) : undefined;
    if (!g || !held || held.author !== this.selfKey) return false;
    // Not before the message was sent, even when the clock went back
    const at = Math.max(this.now(), held.at);
    const base = { id: held.id, author: held.author, at };
    const d = { ...base, sig: signBytes(this.o.keyPair.secretKey, delBytes(id, base)) };
    const gone = this.view(id, held);
    if (!this.o.store.bury(id, d)) return false;
    const msg = frame(DOOR.del, d);
    for (const l of g.links.values()) if (l.ready && !l.socket.destroyed) l.socket.write(msg);
    this.o.onChat(id, { ...gone, deleted: true });
    this.o.changed();
    return true;
  }

  // The time of a message is the moment it is sent, in UTC (Date.now() counts from 1970-01-01T00:00:00Z on every machine whatever its time zone)
  private post(id: string, g: Live, text: string, img?: GroupMsg['img'], re?: string, file?: GroupFile, poll?: GroupPoll): boolean {
    const base = { id: toHex(new Uint8Array(randomBytes(8))), author: this.selfKey, name: cleanMemberName(this.o.name()), at: this.now(), text, ...(img && { img }), ...(file && { file }), ...(poll && { poll }), ...(re && { re }), ...(this.chOf(g, g.sendCh, 'text') && { ch: this.chOf(g, g.sendCh, 'text') }) };
    const m: GroupMsg = { ...base, sig: signBytes(this.o.keyPair.secretKey, msgBytes(id, base)) };
    // The channel's rules bind me as they bind the others (the page says why before it gets here)
    if (this.refusal(g, m, false)) return false;
    this.o.store.add(id, m);
    this.spread(g, m);
    // The message is the end of my writing: the others drop it when it arrives, so nothing more is said about it
    g.mine = { on: false, at: 0 };
    this.o.onChat(id, this.view(id, m));
    this.o.changed();
    return true;
  }

  private spread(g: Live, m: GroupMsg | null, except?: Link, ready?: Uint8Array): void {
    const msg = ready ?? frame(DOOR.chat, m);
    // A message of a private channel goes only to the members who may see it
    const guarded = !!m && g.st.rules.has(rulesKey(g.st, this.textId(m)));
    for (const l of g.links.values()) if (l.ready && l !== except && !l.socket.destroyed && (!guarded || mayEnterChannel(g.st, l.key, this.textId(m!)))) l.socket.write(msg);
  }

  // A message, live (chat) or from the history of someone else (sync). A message that is held already is taken again only as a newer edit of it.
  private onChat(g: Live, link: Link, payload: Uint8Array, history: boolean): void {
    const m = parseGroupMsg(decodeJson(payload));
    if (!m || m.at > this.now() + 86400000 || (m.edited ?? 0) > this.now() + 86400000) return;
    // Old messages are history, whatever frame brought them: taken only while this device shares history, and only the kinds it shares.
    // An edit is as old as the moment it was made, not the message it changes.
    const old = history || (m.edited ?? m.at) < this.now() - LIVE_MS;
    if (old && !sharesMsg(m)) return;
    // History off: what arrives from before this session is history, not kept
    if (!groupHistory.keep && m.at < this.since) return;
    // Written by a member, and by the key that says so
    if (!this.isMember(g, m.author) || !verifyBytes(m.author, msgBytes(g.rec.id, m), m.sig)) return;
    // A vote is the one a member has in that poll (its id says so), and sits in the channel of the poll when that is held
    if (m.vote) {
      if (!m.re || m.id !== voteId(g.rec.id, m.re, m.author)) return;
      const poll = this.o.store.get(g.rec.id, m.re);
      if (poll && (!poll.poll || (poll.ch ?? '') !== (m.ch ?? ''))) return;
    }
    // Written in a channel that was removed: not taken
    if (g.st.goneChannels.has(m.ch || HOME_TEXT)) return;
    // A private channel I may not see: nothing of it is kept here
    if (!this.shows(g.st, m)) return;
    // A message that is new keeps the channel's rules (who may write in it, and what; the time between messages). Old ones are history, taken as they were.
    if (!old && !m.vote && this.refusal(g, m, !!m.edited)) return;
    // Deleted (by its author, or on this device): nothing of it comes back
    if (this.o.store.isDead(g.rec.id, m.id, m.author)) return;
    const fresh = this.o.store.has(g.rec.id, m.id) ? this.o.store.edit(g.rec.id, m) : this.o.store.add(g.rec.id, m);
    if (m.img && !this.o.store.hasImg(g.rec.id, m.img.h)) this.wantImg(link, m.img.h);
    // What they were writing has arrived
    if (!history && !m.edited && !m.vote) this.typed(g, m.author, false);
    if (!fresh) return;
    if (!history) this.spread(g, m, link);
    this.o.onChat(g.rec.id, this.view(g.rec.id, m));
    this.o.changed();
  }

  // The author deleted a message: signed by them, and taken whoever sends it. Live (the author or someone passing it on): taken whatever the
  // sharing setting; handed over as history (h): taken only while this device shares history. The message goes from here and the page is told.
  private onDel(g: Live, link: Link, payload: Uint8Array): void {
    const d = parseGroupDel(decodeJson(payload));
    if (!d || d.at > this.now() + 86400000) return;
    if (d.history && !(groupShare.on && (groupShare.messages || groupShare.images))) return;
    if (!this.isMember(g, d.author) || !verifyBytes(d.author, delBytes(g.rec.id, d), d.sig)) return;
    const held = this.o.store.get(g.rec.id, d.id);
    const gone = held && this.view(g.rec.id, held);
    const { history, ...del } = d;
    if (!this.o.store.bury(g.rec.id, del)) return;
    if (!history) this.spread(g, null, link, frame(DOOR.del, del));
    if (gone) { this.o.onChat(g.rec.id, { ...gone, deleted: true }); this.o.changed(); }
  }

  // ─── Share history ──────────────────────────────────────────────────────────

  // What this device would compare and send as history: the newest messages of the kinds it shares, oldest first
  private shared(g: Live): GroupMsg[] { return this.o.store.messages(g.rec.id).filter(sharesMsg).slice(-HAVE_IDS); }

  // A link is up: say in one small frame what I hold (the count, the newest time and a fingerprint of the ids). Nothing at all when I do not share.
  private sendSum(g: Live, link: Link): void {
    if (!groupShare.on || !(groupShare.messages || groupShare.images) || link.socket.destroyed) return;
    link.socket.write(frame(DOOR.have, { sum: haveSum(this.sharedFor(g, link.key)) }));
  }

  // The summaries match: nothing to do. They do not: say which messages I hold, and the other side sends what I lack (and I what it lacks).
  private onHave(g: Live, link: Link, payload: Uint8Array): void {
    const h = parseHaveMsg(decodeJson(payload));
    if (!h || !groupShare.on) return;
    // What I hold that this member may be given (a private channel's messages stay out of it for those who may not see it)
    const mine = this.sharedFor(g, link.key);
    if (!h.ids) {
      if (h.sum && !sameSum(h.sum, haveSum(mine)) && !link.socket.destroyed) link.socket.write(frame(DOOR.have, { ids: mine.map(m => m.id), ed: editsOf(mine) }));
      return;
    }
    // What they hold, by id. I send what is newer than the oldest of mine they hold, and what they lack of that.
    const theirs = new Set(h.ids);
    let floor = 0;
    for (const m of mine) if (theirs.has(m.id) && (!floor || m.at < floor)) floor = m.at;
    const lack = mine.filter(m => !theirs.has(m.id) && m.at >= floor).slice(-SYNC_MAX);
    for (const m of lack) if (!link.socket.destroyed) link.socket.write(frame(DOOR.sync, m));
    // What they hold that I have edited since: the newer copy goes to them (they keep the one they have if it is the same or newer)
    const newer = mine.filter(m => m.edited && theirs.has(m.id) && m.edited > (h.ed?.[m.id] ?? 0)).slice(-SYNC_MAX);
    for (const m of newer) if (!link.socket.destroyed) link.socket.write(frame(DOOR.sync, m));
    // What they hold that was deleted by its author, and I know it: the deletion goes to them (as history, so they take it only while they share)
    const dels = this.o.store.deletions(g.rec.id).filter(d => theirs.has(d.id)).slice(0, SYNC_MAX);
    for (const d of dels) if (!link.socket.destroyed) link.socket.write(frame(DOOR.del, { ...d, h: true }));
    if (h.reply && !link.socket.destroyed) link.socket.write(frame(DOOR.have, { ids: mine.map(m => m.id), ed: editsOf(mine) }));
  }

  // The setting changed here: tell everyone linked what I hold now and ask for theirs (they may have said it before, when I was not listening)
  shareChanged(): void {
    if (!groupShare.on) return;
    for (const g of this.live.values()) {
      for (const l of g.links.values()) {
        if (!l.ready || l.socket.destroyed) continue;
        const mine = this.sharedFor(g, l.key);
        l.socket.write(frame(DOOR.have, { ids: mine.map(m => m.id), ed: editsOf(mine), r: true }));
      }
    }
  }

  // ─── Pictures ───────────────────────────────────────────────────────────────

  private wantImg(link: Link, h: string): void {
    if (link.ready && !link.socket.destroyed) link.socket.write(frame(DOOR.imgWant, { h }));
  }

  private onImgWant(g: Live, link: Link, payload: Uint8Array): void {
    const h = cleanImgHash(decodeJson(payload)?.h);
    const bytes = h ? this.o.store.img(g.rec.id, h) : null;
    const owner = h ? this.o.store.imgOwner(g.rec.id, h) : undefined;
    if (!h || !bytes || !owner) return;
    // A picture of a live message goes to whoever asks; an older one only while this device shares pictures
    if (owner.at < this.now() - LIVE_IMG_MS && !(groupShare.on && groupShare.images)) return;
    const hash = unhex(h);
    for (let off = 0; off < bytes.length; off += IMG_CHUNK) {
      if (link.socket.destroyed) return;
      const chunk = bytes.subarray(off, off + IMG_CHUNK);
      const body = new Uint8Array(40 + chunk.length);
      body.set(hash, 0);
      new DataView(body.buffer).setUint32(32, off);
      new DataView(body.buffer).setUint32(36, bytes.length);
      body.set(chunk, 40);
      link.socket.write(rawFrame(DOOR.imgData, body));
    }
  }

  // Pieces arrive in order; the whole is taken only when it is the picture the message names (same hash, same size, a picture of the kind it says)
  private onImgData(g: Live, link: Link, payload: Uint8Array): void {
    if (payload.length <= 40) return;
    const h = toHex(payload.subarray(0, 32));
    const owner = this.o.store.imgOwner(g.rec.id, h);
    if (!owner?.img || this.o.store.hasImg(g.rec.id, h)) return;
    const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const off = v.getUint32(32), total = v.getUint32(36), chunk = payload.subarray(40);
    if (total !== owner.img.n || off + chunk.length > total) return;
    const inn = link.imgIn ?? (link.imgIn = new Map());
    let st = inn.get(h);
    if (off === 0) { if (inn.size >= 4 && !st) return; st = { buf: new Uint8Array(total), got: 0 }; inn.set(h, st); }
    if (!st || off !== st.got) return;
    st.buf.set(chunk, off);
    st.got += chunk.length;
    if (st.got < total) return;
    inn.delete(h);
    if (createHash('sha256').update(st.buf).digest('hex') !== h || sniffImage(st.buf) !== owner.img.mime) return;
    this.o.store.putImg(g.rec.id, h, st.buf);
    this.o.onChat(g.rec.id, this.view(g.rec.id, owner));
    this.o.changed();
  }

  // ─── Files of any kind ──────────────────────────────────────────────────────
  // The page hands a file over in pieces (beginUpload, uploadPiece, endUpload), it is kept on disk under its hash and sent as a message with the
  // file in it. The others ask for the bytes (fileWant) and get them as pieces (fileData), written to disk as they come and taken only when the
  // whole is the file the signed message names. Nothing of a file is held in memory beyond a piece.

  private uploads = new Map<string, Upload>();
  private dls = new Map<string, Download>();
  // Downloads that failed or were stopped and are still writing out what they had (a new try for the same file waits for them)
  private closing = new Map<string, Promise<void>>();

  beginUpload(id: string, name: unknown, size: unknown, mime: unknown): string | null {
    const n = cleanFileName(name);
    if (!this.live.get(id) || !n || typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > MAX_GROUP_FILE || this.uploads.size >= MAX_UPLOADS) return null;
    const type = typeof mime === 'string' && mime.length <= MAX_FILE_MIME && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : '';
    const up = toHex(new Uint8Array(randomBytes(8)));
    const p = this.o.store.ensureFilesDir(id) ? this.o.store.uploadPath(id, up) : null;
    if (!p) return null;
    try {
      const fd = openForWrite(p);
      this.uploads.set(up, { id, path: p, fd, writer: new PlacedWriter(fd), hash: createHash('sha256'), size, got: 0, name: n, mime: type, at: Date.now() });
    } catch { return null; }
    // One that is left unfinished goes after a while
    unref(setTimeout(() => { const u = this.uploads.get(up); if (u && Date.now() - u.at >= UPLOAD_IDLE_MS) this.abortUpload(up); }, UPLOAD_IDLE_MS + 1000));
    return up;
  }
  // Pieces come in order, none more than the size said. They are hashed as they pass and written in the background; the answer comes at
  // once unless the disk is far behind, in which case the page waits (so it never gets ahead of the disk by more than UPLOAD_QUEUE).
  async uploadPiece(up: unknown, offset: unknown, bytes: unknown): Promise<boolean> {
    const u = typeof up === 'string' ? this.uploads.get(up) : undefined;
    const b = bytes instanceof Uint8Array ? bytes : null;
    if (!u || u.loading || !b || offset !== u.got || b.length < 1 || u.got + b.length > u.size) return false;
    if (u.writer.error) { this.abortUpload(up as string); return false; }
    // Everything below happens before the first await, so the next piece sees the new offset
    u.hash.update(b);
    u.writer.add(b, u.got);
    u.got += b.length;
    u.at = Date.now();
    if (u.writer.queued < UPLOAD_QUEUE) return true;
    try { await u.writer.idle(); } catch { this.abortUpload(up as string); return false; }
    return true;
  }
  // The desktop does not hand the file over piece by piece through the page: the page gives the path of a file the person picked (taken from the
  // File itself in the preload, never typed by the page), and it is read here in big blocks, hashed and written as it goes, with no copy through
  // the renderer. Answers true when the whole file is in; false (and the upload is dropped) when not.
  async loadUpload(up: unknown, file: unknown): Promise<boolean> {
    const u = typeof up === 'string' ? this.uploads.get(up) : undefined;
    if (!u || u.loading || u.got !== 0 || typeof file !== 'string') return false;
    u.loading = true;
    const key = up as string;
    let fh: FileHandle | null = null;
    try {
      if ((await regularFileSize(file)) !== u.size) throw new Error('not the file that was picked');
      fh = await openForRead(file);
      // The next block is read while this one is hashed and queued for the disk
      await readBlocksAhead(fh, u.size, LOAD_BLOCK, async b => {
        if (this.uploads.get(key) !== u) throw new Error('dropped');
        if (u.writer.error) throw u.writer.error;
        u.hash.update(b);
        u.writer.add(b, u.got);
        u.got += b.length;
        u.at = Date.now();
        // The disk is let fall behind by a few blocks, no more
        if (u.writer.queued >= UPLOAD_QUEUE) await u.writer.idle();
      });
      return true;
    } catch {
      this.abortUpload(key);
      return false;
    } finally {
      u.loading = false;
      await fh?.close().catch(() => {});
    }
  }
  // Settings > Developer > File sharing: how each live link is doing (what the transport itself says: round trip, window, packets lost and sent again)
  linkStats(): GroupLinkStat[] {
    const out: GroupLinkStat[] = [];
    for (const g of this.live.values()) {
      for (const l of g.links.values()) {
        if (!l.ready || l.socket.destroyed) continue;
        const s = l.socket as unknown as Record<string, any>;
        const r = (s.rawStream ?? s._rawStream ?? {}) as Record<string, any>;
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
        out.push({
          group: g.rec.name, name: g.rec.people.members.find(m => m.key === l.key)?.name ?? l.key.slice(0, 8),
          host: String(r.remoteHost ?? ''), port: num(r.remotePort), mtu: num(r.mtu), rtt: num(r.rtt), cwnd: num(r.cwnd), inflight: num(r.inflight),
          retransmits: num(r.retransmits), timeouts: num(r.lifetimeRtoCount), recoveries: num(r.fastRecoveries),
          rx: num(s.rawBytesRead), tx: num(s.rawBytesWritten), queued: num(s.writableLength), sending: l.sending?.size ?? 0
        });
      }
    }
    return out;
  }
  // How much of an upload is in (for the progress bar while loadUpload runs); -1 when there is no such upload
  uploadProgress(up: unknown): number { const u = typeof up === 'string' ? this.uploads.get(up) : undefined; return u ? u.got : -1; }
  abortUpload(up: string): void {
    const u = this.uploads.get(up);
    if (!u) return;
    this.uploads.delete(up);
    void u.writer.close().then(() => { closeFd(u.fd); removeFile(u.path); });
  }
  async endUpload(up: unknown, text = '', re?: unknown): Promise<boolean> {
    const u = typeof up === 'string' ? this.uploads.get(up) : undefined;
    if (!u) return false;
    const id = u.id;
    this.uploads.delete(up as string);
    const drop = () => { closeFd(u.fd); removeFile(u.path); };
    const g = this.live.get(id);
    if (!g || u.got !== u.size) { void u.writer.close().then(drop); return false; }
    // The hash is already known (taken while the pieces came in); only the last writes are waited for
    let h: string;
    try { await u.writer.idle(); h = u.hash.digest('hex'); } catch { drop(); return false; }
    closeFd(u.fd);
    const gone = () => removeFile(u.path);
    if (this.live.get(id) !== g) { gone(); return false; }
    // The same file sent before is not kept twice
    if (this.o.store.hasFile(id, h)) gone();
    else if (!this.o.store.finishFile(id, u.path, h)) { gone(); return false; }
    return this.post(id, g, cleanGroupText(text), undefined, this.replyTo(id, re), { h, n: u.size, name: u.name, mime: u.mime });
  }

  private emitFile(d: Download, state: P2pGroupFileEvent['state'], error?: string): void {
    this.o.onFile?.({ id: d.id, h: d.h, state, got: d.got, total: d.total, ...(error && { error }) });
  }
  // Starts getting a file (or goes on with one that stopped, from where it was). False when no message here has it.
  getFile(id: string, h: unknown): boolean {
    const g = this.live.get(id);
    const k = cleanImgHash(h);
    const m = k ? this.o.store.fileOwner(id, k) : undefined;
    if (!g || !m?.file) return false;
    const key = `${id}:${k}`;
    if (this.o.store.hasFile(id, k)) { this.o.onFile?.({ id, h: k, state: 'done', got: m.file.n, total: m.file.n }); return true; }
    if (this.dls.has(key)) return true;
    // The last try is still putting its bytes on disk: this one starts when that is done
    const wait = this.closing.get(key);
    if (wait) { this.o.onFile?.({ id, h: k, state: 'asking', got: 0, total: m.file.n }); void wait.then(() => this.getFile(id, k)); return true; }
    if (!this.o.store.ensureFilesDir(id)) return false;
    const part = this.o.store.partPath(id, k)!;
    let got = this.o.store.partSize(id, k);
    if (got >= m.file.n) { removeFile(part); got = 0; }
    let fd: number;
    try { fd = openForPlaced(part); } catch { return false; }
    // The disk is told to go on at its own pace: when it falls far behind, the links of this download are paused until it has caught up
    const d: Download = { id, h: k, total: m.file.n, got, fd, writer: new PlacedWriter(fd, undefined, undefined, on => this.press(d, on)), hasher: new PrefixHasher(), paused: new Set(), plan: new RangePlan(m.file.n, got), srcs: new Map(), probing: null, tried: new Set(), last: 0, checking: false, retries: 0 };
    // What is on disk from before goes into the hash once, in the background, while the rest arrives
    d.hasher.catchUp(part, got);
    this.dls.set(key, d);
    this.emitFile(d, 'asking');
    this.feed(g, d, 'Nobody who has it is online right now.');
    return true;
  }
  // Gives every person who may send something to do: the author (or the first one linked) gets the file; the others, one after
  // another, take half of what is left of the biggest stretch, and are dropped again if they do not have the file. whyNot: said when
  // nobody is sending and nobody is left to ask.
  private feed(g: Live, d: Download, whyNot: string): void {
    if (this.dls.get(`${d.id}:${d.h}`) !== d || d.checking) return;
    const m = this.o.store.fileOwner(d.id, d.h);
    if (!m) return this.endDownload(d, 'failed', whyNot);
    const ready = [...g.links.values()].filter(l => l.ready && !l.socket.destroyed && !d.srcs.has(l) && !d.tried.has(l.key));
    // Those who already send, and finished their stretch, are idle too and come first
    ready.sort((a, b) => Number(b.key === m.author) - Number(a.key === m.author));
    for (const link of ready) {
      // One new person is tried at a time, so a member who does not have the file costs one restart of the others, not one each
      if (d.srcs.size && d.probing) break;
      const job = d.plan.next();
      if (!job) break;
      d.srcs.set(link, job.seg);
      if (d.srcs.size > 1) { d.probing = link; console.info(`[GroupFile] ${d.h.slice(0, 8)}: ${d.srcs.size} people send at once`); }
      if (job.victim) this.restartOf(d, job.victim);
      this.ask(d, link, job.seg);
    }
    if (d.srcs.size || d.wait) return;
    // Nobody to ask this moment. Someone whose link just dropped is dialed again, so the download waits for them
    const now = this.now();
    const back = g.rec.people.members.some(p => !d.tried.has(p.key) && now - (g.lost.get(p.key) ?? -Infinity) < RELINK_WAIT_MS);
    if (!back) return this.endDownload(d, 'failed', whyNot);
    d.wait = setTimeout(() => { d.wait = undefined; this.feed(g, d, whyNot); }, 1000);
  }
  private ask(d: Download, link: Link, seg: Seg): void {
    link.socket.write(frame(DOOR.fileWant, { h: d.h, off: seg.pos, end: seg.end }));
    this.emitFile(d, d.got > 0 ? 'loading' : 'asking');
  }
  // A stretch was cut: its sender goes on from where it is, to the new end (a new ask for a file that is being sent replaces the old one)
  private restartOf(d: Download, seg: Seg): void {
    for (const [link, s] of d.srcs) if (s === seg && !link.socket.destroyed) this.ask(d, link, seg);
  }
  // A person stopped sending (left, said no, failed): what they did not send goes back, and somebody else is asked
  // transient: the link broke (the person may be back through a new one in a moment), so they are not written off, and nothing fails yet
  private lostSource(g: Live, d: Download, link: Link, whyNot: string, transient = false): void {
    const seg = d.srcs.get(link);
    if (seg) { d.plan.release(seg); d.srcs.delete(link); }
    if (d.probing === link) d.probing = null;
    if (transient && d.retries < 6) {
      d.retries++;
      clearTimeout(d.wait);
      d.wait = setTimeout(() => { d.wait = undefined; this.feed(g, d, whyNot); }, 1500);
    } else d.tried.add(link.key);
    this.feed(g, d, whyNot);
  }
  private press(d: Download, on: boolean): void {
    if (on) for (const l of d.srcs.keys()) { if (!l.socket.destroyed) { l.socket.pause(); d.paused.add(l); } }
    else { for (const l of d.paused) if (!l.socket.destroyed) l.socket.resume(); d.paused.clear(); }
  }
  private endDownload(d: Download, state: 'done' | 'failed', error?: string): void {
    const key = `${d.id}:${d.h}`;
    this.dls.delete(key);
    clearTimeout(d.wait);
    // What is on disk is valid up to here, so a new try goes on from here whatever came after it (cut once everything queued is written)
    const prefix = d.plan.prefix(), fd = d.fd;
    d.fd = -1;
    if (fd >= 0) {
      const p: Promise<void> = d.writer.close().then(() => { if (state === 'failed') cutTo(fd, prefix); closeFd(fd); }).finally(() => { if (this.closing.get(key) === p) this.closing.delete(key); });
      this.closing.set(key, p);
    }
    this.press(d, false);
    if (state === 'failed') for (const l of d.srcs.keys()) if (!l.socket.destroyed) l.socket.write(frame(DOOR.fileNo, { h: d.h }));
    d.srcs.clear();
    this.emitFile(d, state, error);
  }
  // Stops a download: what came stays, and a new try goes on from it
  cancelFile(id: string, h: unknown): boolean {
    const k = cleanImgHash(h);
    const d = k ? this.dls.get(`${id}:${k}`) : undefined;
    if (!d) return false;
    this.endDownload(d, 'failed', 'Stopped.');
    return true;
  }

  private async onFileWant(g: Live, link: Link, payload: Uint8Array): Promise<void> {
    const body = decodeJson(payload);
    const h = cleanImgHash(body?.h), off = Number(body?.off ?? 0);
    const no = () => { if (!link.socket.destroyed) link.socket.write(frame(DOOR.fileNo, { h })); };
    const id = g.rec.id;
    const owner = h ? this.o.store.fileOwner(id, h) : undefined;
    const p = h ? this.o.store.filePath(id, h) : null;
    if (!h || !owner?.file || !p || !Number.isInteger(off) || off < 0 || off >= owner.file.n) return no();
    // What I sent is for whoever asks; what someone else sent, only while this device shares pictures and files
    if (owner.author !== this.selfKey && !(groupShare.on && groupShare.images)) return no();
    // Looked at without blocking the loop (a missing file answers null)
    const size = await fileSizeAsync(p);
    if (size == null || size !== owner.file.n) return no();
    // From off to end (a stretch of the file, when several people send at once); an older client that does not know `end` sends to the end of the file
    const end = body?.end === undefined ? size : Number(body.end);
    if (!Number.isInteger(end) || end <= off || end > size) return no();
    const sending = link.sending ?? (link.sending = new Map());
    // A new ask for a file that is being sent (they stopped it and went on): the old one stops, this one goes on from where they say
    const old = sending.get(h);
    if (old) old.stop = true;
    else if (sending.size >= MAX_SENDS) return;
    const st = { stop: false };
    sending.set(h, st);
    const hash = unhex(h);
    const sock = link.socket;
    const slab = new Slab();
    let fh: FileHandle | null = null;
    let ahead: Promise<{ bytesRead: number }> | null = null;
    try {
      fh = await openForRead(p);
      // Two blocks: the next one is read from disk while the last one is on its way, so the disk and the link work side by side
      const BLOCK = FILE_CHUNK * 32;
      const bufs = [Buffer.allocUnsafe(BLOCK), Buffer.allocUnsafe(BLOCK)];
      const readBlock = (at: number, b: Buffer) => fh!.read(b, 0, Math.min(b.length, end - at), at);
      let pos = off, flip = 0;
      ahead = readBlock(pos, bufs[0]);
      while (ahead && !st.stop && !sock.destroyed) {
        const { bytesRead } = await ahead;
        ahead = null;
        if (!bytesRead) break;
        const cur = bufs[flip], blockAt = pos;
        pos += bytesRead;
        flip ^= 1;
        if (pos < end) ahead = readBlock(pos, bufs[flip]);
        for (let at = 0; at < bytesRead && !st.stop && !sock.destroyed; at += FILE_CHUNK) {
          const n = Math.min(FILE_CHUNK, bytesRead - at);
          // One allocation and one copy of the data per frame
          const out = fileDataFrame(DOOR.fileData, hash, blockAt + at, size, cur, at, n, slab);
          sock.write(out);
          // The queue is let grow to SEND_HIGH so the link never runs dry; the wait is only for when it is that full
          if (sock.writableLength > SEND_HIGH) await waitForRoom(sock, () => st.stop);
        }
      }
    } catch { /* the file went away, or the link did */ }
    finally {
      if (sending.get(h) === st) sending.delete(h);
      await ahead?.catch(() => {});
      await fh?.close().catch(() => {});
    }
  }

  private onFileData(g: Live, link: Link, payload: Uint8Array): void {
    if (payload.length <= 48) return;
    const h = toHex(payload.subarray(0, 32));
    const d = this.dls.get(`${g.rec.id}:${h}`);
    const seg = d?.srcs.get(link);
    if (!d || !seg || d.checking) return;
    const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const off = v.getFloat64(32), total = v.getFloat64(40), chunk = payload.subarray(48);
    // The file the message names, in order within this person's stretch. What a stopped or cut send still had in flight is skipped.
    const r = total === d.total && off >= 0 && off + chunk.length <= total ? d.plan.accept(seg, off, chunk.length) : null;
    if (!r) return this.lostSource(g, d, link, 'The file did not arrive correctly.');
    if (r.take) {
      // Hashed as it passes (when it is in order) and written in the background; the bytes are not touched again after this
      const bytes = chunk.subarray(r.skip, r.skip + r.take), at = off + r.skip;
      d.hasher.feed(at, bytes);
      d.writer.add(bytes, at);
      if (d.writer.error) return this.endDownload(d, 'failed', 'Could not write the file.');
      d.got = d.plan.done;
      d.retries = 0;
      // This person has the file: the next one may be tried
      if (d.probing === link) { d.probing = null; this.feed(g, d, 'Nobody who has it is online right now.'); }
    }
    if (d.plan.complete) {
      d.checking = true;
      void this.finishDownload(g, d);
      return;
    }
    if (d.plan.finished(seg)) {
      // Their stretch is done: an old client that does not know about stretches goes on to the end of the file, so it is told to stop
      if (off + chunk.length > seg.end && !link.socket.destroyed) link.socket.write(frame(DOOR.fileNo, { h: d.h }));
      d.plan.finish(seg);
      d.srcs.delete(link);
      this.feed(g, d, 'Nobody who has it is online right now.');
    }
    const now = Date.now();
    if (this.dls.get(`${d.id}:${d.h}`) === d && now - d.last >= 250) { d.last = now; this.emitFile(d, 'loading'); }
  }
  private async finishDownload(g: Live, d: Download): Promise<void> {
    const part = this.o.store.partPath(d.id, d.h)!;
    let ok = false;
    try {
      // Everything queued reaches the disk, then the hash is finished: only what was not seen in order is read back, in big blocks
      await d.writer.idle();
      if (d.fd >= 0) { closeFd(d.fd); d.fd = -1; }
      ok = (await d.hasher.finish(part, d.total)) === d.h;
    } catch { /* unwritable or unreadable */ }
    if (this.dls.get(`${d.id}:${d.h}`) !== d) return;
    this.dls.delete(`${d.id}:${d.h}`);
    if (!ok || !this.o.store.finishFile(d.id, part, d.h)) {
      removeFile(part);
      d.got = 0;
      return this.emitFile(d, 'failed', 'The file arrived damaged. Try again.');
    }
    this.emitFile(d, 'done');
    const m = this.o.store.fileOwner(d.id, d.h);
    if (m) this.o.onChat(d.id, this.view(d.id, m));
    this.o.changed();
    void g;
  }
  private onFileNo(g: Live, link: Link, payload: Uint8Array): void {
    const h = cleanImgHash(decodeJson(payload)?.h);
    if (!h) return;
    // To the one sending: stop
    const s = link.sending?.get(h);
    if (s) s.stop = true;
    // To the one asking: not here; what they were to send goes to the others, and somebody else is asked
    const d = this.dls.get(`${g.rec.id}:${h}`);
    if (d && d.srcs.has(link)) this.lostSource(g, d, link, 'Nobody who is online has this file.');
  }

  // Where a file held here is, and how big (for saving it or showing it)
  fileInfo(id: string, h: unknown): { path: string; name: string; n: number; mime: string } | null {
    const k = cleanImgHash(h);
    const m = k && this.live.has(id) ? this.o.store.fileOwner(id, k) : undefined;
    const p = m?.file && this.o.store.hasFile(id, k) ? this.o.store.filePath(id, k) : null;
    return m?.file && p ? { path: p, name: m.file.name, n: m.file.n, mime: m.file.mime } : null;
  }
  // A piece of a file held here (the phone has no folder to save into, and a small file is shown from its bytes)
  async readFile(id: string, h: unknown, off: unknown, len: unknown): Promise<Uint8Array | null> {
    const info = this.fileInfo(id, h);
    const o = Number(off), n = Number(len);
    if (!info || !Number.isInteger(o) || o < 0 || o >= info.n || !Number.isInteger(n) || n < 1) return null;
    const fh = await openForRead(info.path).catch(() => null);
    if (!fh) return null;
    try {
      const buf = Buffer.allocUnsafe(Math.min(n, 1024 * 1024, info.n - o));
      const { bytesRead } = await fh.read(buf, 0, buf.length, o);
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    } finally { await fh.close().catch(() => {}); }
  }

  // The bytes of a picture held here, for the page
  image(id: string, h: unknown): Uint8Array | null {
    const k = cleanImgHash(h);
    return k && this.live.has(id) ? this.o.store.img(id, k) : null;
  }

  messages(id: string): P2pGroupMessage[] {
    const g = this.live.get(id);
    return g ? this.o.store.messages(id).filter(m => this.shows(g.st, m)).map(m => this.view(id, m)) : [];
  }

  private view(id: string, m: GroupMsg): P2pGroupMessage { return viewOf(this.o, m, this.selfKey, id); }

  read(id: string): void {
    const g = this.live.get(id);
    if (!g) return;
    const last = this.o.store.messages(id).at(-1)?.at ?? 0;
    if (last <= g.rec.readAt) return;
    g.rec.readAt = last;
    void this.o.store.save();
    this.o.changed();
  }

  // ─── State for the page ─────────────────────────────────────────────────────

  snapshot(): P2pSavedGroup[] {
    const mineCall = this.o.calls.groupCall();
    return [...this.o.store.groups.values()].map(rec => {
      const g = this.live.get(rec.id);
      const msgs = this.o.store.messages(rec.id);
      const remote = g ? this.remoteCall(g) : null;
      const inMine = mineCall?.groupId === rec.id ? mineCall : null;
      return describe(rec, msgs, this.selfKey, {
        online: key => !!g?.links.get(key)?.ready || !!g?.away.has(key),
        friendOf: key => this.o.friendOfCallKey(key),
        friendName: f => this.o.friendName(f),
        friends: this.o.friends?.(),
        call: inMine
          ? { callId: inMine.callId, name: inMine.name, admin: inMine.admin, size: inMine.size, mine: true, ...(inMine.ch && { ch: inMine.ch }), ...(inMine.since !== undefined ? { since: inMine.since } : g && this.startOf(g, inMine.callId)) }
          : remote ? { callId: remote.callId, name: remote.name, admin: remote.relayKey, size: remote.size, mine: false, ...(remote.ch && { ch: remote.ch }), ...this.startOf(g!, remote.callId) } : null,
        calls: [
          ...(inMine ? [{ callId: inMine.callId, name: inMine.name, admin: inMine.admin, size: inMine.size, mine: true, ...(inMine.ch && { ch: inMine.ch }), ...(inMine.since !== undefined ? { since: inMine.since } : g && this.startOf(g, inMine.callId)) }] : []),
          ...(g ? this.remoteCalls(g).filter(c => c.callId !== inMine?.callId).map(c => ({ callId: c.callId, name: c.name, admin: c.relayKey, size: c.size, mine: false, ...(this.chOf(g, c.ch) && { ch: this.chOf(g, c.ch) }), ...this.startOf(g, c.callId) })) : [])
        ]
      });
    });
  }
}

interface Extras { online(key: string): boolean; friendOf(key: string): string | undefined; friendName(friend: string): string; call: P2pSavedGroup['call']; calls?: P2pSavedGroup['calls']; friends?: FriendLine[] }

export interface FriendLine { key: string; name: string; status: string; callKey?: string }

// A friend's call key is learned when they come online (their hello), so right after an update, or for a friend who has not been online
// since, a member is not yet known as one. Until it is, the member who goes by exactly the name of one friend, when no other member and no other
// friend does, is shown as that friend. This is only a label for the page (nothing is saved, nothing is trusted): the friend's own hello
// replaces it as soon as they are online.
export function guessFriends(friends: FriendLine[], members: { key: string; name: string }[], known: (key: string) => string | undefined): Map<string, string> {
  const norm = (n: string) => n.trim().toLowerCase();
  const out = new Map<string, string>();
  const taken = new Set(members.map(m => known(m.key)).filter((f): f is string => !!f));
  for (const f of friends) {
    if (f.status !== 'friend' || f.callKey || taken.has(f.key) || !norm(f.name)) continue;
    if (friends.filter(o => o.status === 'friend' && norm(o.name) === norm(f.name)).length !== 1) continue;
    const named = members.filter(m => !known(m.key) && norm(m.name) === norm(f.name));
    if (named.length === 1) out.set(named[0].key, f.key);
  }
  return out;
}

// The rules of a group worked out from its entries, once for each list held (a list is replaced when it changes)
const folded = new WeakMap<readonly RoleEntry[], { owner: string; st: RolesState }>();
function foldCached(list: readonly RoleEntry[], owner: string): RolesState {
  const hit = folded.get(list);
  if (hit && hit.owner === owner) return hit.st;
  const st = foldRoles(list, owner);
  folded.set(list, { owner, st });
  return st;
}

function describe(rec: GroupRecord, msgs: GroupMsg[], selfKey: string, x: Extras): P2pSavedGroup {
  const guessed = x.friends ? guessFriends(x.friends, rec.people.members.filter(m => m.key !== selfKey), x.friendOf) : new Map<string, string>();
  const st = foldCached(rec.roles ?? [], rec.owner ?? '');
  return {
    roles: rolesView(st, selfKey),
    id: rec.id,
    name: rec.name,
    createdAt: rec.createdAt,
    members: rec.people.members.map(m => {
      const friend = m.key === selfKey ? undefined : x.friendOf(m.key) ?? guessed.get(m.key);
      return { key: m.key, name: friend ? x.friendName(friend) : m.name, ...(friend && { friend }), online: m.key === selfKey || x.online(m.key), self: m.key === selfKey };
    }).sort((a, b) => Number(b.self) - Number(a.self) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    call: x.call,
    calls: x.calls ?? [],
    // What is written in a private channel I may not see is not counted
    unread: msgs.filter(m => m.author !== selfKey && !m.vote && m.at > rec.readAt && mayEnterChannel(st, selfKey, m.ch || HOME_TEXT)).length,
    lastAt: [...msgs].reverse().find(m => !m.vote)?.at ?? 0
  };
}

// The groups before the network is joined: kept ones are shown, with nobody online
export const idleGroups = (store: GroupStore, selfKey: string, friendOf: (callKey: string) => string | undefined = () => undefined, friendName: (friend: string) => string = () => '', friends?: FriendLine[]): P2pSavedGroup[] =>
  [...store.groups.values()].map(rec => describe(rec, store.messages(rec.id), selfKey, { online: () => false, friendOf, friendName, friends, call: null }));

export const idleMessages = (store: GroupStore, id: string, selfKey: string): P2pGroupMessage[] => {
  const rec = store.groups.get(id);
  const st = foldCached(rec?.roles ?? [], rec?.owner ?? '');
  return store.messages(id).filter(m => mayEnterChannel(st, selfKey, m.ch || HOME_TEXT)).map(m => ({ id: m.id, author: m.author, name: m.name, text: m.text, at: m.at, mine: m.author === selfKey, ...(m.ch ? { ch: m.ch } : {}), ...(m.edited ? { edited: m.edited } : {}), ...(m.re ? { re: m.re } : {}), ...(m.poll && { poll: m.poll }), ...(m.vote && { vote: m.vote }), ...(m.img && { img: { ...m.img, have: store.hasImg(id, m.img.h) } }), ...(m.file && { file: { ...m.file, have: store.hasFile(id, m.file.h) } }) }));
};

// Deleting a message of mine while the network is not joined (the groups are only read from disk): it can not be signed or sent now, so it is
// removed from this device only (its tag has no signature, and nobody is told)
export function idleDelete(store: GroupStore, id: string, msgId: string, selfKey: string): boolean {
  const held = store.get(id, cleanMsgId(msgId));
  return !!held && held.author === selfKey && store.discard(id, held.id);
}

// Clearing a chat while the network is not joined: the same, from disk
export const idleClear = (store: GroupStore, id: string): boolean => { if (!store.groups.has(id)) return false; store.discardAll(id); return true; };

// The id of a member's vote in a poll: made from the group, the poll and the voter, so a member has one vote per poll and a new vote is an edit of it
export const voteId = (groupId: string, pollId: string, author: string): string =>
  createHash('sha256').update(`libertad/group/vote/v1\n${groupId}\n${pollId}\n${author}`).digest('hex').slice(0, 16);

function viewOf(o: HubOptions, m: GroupMsg, selfKey: string, groupId?: string): P2pGroupMessage {
  const friend = m.author === selfKey ? undefined : o.friendOfCallKey(m.author);
  return {
    id: m.id, author: m.author, name: friend ? o.friendName(friend) : m.name, text: m.text, at: m.at, mine: m.author === selfKey,
    ...(m.ch ? { ch: m.ch } : {}),
    ...(m.edited ? { edited: m.edited } : {}),
    ...(m.re ? { re: m.re } : {}),
    ...(m.poll && { poll: m.poll }),
    ...(m.vote && { vote: m.vote }),
    ...(m.img && { img: { ...m.img, have: groupId ? o.store.hasImg(groupId, m.img.h) : false } }),
    ...(m.file && { file: { ...m.file, have: groupId ? o.store.hasFile(groupId, m.file.h) : false } })
  };
}
