// Group calls over HyperDHT, with no server of any kind (see the serverless guarantee in the spec). This file holds the logic and
// takes the DHT as a parameter, so it is tested on a local test network (test/group.test.ts); p2p-core.ts hooks it to the friend
// network and p2p.ts / mobile/nodejs/src/p2p.ts wire it to Electron and to the phone.
//
// Step 4 of the plan adds the relays: who carries the media. The admin relays first (always, for the call they created); an elected
// member (the best-connected one, by caps the members report) relays instead when that is clearly better, the standby takes over
// within about a second when the relay disappears, and big rooms get 2 or 3 cascaded relays. The election itself is in
// src/core/group-relay.ts (pure, simulated and unit tested). What does not change: every member keeps its one link to the admin for
// the roster and the keys (the "control link"; a few frames a minute), the relays carry audio and nothing else, and no relay holds a
// key. Never a server: when nobody is fit to relay, the call steps down a ladder and, at the bottom, limits the room or ends.
//
// Step 3 of the plan adds the keys. The call is an MLS group (electron/group-mls.ts): every member holds the same secret for an epoch, and
// each audio frame is sealed with a key of the sender's own (electron/group-frames.ts), so the relay forwards what it can not read. The
// relay also orders the MLS messages (commits), which it can not read or forge either. Nothing is ever sent unsealed: a frame has no
// plain form any more, and until a member has the keys of the call their audio is dropped, not sent.
//
// Step 2 of the plan adds the media path (below): audio goes member -> relay -> members, and the relay forwards only the loudest few
// speakers. It never decodes or mixes.
//
// Step 1 of the plan: connecting, invites and the signed roster. The call's admin is also its relay, always, for the call they
// created: they listen on the call key before anyone is invited, so there is something to dial. Members dial the admin's call key
// with their own call key; the relay admits only keys it invited, checks a proof that only the invitee can make, and publishes the
// member list ("roster") signed with its own key. Nothing here uses wall-clock time: freshness is the roster's version number and
// local timers alone.
//
// This file may import nothing network-related but the DHT handle it is given (test/group.test.ts checks it).
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign, timingSafeEqual, verify } from 'node:crypto';
import type { Dht, DhtServer, DhtSocket } from './p2p-core.ts';
import { probeLink } from '../src/core/dht-net.ts';
import { P2P, MAX_SIGNAL, encodeJson, type P2pGroupCall, type P2pGroupEndReason, type P2pGroupInvite } from '../src/core/p2p-wire.ts';
import {
  GROUP, MAX_GROUP, AUDIO_FLAG, AUDIO_HEADER, AUDIO_TAG, MAX_GROUP_OPUS, MAX_MLS_BODY, MLS_KIND, PROBE, ActiveSet, FrameReader, decodeJson, cleanCallKey, encodeGroupFrame, encodeGroupJson, cleanMemberName, cleanMusicName, toHex, unhex,
  parseInvite, parseReply, parseHello, parseGrant, type GroupGrant, parseRoster, rosterBytes, decodeGroupAudio, groupAudioPayload, levelByte, encodeMls, decodeMls, parseAttach, parseFull, encodePing, decodePing,
  encodeProbeData, encodeProbeEnd, encodeProbeResult, groupSigPayload, decodeGroupSig, type GroupRoster, type MlsFrame, type GroupAttach, type AttachRole
} from '../src/core/group-wire.ts';
import {
  ASSUMED_UP_KBPS, LISTENER_KBPS, MAX_RELAYS, MigrationGate, acceptAssign, assignBytes, capacityOf, dialsPeer, effectiveUp, makeRouter, parseAssign, parseCaps, planRelays, relaySet, slotsOf,
  type Caps, type GroupAssign, type Member, type Plan, type Router
} from '../src/core/group-relay.ts';
import { GroupMls, IdentityMismatch, MlsRefused, mlsAvailable, MEDIA_EXPORTER_LABEL, type CommitPolicy, type PendingCommit } from './group-mls.ts';
import { FrameKeys, chachaAvailable } from './group-frames.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const mac = (key: Uint8Array, ...parts: Uint8Array[]): Uint8Array => new Uint8Array(createHmac('sha256', key).update(Buffer.concat(parts)).digest());
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && timingSafeEqual(a, b);

// ─── Signatures ───────────────────────────────────────────────────────────────
// The call key is an Ed25519 key pair (HyperDHT's, secretKey = seed followed by the public key), so node:crypto signs and verifies
// with it directly once the raw bytes are wrapped in the standard key containers.
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');

export function signBytes(secretKey: Uint8Array, message: Uint8Array): string {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8, secretKey.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  return sign(null, message, key).toString('hex');
}

export function verifyBytes(publicKeyHex: string, message: Uint8Array, signatureHex: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(publicKeyHex, 'hex')]), format: 'der', type: 'spki' });
    return verify(null, message, key, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

// ─── What it needs of the friend network ──────────────────────────────────────

export interface GroupHost {
  selfKey: string;
  selfName(): string;
  // A friend whose hello has arrived: connected, and a Libertad client
  online(friend: string): boolean;
  // The call key a friend told us in their hello, and the friend who told us a call key
  friendCallKey(friend: string): string | undefined;
  friendOfCallKey(callKey: string): string | undefined;
  friendName(friend: string): string;
  // A whole frame to a friend over the friend link; false when there is no link
  sendFriend(friend: string, frame: Uint8Array): boolean;
  // A one-to-one call is on, or ringing
  inCall(): boolean;
  // The state changed: the page is told
  changed(): void;
  // One Opus packet of a member (by roster number) arrived for me to play
  // music: the frame is the member's music, not their voice
  audio?(id: number, frame: number, last: boolean, opus: Uint8Array, music?: boolean, fx?: boolean): void;
  // A setup message for something a member shares (screen, camera, Watch Together) arrived from this member (by roster number)
  signal?(id: number, channel: number, packet: Uint8Array): void;
  // Saved groups (electron/group-hub.ts). groupInfo: a group I am in, as the admin of a call of it hands it to a new member. granted: the admin of
  // a call I am in has given me the group (it is saved here from now on). joined: a person came into a call of the group, so the group knows them.
  groupInfo?(groupId: string): { name: string; secret: Uint8Array; members: { key: string; name: string }[]; owner?: string } | undefined;
  granted?(grant: GroupGrant): void;
  joined?(groupId: string, key: string, name: string): void;
  // The host of a call of a saved group is gone (it left, or dropped out): the people still in it, who pass the call on among themselves.
  // staying: I am still in the old call (it limps on without its host).
  handover?(h: { groupId: string; callId: string; name: string; successors: string[]; staying: boolean; channel?: string; since?: number }): void;
  // One line for libertad.log: what the relay machinery did (a relay link found silent, a failover, a new assignment) and, every 5 s, how
  // the call's audio is going. Without it nothing is written.
  log?(line: string): void;
}

// The secret of one call of a saved group: anyone who holds the group's secret can make it, so any member can work out the token of any other
// (and so ring them and let them in), where in a call between friends only the admin can
export const groupCallSecret = (groupSecret: Uint8Array, callId: string): Uint8Array => mac(groupSecret, new TextEncoder().encode(`libertad/group/call/v1\n${callId}`));

export interface GroupOptions {
  dht: Dht;
  keyPair: { publicKey: Uint8Array; secretKey: Uint8Array };
  host: GroupHost;
  // How long an invite rings, how long a lost link may be mended before the person counts as gone, and how long a person
  // who accepted has to get through to the relay (tests make them short)
  ringMs?: number;
  graceMs?: number;
  joinMs?: number;
  // The Opus bitrate the speed limit on a sender is figured from (kbit/s); a sender may use 1.5 times it. A monotonic clock in
  // milliseconds (tests drive it).
  audioKbps?: number;
  now?: () => number;
  // The seed of my MLS signature key (mlsSignSeed in p2p-core.ts: derived from the identity, never the Noise key). Without it the seed
  // is derived from the call key, which is as private but is not what the plan names.
  mlsSeed?: Uint8Array;
  // How long a member waits for the admin to remove someone from the keys before the member with the lowest call key does it (10 s)
  fallbackMs?: number;
  // How long a commit of mine may wait to be confirmed by the relay (5 s)
  commitMs?: number;
  // What this device is and allows (Step 4): see setDevice. The desktop starts with relaying on, the phone with it off.
  device?: Partial<DeviceFacts>;
  // Timers of the relay machinery (tests make them short)
  tune?: Partial<GroupTune>;
}

// What the page (or the host) tells this node about the device, for the relay decision. relayForOthers and relayMaxUploadKbps are the
// two settings shared with the swarm; metered, battery and charging come from src/lib/relay-eligibility.ts. upKbps, when given, is
// used instead of measuring (the page may know better; tests use it). busy: this device is forwarding a swarm stream or sharing its
// screen, so no upload probe runs.
export interface DeviceFacts {
  relayForOthers: boolean; relayMaxUploadKbps: number; metered: boolean; batteryPct: number; charging: boolean; cpu: number; busy: boolean; upKbps?: number;
}
export const defaultDevice = (): DeviceFacts => ({ relayForOthers: false, relayMaxUploadKbps: 0, metered: false, batteryPct: -1, charging: false, cpu: 0.5, busy: false });

export interface GroupTune {
  capsMs: number;          // how often a member reports its caps and looks at its links (10 s)
  beatMs: number;          // ping interval on relay links (250 ms)
  deadMs: number;          // silence on a relay link after which the relay counts as dead (1500 ms: six missed beats; was 750, which a loss burst or a busy moment of this process was enough to pass)
  planMs: number;          // how often the admin looks at the election (1 s)
  migrateMs: number;       // how long a better relay has to stay 30% better before the call moves (10 s)
  probeEveryMs: number;    // at most one upload probe in this time (5 min)
  probeMs: number;         // how long a probe burst lasts (1 s)
  attachMs: number;        // how long the answer of a relay over a link that is open may take (1.5 s)
  dialMs: number;          // how long a first connection to a relay may take, the hole punch through the routers included (4.5 s)
  testEveryMs: number;     // how long a reach test of a candidate holds (30 s)
}
const defaultTune = (): GroupTune => ({ capsMs: 10000, beatMs: 250, deadMs: 1500, planMs: 1000, migrateMs: 10000, probeEveryMs: 300000, probeMs: 1000, attachMs: 1500, dialMs: 4500, testEveryMs: 30000 });

// A listener whose stream holds more than this is skipped (about 300 ms at three speakers); the member's own upload is allowed a little more.
// These were 2048 and 4096 (about 100 ms): the stream is reliable, so a short stall of the line (a Wi-Fi retry, a lost packet being sent again)
// fills the queue for a moment and every packet made meanwhile was thrown away for good, which is heard as a gap of 10 to 30 ms or more. A packet that
// waits is only late, and the player's buffer (src/lib/audio/playback.worklet.ts) takes lateness in; one that is skipped is gone.
const LISTENER_QUEUE = 6144;
const UPLOAD_QUEUE = 8192;
// The bitrate the voice settings go up to (kbit/s): what one sender may use is counted from at least this, whatever the room is told
const MAX_AUDIO_KBPS = 128;
// Music is sent at a higher rate than a voice; its allowance at the relay is kept apart from the voice's (the key is the sender's number plus this)
const MAX_MUSIC_KBPS = 192;
const MUSIC_BUCKET = 0x10000;
// The same for the sound effects (a stream of their own)
const FX_BUCKET = 0x20000;
// A talk burst that pauses this long in the middle gets a silence keepalive, so listeners do not take it for gone
const KEEPALIVE_AFTER_MS = 400;

export interface GroupAudioStats {
  sent: number;            // packets I made (my own voice)
  relayed: number;         // packets taken in by the relay from members that were then looked at
  forwarded: number;       // packets written to a listener
  received: number;        // packets handed to the page
  spoofed: number;         // dropped: the sender number is not the one of the link
  rateLimited: number;     // dropped: a sender over its allowance
  notActive: number;       // dropped: not among the loudest
  deafSkipped: number;     // not sent to a listener who is deafened
  queueSkipped: number;    // not sent to a listener whose stream was backed up
  malformed: number;
  // Step 3: the keys and the sealing of frames
  opened: number;          // frames whose tag was good
  tampered: number;        // dropped: the tag did not fit (a changed header or body, or the wrong key)
  replayed: number;        // dropped: a packet number seen already, or too far behind its sender's newest
  held: number;            // kept for up to a second: sealed in an epoch I do not have yet
  stale: number;           // dropped: sealed in an epoch that is over, or one that did not arrive in time
  unkeyed: number;         // my own packets dropped because I do not hold the keys of the call yet
  epochs: number;          // epochs of the call I have been through
  refused: number;         // MLS messages turned down
  // Step 4: the relays
  peerForwarded: number;   // packets a relay passed to another relay
  peerReceived: number;    // packets a relay took from another relay
  attachFull: number;      // attaches turned away because the relay was at 70% of its capacity
  failovers: number;       // times my relay stopped answering and I moved to another
  promotions: number;      // times I took over as relay
  migrations: number;      // times the admin moved the call to a better relay
  probes: number;          // upload probes I ran
  bytesOut: number;        // bytes of audio a relay wrote to listeners and to other relays (what its upload is made of)
}

interface Link {
  socket: DhtSocket;
  key: string;                 // the other side's call key
  reader: FrameReader;
  id: number;                  // the member's number, once their hello (or attach) was accepted (relay side)
  hello: boolean;
  left: boolean;               // they said goodbye: the close that follows is not a loss
  timer?: ReturnType<typeof setTimeout>;
  grace?: ReturnType<typeof setTimeout>;
  // Step 4. kind: a link I accepted that has said nothing yet ('pending'), a member's control link to the admin ('control'), a link
  // that attached to me as a relay ('attach'), or a link I dialed ('out'). role: what it attached as. media: this link is sent the
  // room's audio. heard: when anything last arrived on it (liveness). rtt: smoothed round trip of the pings on it.
  kind: 'pending' | 'control' | 'attach' | 'out';
  role?: AttachRole;
  media?: boolean;
  heard: number;
  rtt?: number;
  pingAt?: number;
  pingSeq?: number;
  probe?: { bytes: number; first: number; last: number };
  dead?: boolean;
}

interface Invitee { friend: string; callKey: string; name: string; state: P2pGroupInvite['state']; timer?: ReturnType<typeof setTimeout> }
interface Mute { muted: boolean; deafened: boolean }

interface Session {
  callId: string;
  name: string;
  role: 'admin' | 'member';
  state: P2pGroupCall['state'];
  admin: string;               // the admin's call key: what rosters are verified against
  relay: string;               // the call key being dialed (the admin's, in this version)
  roster: GroupRoster | null;  // the newest verified roster
  muted: Map<number, Mute>;
  // What each member plays as music (the name of the song); a member who plays none has no entry
  music: Map<number, string>;
  // Admin only
  secret?: Uint8Array;
  server?: DhtServer;
  admitted: Set<string>;       // the call keys the firewall lets in
  members: Map<string, { id: number; name: string }>;
  nextId: number;
  v: number;
  links: Map<string, Link>;
  invitees: Map<string, Invitee>;
  // Media: my own packet counter, the relay's choice of speakers and each sender's allowance, and the keepalive of a paused burst
  seq: number;
  active: ActiveSet;
  buckets: Map<number, { tokens: number; at: number }>;
  burst?: { frame: number; at: number; timer: ReturnType<typeof setInterval> };
  // The keys (Step 3). mls is my side of the call's MLS group; known is every call key that was in a roster of this call (what the
  // library may accept as a credential); keys are the media keys of the epoch I am in and of the one before it.
  mls?: GroupMls;
  known: Set<string>;
  keys: { cur?: FrameKeys; prev?: FrameKeys; prevUntil: number };
  held: { payload: Uint8Array; at: number }[];     // frames sealed in an epoch I do not have yet
  work: Promise<void>;                             // the MLS work of this call, one thing at a time
  warnings: Set<string>;                           // call keys whose credential was not the key of their link
  // Relay: the commits in the order the call took them, the welcome each new member may still need, and the key package each used
  log: { seq: number; commit: Uint8Array }[];
  logSeq: number;
  welcomes: Map<string, { seq: number; bytes: Uint8Array }>;
  kpHash: Map<string, string>;
  // Member: the last commit applied, my own commit while it waits for the relay, whether I told this link where I stand, and the
  // timer that lets the member with the lowest call key take someone out of the keys when the admin does not
  applied: number;
  catchUp: boolean;            // catching up with the group: credentials are taken on the group's word (see newMls)
  catchTimer?: ReturnType<typeof setTimeout>;
  mine?: { pending: PendingCommit; timer: ReturnType<typeof setTimeout> };
  syncLink?: Link;
  fallback?: ReturnType<typeof setTimeout>;
  // The saved group this call belongs to
  // channel: the voice channel of the group this call is in (absent: the group's own Call)
  group?: { id: string; channel?: string };
  // When a saved group's call started, by my own clock (Date.now, which the page counts from). Unknown to a member until the admin says.
  since?: number;
  // Member: what the leaving admin handed me before it named me its successor
  takeover?: { secret: Uint8Array; nextId: number; v: number; logSeq: number; members: { key: string; id: number; name: string }[] };
  // Member only. reply: how my answer goes back when the ring did not come over a friend link (a door of the group)
  reply?: (accept: boolean, busy: boolean) => void;
  inviter?: string;            // the friend code of whoever invited me
  token?: string;
  link?: Link;
  dialing?: boolean;
  closing?: boolean;
  ringTimer?: ReturnType<typeof setTimeout>;
  joinTimer?: ReturnType<typeof setTimeout>;
  lostTimer?: ReturnType<typeof setTimeout>;
  // Step 4. assign: the newest verified assignment. The admin keeps the caps every member reported and the last election. A member that
  // is willing to relay has its own call server (serving). rlinks: links that attached to me as a relay; peers: the other relays of a
  // cascade; media: my link to the relay that carries my audio when that is not the control link (viaControl: it is); standby: my idle
  // link to the standby. local: the loudest of my own senders (what crosses to other relays).
  assign: GroupAssign | null;
  caps: Map<string, { caps: Caps; at: number }>;
  plan?: Plan;
  gate: MigrationGate;
  cap: number;
  deadRelays: Map<string, number>;         // relays that did not answer, and when (forgotten after a while)
  serving?: DhtServer;
  allowed: Set<string>;                    // call keys a member's own server lets in (the roster)
  rlinks: Map<string, Link>;
  peers: Map<string, Link>;
  peering: Set<string>;
  local: ActiveSet;
  router?: Router;
  media?: Link;
  viaControl: boolean;
  standby?: Link;
  standbyDialing?: string;
  attaching: boolean;
  topo?: string;                           // the last topology the page was told about
  claims: Map<string, number>;
  started: number;
  upKbps: number;                          // the measured upload (0 = not measured)
  probedAt: number;                        // when the last upload probe ran (-1 = never)
  probing: boolean;
  tested: Map<string, number>;
  reach: Set<string>;
  fail: Set<string>;
  rtt: Map<string, number>;
  adminGone: boolean;
  pingSeq: number;
  beatAt?: number;                         // when the last beat ran (a beat that runs late means this process was held up)
  noMediaSince?: number;                   // since when nothing carries my audio (I am not a relay myself)
  summaryAt?: number;
  lagMax?: number;                         // the latest a beat has run since the last summary (ms past its time): this process was held up that long
  summaryPrev?: Record<string, number>;
  audioAt: number;                         // when audio last moved through me (the probe waits for quiet)
  beatTimer?: ReturnType<typeof setInterval>;
  capsTimer?: ReturnType<typeof setInterval>;
  planTimer?: ReturnType<typeof setInterval>;
  planSoon?: ReturnType<typeof setTimeout>;
  redials: number;
  recovering: boolean;
  claimWait?: (ok: boolean) => void;
  probeWait?: (kbps: number) => void;
  startingServe?: boolean;
  testing?: boolean;
}

// Until the upload of the admin has been measured, a room takes this many (about what 1 Mbps carries: see ASSUMED_UP_KBPS)
const INITIAL_CAP = Math.max(2, capacityOf(ASSUMED_UP_KBPS));
const HELLO_MS = 5000;
// Frames for an epoch I do not have yet wait this long, and no more than this many; the epoch before stays this long after a commit;
// the relay remembers this many commits; a member catching up is trusted with credentials for at most this long
const HOLD_MS = 1000;
const MAX_HELD = 64;
const PREV_EPOCH_MS = 2000;
const MAX_LOG = 2048;
const CATCH_UP_MS = 10000;
// How long a relay that did not answer is left alone by the election and by the places a member looks first. It used to be 30 s, and
// every member that had lost the relay for a moment (a loss burst, a busy moment of the relay's computer) then refused to go back to
// it for 30 s, which is what the room heard as 20 to 30 s of silence for everyone. Short, and never the only way: a relay that is the
// only one left is still tried (see attachBest and recover), and a relay that answers is forgiven at once.
const DEAD_MS = 8000;
// A member with no relay at all for this long forgets who it gave up on and tries them all again
const NO_RELAY_MS = 2000;
// How often the call's audio is summed up in libertad.log
const SUMMARY_MS = 5000;
const unref = (t: ReturnType<typeof setTimeout>) => { t.unref?.(); return t; };
const sleep = (ms: number) => new Promise<void>(r => unref(setTimeout(r, ms)));

// How long a call waits for its announcement on the network before it goes on (the announcement itself is not cancelled)
const LISTEN_WAIT_MS = 10_000;

export class GroupCalls {
  private o: GroupOptions;
  private s: Session | null = null;
  private starting = false;
  private closing: Promise<void> = Promise.resolve();
  private mine: Mute = { muted: false, deafened: false };
  // The song I play as music now ('' when none): told to the call, and again to a call I join while it plays
  private myMusic = '';
  // Muted or deafened by someone with the power to (a role of the group): I can not undo it myself; it ends with the call or when they lift it
  private forced: Mute = { muted: false, deafened: false };
  lastEnd: { callId: string; name: string; reason: P2pGroupEndReason } | null = null;
  readonly callKey: string;
  private keyable: Promise<boolean> | null = null;
  private stats: GroupAudioStats = { sent: 0, relayed: 0, forwarded: 0, received: 0, spoofed: 0, rateLimited: 0, notActive: 0, deafSkipped: 0, queueSkipped: 0, malformed: 0, opened: 0, tampered: 0, replayed: 0, held: 0, stale: 0, unkeyed: 0, epochs: 0, refused: 0, peerForwarded: 0, peerReceived: 0, attachFull: 0, failovers: 0, promotions: 0, migrations: 0, probes: 0, bytesOut: 0 };
  private dev: DeviceFacts;
  private tune: GroupTune;

  constructor(o: GroupOptions) {
    this.o = o;
    this.callKey = hex(o.keyPair.publicKey);
    this.dev = { ...defaultDevice(), ...o.device };
    this.tune = { ...defaultTune(), ...o.tune };
  }

  private get host() { return this.o.host; }
  private get graceMs() { return this.o.graceMs ?? 5000; }
  private get joinMs() { return this.o.joinMs ?? 20000; }
  private get ringMs() { return this.o.ringMs ?? 45000; }
  private get fallbackMs() { return this.o.fallbackMs ?? 10000; }
  private get commitMs() { return this.o.commitMs ?? 5000; }
  private now(): number { return this.o.now ? this.o.now() : performance.now(); }
  audioStats(): GroupAudioStats { return { ...this.stats }; }

  // What this device spends on carrying the room's audio for others now, kbit/s (the page takes it off the budget of the swarm: relay duty
  // for a call comes first). Measured over the time since it was last asked, at least a second, so asking often does not jitter it.
  private load = { at: 0, bytes: 0, kbps: 0 };
  loadKbps(): number {
    const now = this.now(), l = this.load;
    if (!l.at) { l.at = now; l.bytes = this.stats.bytesOut; return 0; }
    if (now - l.at >= 1000) {
      l.kbps = Math.round((this.stats.bytesOut - l.bytes) * 8 / (now - l.at));
      l.at = now; l.bytes = this.stats.bytesOut;
    }
    // Not relaying (or nobody speaks): the number from before is not kept
    return this.s && this.relaying(this.s) ? l.kbps : 0;
  }

  // In a group call, or ringing for one: one call at a time
  busy(): boolean { return !!this.s || this.starting; }

  // ─── Admin: starting the call and inviting ──────────────────────────────────

  // The network changed (see p2p-core): every link of the call is held to a shorter silence for a moment, so that a dead one closes and
  // is dialed again (or its relay replaced) within seconds
  // The servers of the call (the one people join through, and the one this member relays with) tell the network where they are again
  refreshServers(): void {
    const s = this.s;
    if (!s) return;
    for (const x of [s.server, s.serving]) { try { x?.refresh?.(); } catch { /* closing */ } }
  }

  probeLinks(): void {
    const s = this.s;
    if (!s) return;
    for (const l of [s.link, s.media, s.standby, ...s.links.values(), ...s.rlinks.values(), ...s.peers.values()]) probeLink(l?.socket);
  }

  // Starts a call and invites friends. The call server is up before the first invite goes out, so the relay is reachable by the
  // time anyone rings. False when there is nobody to invite (a friend who is offline, or has not greeted yet, cannot be).
  async create(friendKeys: string[], label = '', group?: { id: string; secret: Uint8Array; name: string; channel?: string; since?: number }): Promise<boolean> {
    if (this.busy() || this.host.inCall()) return false;
    const targets = this.targets(friendKeys, new Set(), INITIAL_CAP - 1);
    // A call of a saved group needs nobody on the friend list: the group's own people are rung through its doors
    if (!targets.length && !group) return false;
    // A saved group's call id starts with the time it was made (6 bytes of milliseconds, then random): of two calls in one channel the lower id
    // wins, so everyone picks the same one and a call that was already on beats a new one (electron/group-hub.ts, converge)
    const callId = group ? Date.now().toString(16).padStart(12, '0') + toHex(randomBytes(10)) : toHex(randomBytes(16));
    this.starting = true;
    const s: Session = {
      callId, name: cleanMemberName(label) || group?.name || `${this.host.selfName()}'s call`, role: 'admin', state: 'active',
      admin: this.callKey, relay: this.callKey, roster: null, muted: new Map(), music: new Map(), secret: group ? groupCallSecret(group.secret, callId) : new Uint8Array(randomBytes(32)),
      ...(group && { group: { id: group.id, ...(group.channel && { channel: group.channel }) }, since: group.since ?? Date.now() }),
      admitted: new Set(), members: new Map([[this.callKey, { id: 0, name: this.host.selfName() }]]), nextId: 1, v: 0, links: new Map(), invitees: new Map(), seq: 0, active: new ActiveSet(), buckets: new Map(),
      ...this.keyState(), ...this.relayState(), known: new Set([this.callKey])
    };
    try {
      // The server of a call I just ended is still closing for a moment, and a second one on the same key pair cannot listen until it has
      await this.closing;
      // No keys, no call: this runtime has to be able to make them, and a call is never started without
      if (!(await this.canKey())) throw new Error('no keys');
      s.mls = this.newMls(s);
      await s.mls.createGroup(unhex(s.callId));
      await this.newEpoch(s);
      s.server = this.o.dht.createServer({ firewall: pk => !(s.group || s.admitted.has(hex(pk))) }, socket => this.onLink(s, socket));
      // listen() announces the server on the network and only answers when that is done, which on a slow or blocked network takes very
      // long or never. Waiting for it for ever left "starting" set, so every later call and every ring said "busy" until the app was
      // restarted. A failure still ends the start; a slow announcement carries on in the background.
      const listening = s.server.listen(this.o.keyPair);
      listening.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([listening, new Promise<void>(r => { timer = setTimeout(r, LISTEN_WAIT_MS); })]); } finally { clearTimeout(timer); }
    } catch {
      await s.server?.close().catch(() => {});
      this.wipe(s);
      this.starting = false;
      return false;
    }
    this.starting = false;
    this.lastEnd = null;
    this.s = s;
    if (this.mine.muted || this.mine.deafened) s.muted.set(0, { ...this.mine });
    this.publish(s);
    // The admin relays first. The first assignment says so; the election may change it once members have reported.
    s.started = this.now();
    s.assign = this.signAssign(s, { epoch: 1, primary: this.callKey, standby: '', cascade: [], cands: [this.callKey], rung: 3, cap: INITIAL_CAP });
    this.startTimers(s);
    for (const t of targets) this.ring(s, t.friend, t.callKey);
    this.host.changed();
    return true;
  }

  // More people into the running call; how many were invited
  invite(friendKeys: string[]): number {
    const s = this.s;
    if (s?.role !== 'admin') return 0;
    const skip = new Set([...s.members.keys()]);
    for (const inv of s.invitees.values()) if (inv.state === 'ringing' || inv.state === 'joining') skip.add(inv.callKey);
    const targets = this.targets(friendKeys, skip, MAX_GROUP).slice(0, Math.max(0, Math.min(MAX_GROUP, s.cap) - s.members.size - this.pending(s)));
    for (const t of targets) this.ring(s, t.friend, t.callKey);
    if (targets.length) this.host.changed();
    return targets.length;
  }

  private pending = (s: Session) => [...s.invitees.values()].filter(i => i.state === 'ringing' || i.state === 'joining').length;

  private targets(friendKeys: string[], skip: Set<string>, limit: number): { friend: string; callKey: string }[] {
    const out: { friend: string; callKey: string }[] = [];
    for (const friend of new Set(friendKeys)) {
      const callKey = this.host.friendCallKey(friend);
      if (!callKey || skip.has(callKey) || !this.host.online(friend) || out.length >= limit) continue;
      out.push({ friend, callKey });
    }
    return out;
  }

  // Rings one friend: their call key is let through the firewall, and the invite goes over the friend link
  private ring(s: Session, friend: string, callKey: string): void {
    clearTimeout(s.invitees.get(friend)?.timer);
    s.admitted.add(callKey);
    s.known.add(callKey);
    const inv: Invitee = { friend, callKey, name: this.host.friendName(friend), state: 'ringing' };
    s.invitees.set(friend, inv);
    const token = mac(s.secret!, unhex(s.callId), unhex(callKey));
    const sent = this.host.sendFriend(friend, encodeJson(P2P.gcallInvite, { callId: s.callId, name: s.name, relayKey: this.callKey, from: this.host.selfKey, token: hex(token), ...(s.group && { groupId: s.group.id }) }));
    if (!sent) return this.settle(s, inv, 'offline');
    inv.timer = unref(setTimeout(() => {
      if (inv.state !== 'ringing') return;
      this.host.sendFriend(friend, encodeJson(P2P.gcallInvite, { callId: s.callId, cancel: true }));
      this.settle(s, inv, 'unanswered');
      this.host.changed();
    }, this.ringMs));
  }

  // An invite reached its end without the person joining: they are no longer waited for, and their key is no longer let in
  private settle(s: Session, inv: Invitee, state: Invitee['state']): void {
    clearTimeout(inv.timer);
    inv.state = state;
    if (!s.members.has(inv.callKey)) s.admitted.delete(inv.callKey);
  }

  // The answer to an invite, over the friend link
  onReply(from: string, payload: Uint8Array): void {
    const s = this.s;
    const r = parseReply(payload);
    if (s?.role !== 'admin' || !r || r.callId !== s.callId) return;
    const inv = s.invitees.get(from);
    if (!inv || inv.state !== 'ringing') return;
    clearTimeout(inv.timer);
    if (!r.accept) this.settle(s, inv, r.busy ? 'busy' : 'declined');
    else {
      inv.state = 'joining';
      // They have this long to get through to the relay
      inv.timer = unref(setTimeout(() => { if (inv.state === 'joining') { this.settle(s, inv, 'failed'); this.host.changed(); } }, this.joinMs));
    }
    this.host.changed();
  }

  // ─── Admin: the relay ───────────────────────────────────────────────────────

  private onLink(s: Session, socket: DhtSocket): void {
    socket.on('error', () => {});
    const key = hex(socket.remotePublicKey);
    // The firewall let this key in; it may have been taken out since
    if (this.s !== s || !this.mayLink(s, key)) { socket.destroy(); return; }
    const link: Link = { socket, key, reader: new FrameReader(), id: -1, hello: false, left: false, kind: 'pending', heard: this.now() };
    // A link that does not say hello (or attach) soon is not a member
    link.timer = unref(setTimeout(() => { if (!link.hello) socket.destroy(); }, HELLO_MS));
    socket.on('data', (chunk: Buffer) => {
      link.heard = this.now();
      const frames = link.reader.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      if (!frames) return void socket.destroy();
      for (const f of frames) {
        if (socket.destroyed || this.s !== s) return;
        this.onRelayFrame(s, link, f.type, f.payload);
      }
    });
    socket.on('close', () => link.kind === 'attach' ? this.onAttachClose(s, link) : this.onLinkClose(s, link));
  }

  // Who may open a link to me: the admin lets in the call keys it invited; a member that relays lets in the call's roster
  private mayLink(s: Session, key: string): boolean {
    return s.role === 'admin' ? !!s.group || s.admitted.has(key) : s.allowed.has(key) && key !== this.callKey;
  }

  private onRelayFrame(s: Session, link: Link, type: number, payload: Uint8Array): void {
    // Until the first frame (hello on a control link, attach on any other) is accepted nothing else is read
    if (link.kind === 'pending') {
      if (type === GROUP.hello && s.role === 'admin') this.onHello(s, link, payload);
      else if (type === GROUP.attach) this.onAttach(s, link, payload);
      return;
    }
    // What control links and attached links have in common: liveness, the probe, a change of role, audio, state, assignments
    switch (type) {
      case GROUP.ping: { const q = decodePing(payload); if (q !== null && !link.socket.destroyed) link.socket.write(encodePing(GROUP.pong, q)); return; }
      case GROUP.pong: this.onPong(link, payload); return;
      case GROUP.probe: this.onProbe(s, link, payload); return;
      case GROUP.attach: { const a = parseAttach(payload); if (a && a.callId === s.callId) this.attachRequest(s, link, a); return; }
      case GROUP.assign: this.onAssignFrame(s, link, payload); return;
      case GROUP.audio: if (link.role === 'peer') this.onPeerAudio(s, link, payload); else this.onRelayAudio(s, link, payload); return;
      case GROUP.state: {
        const st = decodeJson(payload);
        const mute = { muted: st?.muted === true, deafened: st?.deafened === true };
        s.muted.set(link.id, mute);
        if (s.role === 'admin') this.broadcast(s, encodeGroupJson(GROUP.state, { id: link.id, ...mute }), link);
        this.host.changed();
        return;
      }
      case GROUP.music: {
        // The song a member plays: kept per member, and told to the others by the admin (it is separate from mute and deafen)
        const name = cleanMusicName(decodeJson(payload)?.name);
        if (name) s.music.set(link.id, name); else s.music.delete(link.id);
        if (s.role === 'admin') this.broadcast(s, encodeGroupJson(GROUP.music, { id: link.id, name }), link);
        this.host.changed();
        return;
      }
      case GROUP.leave:
        if (link.kind === 'attach') { link.left = true; link.socket.end(); }
        else { link.left = true; this.removeMember(s, link.key, false); }
        return;
    }
    if (link.kind !== 'control') return;
    switch (type) {
      case GROUP.sig: this.onRelaySignal(s, link, payload); return;
      case GROUP.caps: {
        const c = parseCaps(decodeJson(payload));
        if (c) { s.caps.set(link.key, { caps: c, at: this.now() }); this.schedulePlan(s); }
        return;
      }
      case GROUP.mls: {
        const m = decodeMls(payload);
        if (!m) { this.stats.malformed++; break; }
        this.job(s, () => this.onRelayMls(s, link, m));
        break;
      }
    }
  }

  private onHello(s: Session, link: Link, payload: Uint8Array): void {
    const h = parseHello(payload);
    if (!h || h.callId !== s.callId) return void link.socket.destroy();
    // The proof only the invitee can make: it needs the token, which is made from a secret only the admin has
    const token = mac(s.secret!, unhex(s.callId), unhex(link.key));
    if (!same(mac(token, unhex(this.callKey), unhex(link.key)), unhex(h.proof))) return void link.socket.destroy();
    const old = s.links.get(link.key);
    // The same identity on a second device while the first is connected: refused. A link that was lost and comes back in time is not.
    if (old && old !== link && !old.grace) return void link.socket.destroy();
    let member = s.members.get(link.key);
    const fresh = !member;
    if (!member) {
      // The room is as big as the relays can carry (rung 3: what the admin's upload supports). Whoever does not fit is told so.
      // Whether the room still fits is asked with the joiner counted in (their caps came with the hello: they may be the relay that
      // makes room for themselves and the others)
      const joiner = parseCaps(h.caps);
      const members: Member[] = [...[...s.members.keys()].map(k => ({ key: k, caps: s.caps.get(k)?.caps ?? null })), { key: link.key, caps: joiner }];
      const would = planRelays({ admin: this.callKey, members, dead: s.deadRelays.keys() });
      if (s.members.size >= MAX_GROUP || would.rung === 4 || s.members.size + 1 > would.cap) return this.refuse(link, 'full', Math.min(would.cap, s.cap));
      if (joiner) s.caps.set(link.key, { caps: joiner, at: this.now() });
      const friend = this.host.friendOfCallKey(link.key);
      member = { id: s.nextId++, name: h.name || (friend ? this.host.friendName(friend) : '') || link.key.slice(0, 8) };
      s.members.set(link.key, member);
      // In a call of a saved group the proof is the proof of holding the group, so whoever made it is a member of the group
      if (s.group) { s.known.add(link.key); s.admitted.add(link.key); }
    }
    if (old?.grace) { clearTimeout(old.grace); old.left = true; old.socket.destroy(); }
    clearTimeout(link.timer);
    link.hello = true;
    link.kind = 'control';
    link.id = member.id;
    s.links.set(link.key, link);
    // They have arrived: the invite is done
    for (const [friend, inv] of s.invitees) if (inv.callKey === link.key) { clearTimeout(inv.timer); s.invitees.delete(friend); }
    // This link carries the room's audio while I am a relay with a free slot; otherwise the member is told to attach to another relay
    link.media = this.relaying(s) && this.mediaCount(s) < this.slotsHere(s);
    if (fresh) this.publish(s);
    else link.socket.write(encodeGroupJson(GROUP.roster, s.roster));
    // A call of a saved group: the person who got in has the group from now on (this is how a friend who accepted a call comes to have it)
    if (s.group) {
      const info = this.host.groupInfo?.(s.group.id);
      if (info) link.socket.write(encodeGroupJson(GROUP.grant, { groupId: s.group.id, name: info.name, secret: hex(info.secret), members: info.members, ...(info.owner && { owner: info.owner }), ...(s.since !== undefined && { age: Math.max(0, Date.now() - s.since) }) }));
      this.host.joined?.(s.group.id, link.key, member.name);
    }
    if (s.assign) link.socket.write(encodeGroupJson(GROUP.assign, s.assign));
    for (const [id, mute] of s.muted) link.socket.write(encodeGroupJson(GROUP.state, { id, ...mute }));
    for (const [id, name] of s.music) link.socket.write(encodeGroupJson(GROUP.music, { id, name }));
    if (!link.media && this.relaying(s)) { this.stats.attachFull++; link.socket.write(encodeGroupJson(GROUP.attachFull, { reason: 'room', cap: s.cap })); }
    this.schedulePlan(s);
    this.host.changed();
  }

  // The join is refused: a plain reason first, then the link closes
  private refuse(link: Link, reason: 'full' | 'norelay', cap: number): void {
    if (!link.socket.destroyed) { link.socket.write(encodeGroupJson(GROUP.attachFull, { reason, cap })); link.socket.end(); }
    unref(setTimeout(() => link.socket.destroy(), 1000));
  }

  private onLinkClose(s: Session, link: Link): void {
    clearTimeout(link.timer);
    if (link.hello && !link.left) this.note(s, `link from ${this.short(link.key)} closed (${link.kind}${link.role ? '/' + link.role : ''})`);
    if (s.links.get(link.key) !== link || link.left || this.s !== s) return;
    // Lost: a quick return with the same proof is allowed; after the grace the person has left
    link.grace = unref(setTimeout(() => { if (s.links.get(link.key) === link) this.removeMember(s, link.key, false); }, this.graceMs));
  }

  // Signs and sends a new roster to every member
  private publish(s: Session, also?: Link, ended = false): Uint8Array {
    s.v++;
    const unsigned = {
      callId: s.callId, v: s.v, admin: this.callKey, ended,
      members: ended ? [] : [...s.members].map(([key, m]) => ({ id: m.id, key, name: m.name })).sort((a, b) => a.id - b.id)
    };
    s.roster = { ...unsigned, sig: signBytes(this.o.keyPair.secretKey, rosterBytes(unsigned)) };
    const frame = encodeGroupJson(GROUP.roster, s.roster);
    this.broadcast(s, frame);
    if (also && !also.socket.destroyed) also.socket.write(frame);
    return frame;
  }

  private broadcast(s: Session, frame: Uint8Array, except?: Link): void {
    for (const l of s.links.values()) if (l.hello && l !== except && !l.socket.destroyed) l.socket.write(frame);
  }

  // A member left, was lost, or was kicked. A kicked member gets the roster without them, which is how they learn of it.
  private removeMember(s: Session, key: string, kicked: boolean): void {
    const m = s.members.get(key);
    if (this.s !== s || !m || key === this.callKey) return;
    const link = s.links.get(key);
    s.members.delete(key);
    s.links.delete(key);
    s.admitted.delete(key);
    s.muted.delete(m.id);
    s.active.forget(m.id);
    s.buckets.delete(m.id);
    s.welcomes.delete(key);
    s.kpHash.delete(key);
    s.caps.delete(key);
    for (const r of ['member', 'standby', 'peer']) { const rl = s.rlinks.get(`${key}/${r}`); if (rl) { rl.left = true; rl.socket.destroy(); s.rlinks.delete(`${key}/${r}`); } }
    s.peers.delete(key);
    this.publish(s, kicked ? link : undefined);
    this.schedulePlan(s);
    // The roster is the truth about who is in; the keys follow it: a new epoch that the person is not part of
    this.job(s, () => this.relayRemove(s, key));
    if (link) {
      link.left = true;
      clearTimeout(link.grace);
      link.socket.end();
      unref(setTimeout(() => link.socket.destroy(), 1500));
    }
    this.host.changed();
  }

  // Admin: remove a member (the admin has number 0 and can not be removed)
  kick(id: number): boolean {
    const s = this.s;
    if (s?.role !== 'admin' || id === s.members.get(this.callKey)?.id) return false;
    const entry = [...s.members].find(([, m]) => m.id === id);
    if (!entry) return false;
    this.removeMember(s, entry[0], true);
    return true;
  }

  // ─── Passing the call on ────────────────────────────────────────────────────
  // The call is the same call afterwards: the same roster numbers, the same keys, the same people. What moves is the admin's part:
  // the signature on rosters and assignments, the server people join through, the secret that tokens are made from, the election of relays.
  // The leaving admin tells the heir what only it held (takeover), then every member, signed by itself (handoff).

  private handoffBytes = (callId: string, admin: string, v: number) => new TextEncoder().encode(`libertad/group/handoff/v1\n${callId}\n${admin}\n${v}`);

  private handoff(s: Session): boolean {
    if (s.role !== 'admin' || s.state !== 'active' || !s.mls || !s.secret) return false;
    const live = [...s.links.values()].filter(l => l.hello && l.kind === 'control' && !l.socket.destroyed && !l.grace && s.mls!.leafIndexOf(l.key) !== undefined);
    if (!live.length) return false;
    // The standby relay is the natural heir (it has the media); otherwise whoever has been in the call longest
    const heir = live.find(l => l.key === s.assign?.standby) ?? live.sort((a, b) => a.id - b.id)[0];
    const members = [...s.members].map(([key, m]) => ({ key, id: m.id, name: m.name }));
    heir.socket.write(encodeGroupJson(GROUP.takeover, { callId: s.callId, secret: hex(s.secret), nextId: s.nextId, v: s.v, logSeq: s.logSeq, members }));
    const sig = signBytes(this.o.keyPair.secretKey, this.handoffBytes(s.callId, heir.key, s.v));
    this.broadcast(s, encodeGroupJson(GROUP.handoff, { callId: s.callId, admin: heir.key, v: s.v, sig }));
    for (const inv of s.invitees.values()) {
      clearTimeout(inv.timer);
      if (inv.state === 'ringing' || inv.state === 'joining') this.host.sendFriend(inv.friend, encodeJson(P2P.gcallInvite, { callId: s.callId, cancel: true }));
    }
    for (const l of s.links.values()) { clearTimeout(l.grace); l.left = true; l.socket.end(); }
    for (const l of s.rlinks.values()) { l.left = true; l.socket.end(); }
    const server = s.server;
    const links = [...s.links.values()];
    this.closing = this.closing.then(async () => {
      await sleep(600);
      for (const l of links) l.socket.destroy();
      await server?.close().catch(() => {});
    });
    this.finish(s, 'left');
    return true;
  }

  // Member: what the leaving admin handed me. Only from it, over my control link; used when it names me.
  private onTakeover(s: Session, link: Link, payload: Uint8Array): void {
    const o = decodeJson(payload);
    if (link !== s.link || link.key !== s.admin || o?.callId !== s.callId || typeof o.secret !== 'string' || !/^[0-9a-f]{64}$/.test(o.secret) || !Array.isArray(o.members)) return;
    const members: { key: string; id: number; name: string }[] = [];
    for (const m of o.members) {
      const key = cleanCallKey(m?.key);
      if (key && Number.isInteger(m.id) && m.id >= 0 && typeof m.name === 'string' && members.length < MAX_GROUP) members.push({ key, id: m.id, name: m.name.slice(0, 64) });
    }
    const nextId = Number(o.nextId), v = Number(o.v), logSeq = Number(o.logSeq);
    if (!members.some(m => m.key === this.callKey) || ![nextId, v, logSeq].every(n => Number.isInteger(n) && n >= 0)) return;
    s.takeover = { secret: unhex(o.secret), nextId, v, logSeq, members };
  }

  // Member: the admin says who is admin from now on. Believed when the admin itself signed it, over my control link.
  private onHandoff(s: Session, link: Link, payload: Uint8Array): void {
    const o = decodeJson(payload);
    const admin = cleanCallKey(o?.admin);
    if (link !== s.link || link.key !== s.admin || o?.callId !== s.callId || !admin || typeof o.sig !== 'string' || !Number.isInteger(Number(o.v))) return;
    if (!verifyBytes(s.admin, this.handoffBytes(s.callId, admin, Number(o.v)), o.sig)) return;
    if (s.roster && !s.roster.members.some(m => m.key === admin)) return;
    if (admin === this.callKey && !s.takeover) return;
    const old = s.admin;
    s.link = undefined;
    s.syncLink = undefined;
    clearTimeout(s.lostTimer); s.lostTimer = undefined;
    link.left = true;
    link.socket.destroy();
    s.known.add(admin);
    this.markDead(s, old, 120000);
    if (admin === this.callKey) return this.becomeAdmin(s, old);
    s.admin = admin;
    s.relay = admin;
    s.adminGone = false;
    s.viaControl = false;
    s.redials = 0;
    s.dialing = false;
    this.dial(s);
    this.host.changed();
  }

  // Member -> admin: this is the same session with the admin's parts added
  private becomeAdmin(s: Session, old: string): void {
    const t = s.takeover!;
    s.takeover = undefined;
    for (const l of [s.media, s.standby]) if (l) { l.left = true; l.socket.destroy(); }
    s.media = s.standby = undefined;
    clearTimeout(s.fallback); s.fallback = undefined;
    s.role = 'admin';
    s.admin = this.callKey;
    s.relay = this.callKey;
    s.adminGone = false;
    s.viaControl = true;
    s.secret = t.secret;
    s.members = new Map(t.members.filter(m => m.key !== old).map(m => [m.key, { id: m.id, name: m.name }]));
    s.nextId = t.nextId;
    s.v = t.v;
    s.admitted = new Set(s.members.keys());
    s.links = new Map();
    s.invitees = new Map();
    s.logSeq = Math.max(t.logSeq, s.applied);
    s.log = []; s.welcomes = new Map(); s.kpHash = new Map();
    s.caps = new Map();
    // The server people join through: the one I already have as a relay, or a new one
    if (s.serving) { s.server = s.serving; s.serving = undefined; }
    else {
      const server = this.o.dht.createServer({ firewall: pk => !this.mayLink(s, hex(pk)) }, socket => this.onLink(s, socket));
      s.server = server;
      server.listen(this.o.keyPair).catch(() => {});
    }
    s.muted.delete(t.members.find(m => m.key === old)?.id ?? -1);
    this.publish(s);
    s.assign = this.signAssign(s, { epoch: (s.assign?.epoch ?? 0) + 1, primary: this.callKey, standby: '', cascade: [], cands: [this.callKey], rung: 3, cap: s.cap });
    if (!s.planTimer) s.planTimer = unref(setInterval(() => this.runPlan(s), this.tune.planMs));
    // The keys follow the roster: the old admin is taken out
    this.job(s, () => this.relayRemove(s, old));
    this.schedulePlan(s);
    this.host.changed();
  }

  // Admin: the call is over for everyone
  end(reason: P2pGroupEndReason = 'ended'): boolean {
    const s = this.s;
    if (s?.role !== 'admin') return false;
    this.publish(s, undefined, true);
    for (const inv of s.invitees.values()) {
      clearTimeout(inv.timer);
      if (inv.state === 'ringing' || inv.state === 'joining') this.host.sendFriend(inv.friend, encodeJson(P2P.gcallInvite, { callId: s.callId, cancel: true }));
    }
    for (const l of s.links.values()) { clearTimeout(l.grace); l.left = true; l.socket.end(); }
    for (const l of s.rlinks.values()) { l.left = true; l.socket.end(); }
    // The server stays up a moment so that the last roster is on its way before the links are cut
    const server = s.server;
    const links = [...s.links.values()];
    this.closing = this.closing.then(async () => {
      await sleep(600);
      for (const l of links) l.socket.destroy();
      await server?.close().catch(() => {});
    });
    this.finish(s, reason);
    return true;
  }

  // ─── Member: answering and joining ──────────────────────────────────────────

  // An invite over the friend link (or the admin taking one back)
  onInvite(from: string, payload: Uint8Array): void {
    const msg = parseInvite(payload);
    if (!msg) return;
    const s = this.s;
    if (msg.cancel) {
      if (s?.role === 'member' && s.callId === msg.callId && s.inviter === from && s.state !== 'active') this.finish(s, s.state === 'ringing' ? 'unanswered' : 'ended');
      return;
    }
    // The relay to dial is the admin's call key, which the admin told us in their friend hello: both have to agree
    if (msg.from !== from || this.host.friendCallKey(from) !== msg.relayKey) return;
    if (this.busy() || this.host.inCall()) {
      this.host.sendFriend(from, encodeJson(P2P.gcallReply, { callId: msg.callId, accept: false, busy: true }));
      return;
    }
    const m: Session = {
      callId: msg.callId, name: msg.name || 'Group call', role: 'member', state: 'ringing', admin: msg.relayKey, relay: msg.relayKey, roster: null,
      muted: new Map(), music: new Map(), admitted: new Set(), members: new Map(), nextId: 0, v: 0, links: new Map(), invitees: new Map(), seq: 0, active: new ActiveSet(), buckets: new Map(), inviter: from, token: msg.token, ...(msg.groupId && { group: { id: msg.groupId } }),
      ...this.keyState(), ...this.relayState(), known: new Set([msg.relayKey, this.callKey])
    };
    m.catchUp = true;
    m.catchTimer = unref(setTimeout(() => { m.catchUp = false; }, CATCH_UP_MS * 6));
    m.mls = this.newMls(m);
    this.lastEnd = null;
    this.s = m;
    m.ringTimer = unref(setTimeout(() => { if (this.s === m && m.state === 'ringing') this.finish(m, 'unanswered'); }, this.ringMs));
    this.host.changed();
  }

  // A ring that came through a door of a saved group (electron/group-hub.ts): the same as an invite, with the token made from the group's secret and the
  // answer sent back through the door. 'busy' when I am in a call or in one already ringing.
  ringIn(group: { id: string; secret: Uint8Array }, ring: { callId: string; name: string; relayKey: string; ch?: string }, reply: (accept: boolean, busy: boolean) => void): 'ringing' | 'busy' {
    if (this.busy() || this.host.inCall()) return 'busy';
    const token = hex(mac(groupCallSecret(group.secret, ring.callId), unhex(ring.callId), unhex(this.callKey)));
    const m: Session = {
      callId: ring.callId, name: ring.name || 'Group call', role: 'member', state: 'ringing', admin: ring.relayKey, relay: ring.relayKey, roster: null,
      muted: new Map(), music: new Map(), admitted: new Set(), members: new Map(), nextId: 0, v: 0, links: new Map(), invitees: new Map(), seq: 0, active: new ActiveSet(), buckets: new Map(), token,
      group: { id: group.id, ...(ring.ch && { channel: ring.ch }) }, reply,
      ...this.keyState(), ...this.relayState(), known: new Set([ring.relayKey, this.callKey])
    };
    m.catchUp = true;
    m.catchTimer = unref(setTimeout(() => { m.catchUp = false; }, CATCH_UP_MS * 6));
    m.mls = this.newMls(m);
    this.lastEnd = null;
    this.s = m;
    m.ringTimer = unref(setTimeout(() => { if (this.s === m && m.state === 'ringing') this.finish(m, 'unanswered'); }, this.ringMs));
    this.host.changed();
    return 'ringing';
  }

  // The ringer took the ring back
  cancelRing(callId: string): void {
    const s = this.s;
    if (s?.role === 'member' && s.reply && s.callId === callId && s.state === 'ringing') this.finish(s, 'unanswered');
  }

  // The call of a saved group that I am in (or joining), for the group's people to be told that it is on
  groupCall(): { groupId: string; callId: string; name: string; admin: string; size: number; ch?: string; since?: number } | null {
    const s = this.s;
    if (!s?.group || s.state === 'ringing') return null;
    return { groupId: s.group.id, callId: s.callId, name: s.name, admin: s.admin, size: Math.max(1, s.roster?.members.length ?? s.members.size), ...(s.group.channel && { ch: s.group.channel }), ...(s.since !== undefined && { since: s.since }) };
  }
  // The call of a saved group that is ringing me
  ringingGroup(): string | null { return this.s?.group && this.s.state === 'ringing' ? this.s.group.id : null; }
  // Which call of a saved group is ringing me
  ringingCall(): { groupId: string; callId: string; ch?: string } | null {
    const s = this.s;
    return s?.group && s.state === 'ringing' ? { groupId: s.group.id, callId: s.callId, ...(s.group.channel && { ch: s.group.channel }) } : null;
  }

  // Leaves the call of a saved group that I am in (or joining) and goes into another one of the same group. As admin mine ends and is not
  // passed on, since its people go to the other one too. A moderator's mute or deafen stays.
  switchTo(group: { id: string; secret: Uint8Array }, ring: { callId: string; name: string; relayKey: string; ch?: string }): boolean {
    const s = this.s;
    if (!s || s.group?.id !== group.id || s.state === 'ringing' || s.callId === ring.callId) return false;
    const forced = { ...this.forced };
    if (s.role === 'admin') this.end();
    else {
      if (s.link && !s.link.socket.destroyed) s.link.socket.write(encodeGroupFrame(GROUP.leave));
      this.finish(s, 'left');
    }
    if (this.ringIn(group, ring, () => {}) !== 'ringing') return false;
    this.forced = forced;
    return this.accept();
  }

  accept(): boolean {
    const s = this.s;
    if (s?.role !== 'member' || s.state !== 'ringing') return false;
    if (s.reply) s.reply(true, false);
    else if (!this.host.sendFriend(s.inviter!, encodeJson(P2P.gcallReply, { callId: s.callId, accept: true, busy: false }))) return false;
    clearTimeout(s.ringTimer);
    s.state = 'joining';
    // Whoever cannot get through in time is told so: there is no server to fall back to
    s.joinTimer = unref(setTimeout(() => { if (s.state === 'joining') this.finish(s, 'unreachable'); }, this.joinMs));
    this.host.changed();
    this.dial(s);
    return true;
  }

  decline(): void {
    const s = this.s;
    if (s?.role !== 'member' || s.state !== 'ringing') return;
    if (s.reply) s.reply(false, false);
    else this.host.sendFriend(s.inviter!, encodeJson(P2P.gcallReply, { callId: s.callId, accept: false, busy: false }));
    this.finish(s, 'declined');
  }

  // Dials the relay with my call key. A try that fails is tried again until the call is joined or the time is up.
  private dial(s: Session): void {
    if (this.s !== s || s.dialing || s.closing || s.link) return;
    s.dialing = true;
    let socket: DhtSocket;
    try { socket = this.o.dht.connect(unhex(s.relay), { keyPair: this.o.keyPair }); } catch { s.dialing = false; return this.redial(s); }
    let why = '';
    socket.on('error', e => { why = (e as { code?: string })?.code || (e as Error)?.message || 'error'; });
    let opened = false;
    socket.once('open', () => {
      opened = true;
      s.dialing = false;
      s.redials = 0;
      if (this.s !== s || s.closing) return void socket.destroy();
      this.attachToRelay(s, socket);
    });
    socket.once('close', () => {
      if (opened) return;
      s.dialing = false;
      // Said in libertad.log (the first try and every fifth): why a join does not get through (the call server not found, or no way through the router)
      if (s.redials % 5 === 0) { try { this.o.host.log?.(`${s.role} dial: could not reach the call at ${this.short(s.relay)} (try ${s.redials + 1}): ${why || 'closed'} | bootstrapped ${this.o.dht.bootstrapped} | firewalled ${this.o.dht.firewalled} | randomized ${this.o.dht.randomized}`); } catch { /* the log must not stop a call */ } }
      this.redial(s);
    });
  }

  private redial(s: Session): void {
    // A relay that is gone for good is not hammered: the wait grows to 5 s
    if (this.s === s && !s.closing) unref(setTimeout(() => this.dial(s), Math.min(5000, 300 * 2 ** Math.min(s.redials++, 4))));
  }

  private attachToRelay(s: Session, socket: DhtSocket): void {
    const link: Link = { socket, key: s.relay, reader: new FrameReader(), id: -1, hello: true, left: false, kind: 'out', role: 'member', heard: this.now() };
    s.link = link;
    socket.on('data', (chunk: Buffer) => {
      link.heard = this.now();
      const frames = link.reader.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      if (!frames) return void socket.destroy();
      for (const f of frames) {
        if (socket.destroyed || this.s !== s || s.link !== link) return;
        this.onMemberFrame(s, link, f.type, f.payload);
      }
    });
    socket.on('close', () => {
      if (s.link !== link) return;
      s.link = undefined;
      if (this.s !== s || s.closing) return;
      const carried = s.viaControl;
      this.note(s, `control link to the admin closed${carried ? ' (it carried my audio)' : ''}`);
      // The room's audio was coming over this link: move to another relay at once (the standby is already linked)
      if (carried && s.state === 'active') { s.viaControl = false; this.failover(s, s.relay); }
      // A joined call gets the grace to mend the link, unless a relay other than the admin still carries it; a call not joined yet is
      // still within its own time limit
      if (s.state === 'active' && !s.lostTimer) s.lostTimer = unref(setTimeout(() => { s.lostTimer = undefined; this.controlLost(s); }, this.graceMs));
      this.redial(s);
    });
    const proof = mac(unhex(s.token!), unhex(s.relay), unhex(this.callKey));
    socket.write(encodeGroupJson(GROUP.hello, { callId: s.callId, name: this.host.selfName(), proof: hex(proof), caps: { ...this.ownCaps(s), relay: this.canServe(), uptime_s: 0 } }));
  }

  // The control link is gone and has not come back: the call goes on if a relay still carries it, else it is lost
  private controlLost(s: Session): void {
    if (this.s !== s || s.closing || s.link) return;
    if (this.mediaKey(s) || this.relaying(s)) {
      const first = !s.adminGone;
      s.adminGone = true;
      this.host.changed();
      if (first) this.handOver(s, true);
      return;
    }
    if (s.recovering || s.attaching) { s.lostTimer = unref(setTimeout(() => { s.lostTimer = undefined; this.controlLost(s); }, this.graceMs)); return; }
    this.finish(s, 'lost');
  }

  // A frame on a link I dialed: the control link, my media link, the standby, a peer relay
  private onMemberFrame(s: Session, link: Link, type: number, payload: Uint8Array): void {
    switch (type) {
      case GROUP.ping: { const q = decodePing(payload); if (q !== null && !link.socket.destroyed) link.socket.write(encodePing(GROUP.pong, q)); return; }
      case GROUP.pong: return this.onPong(link, payload);
      case GROUP.probe: return this.onProbe(s, link, payload);
      case GROUP.assign: return this.onAssignFrame(s, link, payload);
      case GROUP.attachOk: return this.onAttachOk(s, link);
      case GROUP.attachFull: return this.onAttachFull(s, link, payload);
    }
    // The rest comes over the control link or carries audio; a peer relay sends audio only
    if (link.role === 'peer') { if (type === GROUP.audio) this.onPeerAudio(s, link, payload); return; }
    if (link !== s.link) {
      if (type === GROUP.audio) this.onMemberAudio(s, link, payload);
      else if (type === GROUP.state) this.onMemberState(s, payload);
      else if (type === GROUP.music) this.onMemberMusic(s, payload);
      return;
    }
    if (type === GROUP.roster) return this.onRoster(s, parseRoster(payload));
    if (type === GROUP.sig) return this.onMemberSignal(s, payload);
    if (type === GROUP.takeover) return this.onTakeover(s, link, payload);
    if (type === GROUP.handoff) return this.onHandoff(s, link, payload);
    if (type === GROUP.audio) return this.onMemberAudio(s, link, payload);
    if (type === GROUP.grant) {
      // Only the admin of the call, over the link I dialed to it, gives a group; and only the group this call belongs to
      const g = parseGrant(payload);
      if (g && s.group?.id === g.groupId && link.key === s.admin && s.state === 'active') {
        if (g.age !== undefined) s.since = Date.now() - g.age;
        this.host.granted?.(g);
        this.host.changed();
      }
      return;
    }
    if (type === GROUP.mls) {
      const m = decodeMls(payload);
      if (!m) { this.stats.malformed++; return; }
      return this.job(s, () => this.onMemberMls(s, m));
    }
    if (type === GROUP.state) this.onMemberState(s, payload);
    if (type === GROUP.music) this.onMemberMusic(s, payload);
  }

  private onMemberState(s: Session, payload: Uint8Array): void {
    if (!s.roster) return;
    const st = decodeJson(payload);
    const id = st?.id;
    if (typeof id !== 'number' || !s.roster.members.some(m => m.id === id)) return;
    s.muted.set(id, { muted: st?.muted === true, deafened: st?.deafened === true });
    this.host.changed();
  }

  private onMemberMusic(s: Session, payload: Uint8Array): void {
    if (!s.roster) return;
    const st = decodeJson(payload);
    const id = st?.id;
    if (typeof id !== 'number' || !s.roster.members.some(m => m.id === id)) return;
    const name = cleanMusicName(st?.name);
    if (name) s.music.set(id, name); else s.music.delete(id);
    this.host.changed();
  }

  // A roster is believed when the admin signed it and its version is newer than the one held. Ignoring an old one is what makes a
  // replay harmless.
  private onRoster(s: Session, r: GroupRoster | null): void {
    if (!r || r.callId !== s.callId || r.admin !== s.admin || !verifyBytes(s.admin, rosterBytes(r), r.sig)) return;
    // Any genuine roster shows that the link works: a lost link is mended
    clearTimeout(s.lostTimer);
    s.lostTimer = undefined;
    if (s.roster && r.v <= s.roster.v) return this.onLinkRoster(s);
    if (r.ended) return void this.finish(s, 'ended');
    const me = r.members.find(m => m.key === this.callKey);
    if (!me) {
      // Taken out of a call I was in: kicked. Before I was in, an older roster that lacks me is just ignored.
      if (s.state === 'active') this.finish(s, 'kicked');
      return;
    }
    s.roster = r;
    // Every key the admin has ever listed is a key the group may hold a credential of (a member who is gone may still be in the keys
    // for a moment, and a member who was in and out while my link was down is in commits I am about to be sent)
    for (const m of r.members) s.known.add(m.key);
    for (const id of [...s.muted.keys()]) if (!r.members.some(m => m.id === id)) s.muted.delete(id);
    for (const id of [...s.music.keys()]) if (!r.members.some(m => m.id === id)) s.music.delete(id);
    // The control link works again: the admin is not given up on, and may carry my audio again
    s.deadRelays.delete(s.admin);
    s.allowed = new Set(r.members.map(m => m.key));
    for (const [k, l] of s.rlinks) if (!s.allowed.has(l.key)) { l.left = true; l.socket.destroy(); s.rlinks.delete(k); }
    s.adminGone = false;
    if (s.state === 'joining') {
      s.state = 'active';
      clearTimeout(s.joinTimer);
      s.link?.socket.write(encodeGroupJson(GROUP.state, this.mine));
      if (this.myMusic) s.link?.socket.write(encodeGroupJson(GROUP.music, { name: this.myMusic }));
      s.started = this.now();
      this.startTimers(s);
      this.ensureServing(s);
      this.reportCaps(s);
    }
    this.onLinkRoster(s);
    this.reconcile(s);
    if (s.state === 'active') this.reconcileLinks(s);
    this.host.changed();
  }

  // The first roster on a link says the link works: a member who is in the keys tells the relay how far they have come (and is sent
  // whatever they missed while the link was down); one who is not yet sends the key package that gets them in
  private onLinkRoster(s: Session): void {
    const link = s.link;
    if (!link || s.syncLink === link || !s.mls || !s.roster?.members.some(m => m.key === this.callKey)) return;
    s.syncLink = link;
    this.job(s, async () => {
      if (this.s !== s || s.link !== link || link.socket.destroyed) return;
      if (s.mls!.joined) link.socket.write(encodeMls(MLS_KIND.sync, s.applied));
      else link.socket.write(encodeMls(MLS_KIND.keyPackage, 0, await s.mls!.keyPackage()));
    });
  }

  // ─── Media ──────────────────────────────────────────────────────────────────
  // Audio frame on a group link: see AUDIO_HEADER in core/group-wire.ts. Every frame is sealed with the sender's key of the epoch
  // (group-frames.ts); the relay reads only the header and forwards the sender's own bytes. Nothing here touches the page except
  // through host.audio, and what it hands over is plain Opus: the keys never leave this file.

  // A setup message for what I share, to one member of the call (by roster number). A member's goes to the admin, who passes it on; the admin's
  // goes straight to that member. false when there is no active call, nobody by that number, or no link to send it on.
  sendSignal(to: number, channel: number, packet: Uint8Array): boolean {
    const s = this.s;
    if (!s || s.state !== 'active' || !s.roster || !Number.isInteger(to) || to < 0 || to > 0xffff) return false;
    if (!(packet instanceof Uint8Array) || !packet.length || packet.length > MAX_SIGNAL) return false;
    const me = this.myId(s);
    if (me === undefined || to === me || !this.rosterHas(s, to)) return false;
    if (s.role === 'admin') return this.signalTo(s, to, me, channel, packet);
    const l = s.link;
    if (!l || l.socket.destroyed) return false;
    l.socket.write(encodeGroupFrame(GROUP.sig, groupSigPayload(to, channel, packet)));
    return true;
  }

  private signalTo(s: Session, to: number, from: number, channel: number, packet: Uint8Array): boolean {
    const key = [...s.members].find(([, m]) => m.id === to)?.[0];
    const l = key ? s.links.get(key) : undefined;
    if (!l || !l.hello || l.socket.destroyed) return false;
    l.socket.write(encodeGroupFrame(GROUP.sig, groupSigPayload(from, channel, packet)));
    return true;
  }

  // Admin: a member's setup message for another member. It is passed on with the sender's number as the admin knows it.
  private onRelaySignal(s: Session, link: Link, payload: Uint8Array): void {
    if (s.role !== 'admin' || s.state !== 'active') return;
    const g = decodeGroupSig(payload);
    if (!g) { this.stats.malformed++; return; }
    const me = this.myId(s);
    if (g.peer === link.id || !this.rosterHas(s, g.peer)) return;
    if (g.peer === me) this.host.signal?.(link.id, g.channel, g.packet);
    else this.signalTo(s, g.peer, link.id, g.channel, g.packet);
  }

  // Member: a setup message the admin passed on, from the member it names
  private onMemberSignal(s: Session, payload: Uint8Array): void {
    if (s.state !== 'active' || !s.roster) return;
    const g = decodeGroupSig(payload);
    if (!g) { this.stats.malformed++; return; }
    if (g.peer === this.myId(s) || !s.roster.members.some(m => m.id === g.peer)) return;
    this.host.signal?.(g.peer, g.channel, g.packet);
  }

  // My own voice: one Opus packet from the page. levelDb is the input level in dBFS. The admin is the relay, so their packet goes
  // straight into the forwarding; a member's goes over the link to the relay. A packet is dropped, never queued, when the line is
  // backed up, and it is dropped (never sent plain) until I hold the keys of the call.
  sendAudio(frame: number, last: boolean, levelDb: number, opus: Uint8Array): void {
    const s = this.s;
    if (!s || s.state !== 'active' || !s.roster || opus.length > MAX_GROUP_OPUS - AUDIO_TAG) return;
    if (!s.keys.cur) { this.stats.unkeyed++; return; }
    this.emit(s, frame, last, levelByte(levelDb), opus, 0);
  }

  // My music in the call: one Opus packet of it, from the page. It is a stream of its own (the music flag) and goes whether I am muted or
  // deafened or not: those are about my voice and what I hear. `last` ends the music (it was paused or finished), as it ends a talk; it is never part of the voice's burst.
  sendMusic(frame: number, last: boolean, opus: Uint8Array): void {
    const s = this.s;
    if (!s || s.state !== 'active' || !s.roster || opus.length > MAX_GROUP_OPUS - AUDIO_TAG) return;
    if (!s.keys.cur) { this.stats.unkeyed++; return; }
    this.emit(s, frame, last, 127, opus, AUDIO_FLAG.music);
  }

  // One packet of a sound effect I play: a stream of its own (the fx flag), apart from my voice and from my music. No name of it is told to the call.
  sendFx(frame: number, last: boolean, opus: Uint8Array): void {
    const s = this.s;
    if (!s || s.state !== 'active' || !s.roster || opus.length > MAX_GROUP_OPUS - AUDIO_TAG) return;
    if (!s.keys.cur) { this.stats.unkeyed++; return; }
    this.emit(s, frame, last, 127, opus, AUDIO_FLAG.fx);
  }

  // The name of the song I play ('' for none), told to everyone in the call; it is kept for a call I join later
  setMusic(name: string): void {
    this.myMusic = cleanMusicName(name);
    const s = this.s;
    if (!s || s.state !== 'active') return;
    if (s.role === 'admin') {
      const me = s.members.get(this.callKey)?.id ?? 0;
      if (this.myMusic) s.music.set(me, this.myMusic); else s.music.delete(me);
      this.broadcast(s, encodeGroupJson(GROUP.music, { id: me, name: this.myMusic }));
    } else if (s.link && !s.link.socket.destroyed) {
      const me = s.roster?.members.find(m => m.key === this.callKey);
      if (me) { if (this.myMusic) s.music.set(me.id, this.myMusic); else s.music.delete(me.id); }
      s.link.socket.write(encodeGroupJson(GROUP.music, { name: this.myMusic }));
    }
    this.host.changed();
  }

  private emit(s: Session, frame: number, last: boolean, level: number, opus: Uint8Array, flags: number): void {
    const id = this.myId(s);
    const keys = s.keys.cur;
    if (id === undefined) return;
    if (!keys) { this.stats.unkeyed++; return; }
    // A counter that is used up is not wrapped round: a new epoch would start it again, and nothing else may
    if (s.seq >= 0xffffffff) return;
    // The burst's keepalive: while a burst is on and the page goes quiet mid-way, a silent packet keeps listeners from dropping it
    // (the music is not part of the voice's burst)
    if (flags & (AUDIO_FLAG.music | AUDIO_FLAG.fx)) { /* no burst */ }
    else if (last) { if (s.burst) clearInterval(s.burst.timer); s.burst = undefined; }
    else if (!(flags & AUDIO_FLAG.keepalive)) this.touchBurst(s, frame);
    const header = groupAudioPayload({ flags: flags | (last ? AUDIO_FLAG.last : 0), sender: id, seq: s.seq, frame, level, epoch: keys.low, opus: new Uint8Array(0) });
    const sealed = keys.seal(id, s.seq, header, opus);
    const payload = new Uint8Array(AUDIO_HEADER + sealed.length);
    payload.set(header);
    payload.set(sealed, AUDIO_HEADER);
    s.seq = (s.seq + 1) >>> 0;
    this.stats.sent++;
    s.audioAt = this.now();
    // A relay puts my voice straight into its own forwarding; anyone else sends it to the relay that carries them
    if (this.relaying(s)) return this.relay(s, id, payload, frame, last, 'self');
    const link = this.mediaLink(s);
    if (!link || link.socket.destroyed || (link.socket.writableLength > UPLOAD_QUEUE && !last)) return;
    link.socket.write(encodeGroupFrame(GROUP.audio, payload));
  }

  private touchBurst(s: Session, frame: number): void {
    const now = this.now();
    if (s.burst) { s.burst.frame = frame; s.burst.at = now; return; }
    const timer = setInterval(() => {
      const b = s.burst;
      if (this.s !== s || !b) return clearInterval(timer);
      if (this.now() - b.at < KEEPALIVE_AFTER_MS) return;
      // Same frame number as the last real packet: the playout time does not move, the packet only says "still here"
      this.emit(s, b.frame, false, 127, new Uint8Array(0), AUDIO_FLAG.keepalive);
    }, 100);
    unref(timer);
    s.burst = { frame, at: now, timer };
  }

  // Relay: a packet from a member's link
  private onRelayAudio(s: Session, link: Link, payload: Uint8Array): void {
    const a = decodeGroupAudio(payload);
    if (!a) { this.stats.malformed++; return; }
    // The sender number has to be the one this link's identity was given: nobody speaks as another member
    if (a.sender !== link.id) { this.stats.spoofed++; return; }
    // Only a link that attached for media is heard, and only while I relay
    if (!link.media || !this.relaying(s)) return;
    this.relay(s, a.sender, payload, a.frame, (a.flags & AUDIO_FLAG.last) !== 0, 'local');
  }

  // Relay: a packet from another relay of the cascade. It goes to my clients and never on to another relay.
  private onPeerAudio(s: Session, link: Link, payload: Uint8Array): void {
    const a = decodeGroupAudio(payload);
    if (!a) { this.stats.malformed++; return; }
    if (!this.relaying(s) || link.role !== 'peer' || !s.peers.has(link.key)) return;
    if (!this.rosterHas(s, a.sender)) return;
    // A packet that claims to be from one of my own members did not come from them: dropped
    if (a.sender === this.myId(s) || this.localIds(s).has(a.sender)) { this.stats.spoofed++; return; }
    this.stats.peerReceived++;
    this.relay(s, a.sender, payload, a.frame, (a.flags & AUDIO_FLAG.last) !== 0, 'peer');
  }

  // Relay: the speed limit, the choice of speakers, and the fan-out. Whatever it forwards is the sender's own bytes, header and all:
  // the relay opens nothing (it plays a frame for itself only when it is the admin, with the keys it holds as a member).
  // from: 'self' my own voice, 'local' a member attached to me, 'peer' another relay of the cascade. Only local senders are held to the
  // speed limit (a peer relay held its own). The loudest 3 of my own senders cross to the other relays; the loudest 3 of everyone I
  // hear go to my clients (makeRouter); a packet from a peer never goes to a peer.
  private relay(s: Session, sender: number, payload: Uint8Array, frame: number, last: boolean, from: 'self' | 'local' | 'peer'): void {
    void frame;
    const now = this.now();
    s.audioAt = now;
    // Music is a stream of its own: its own allowance, and it is not one of the loudest speakers, so it never pushes a voice out (or is pushed out)
    const fx = (payload[0] & AUDIO_FLAG.fx) !== 0;
    const music = (payload[0] & AUDIO_FLAG.music) !== 0 || fx;
    if (from === 'local') {
      // Each sender may use 1.5 times the nominal bitrate plus the header and the tag, with half a second of slack for bursts
      // Counted from the highest bitrate a person can pick (it was 64 kbit/s: someone who set 96 or 128 was cut short, a packet in every few, for as long as they talked)
      const perSecond = 1.5 * (Math.max(this.o.audioKbps ?? 0, music ? MAX_MUSIC_KBPS : MAX_AUDIO_KBPS) * 125 + (AUDIO_HEADER + AUDIO_TAG) * 100);
      const slot = fx ? sender + FX_BUCKET : music ? sender + MUSIC_BUCKET : sender;
      let b = s.buckets.get(slot);
      if (!b) s.buckets.set(slot, b = { tokens: perSecond / 2, at: now });
      b.tokens = Math.min(perSecond / 2, b.tokens + (now - b.at) * perSecond / 1000);
      b.at = now;
      if (b.tokens < payload.length) { this.stats.rateLimited++; return; }
      b.tokens -= payload.length;
    }
    if (from !== 'peer') this.stats.relayed++;

    const router = s.router ??= makeRouter(s.active, s.local);
    const level = payload[11] & 0x7f;
    let toClients: boolean, toRelays = false;
    if (music) { toClients = true; toRelays = from !== 'peer'; }
    else if (from === 'peer') toClients = router.remote(sender, level, last, now).toClients;
    else ({ toClients, toRelays } = router.local(sender, level, last, now));
    // The end of a burst goes to everyone either way, so that listeners can clear who is speaking
    if (!toClients && !toRelays) { this.stats.notActive++; return; }

    const frameBytes = encodeGroupFrame(GROUP.audio, payload);
    if (toClients) {
      for (const l of this.mediaLinks(s)) {
        // Not back to where it came from, not to a link that is down, not to someone who hears nothing
        if (l.id === sender || l.socket.destroyed) continue;
        if (s.muted.get(l.id)?.deafened) { this.stats.deafSkipped++; continue; }
        // One slow listener does not hold up the others: its own stream is the only one that backs up, and it simply misses packets
        if (l.socket.writableLength > LISTENER_QUEUE && !last) { this.stats.queueSkipped++; continue; }
        l.socket.write(frameBytes);
        this.stats.forwarded++;
        this.stats.bytesOut += frameBytes.length;
      }
    }
    if (toRelays) {
      for (const p of s.peers.values()) {
        if (p.socket.destroyed || (p.socket.writableLength > LISTENER_QUEUE * 4 && !last)) continue;
        p.socket.write(frameBytes);
        this.stats.peerForwarded++;
        this.stats.bytesOut += frameBytes.length;
      }
    }
    // A relay is a listener too
    if (toClients && sender !== this.myId(s) && !this.mine.deafened) this.deliver(s, payload);
  }

  // Member: a packet the relay forwarded
  private onMemberAudio(s: Session, link: Link, payload: Uint8Array): void {
    // Only from the link that carries me (a standby link is idle, and a second path would only repeat what the first brings)
    if (!this.isMediaLink(s, link)) return;
    s.audioAt = this.now();
    const a = decodeGroupAudio(payload);
    if (!a) { this.stats.malformed++; return; }
    const r = s.roster;
    if (s.state !== 'active' || !r || this.mine.deafened) return;
    const me = r.members.find(m => m.key === this.callKey);
    // Nothing of my own comes back, and nothing from someone who is not in the call
    if (!me || a.sender === me.id || !r.members.some(m => m.id === a.sender)) return;
    this.deliver(s, payload);
  }

  // Opens a frame and hands the Opus to the page. A frame sealed in an epoch I do not hold yet waits (at most a second, and no more
  // than a few dozen of them); one that is too old, replayed, or whose tag does not fit is counted and dropped.
  private deliver(s: Session, payload: Uint8Array, since?: number): void {
    const a = decodeGroupAudio(payload);
    if (!a) { this.stats.malformed++; return; }
    const keys = this.keysFor(s, a.epoch);
    if (keys === 'later') return this.hold(s, payload, since);
    if (!keys) { this.stats.stale++; return; }
    const r = keys.open(a.sender, a.seq, payload.subarray(0, AUDIO_HEADER), a.opus);
    if (!r.ok) {
      if (r.why === 'replay') this.stats.replayed++; else this.stats.tampered++;
      return;
    }
    this.stats.opened++;
    this.stats.received++;
    this.o.host.audio?.(a.sender, a.frame, (a.flags & AUDIO_FLAG.last) !== 0, r.opus, (a.flags & AUDIO_FLAG.music) !== 0, (a.flags & AUDIO_FLAG.fx) !== 0);
  }

  // The keys a frame was sealed with: this epoch's, or the last one's for a moment; 'later' when it is for an epoch ahead of me
  private keysFor(s: Session, low: number): FrameKeys | 'later' | null {
    const cur = s.keys.cur;
    if (cur && cur.low === low) return cur;
    const prev = s.keys.prev;
    if (prev && prev.low === low) return this.now() <= s.keys.prevUntil ? prev : null;
    if (!cur) return 'later';
    const ahead = (low - cur.low) & 0xffff;
    return ahead !== 0 && ahead < 0x8000 ? 'later' : null;
  }

  private hold(s: Session, payload: Uint8Array, since?: number): void {
    const now = this.now();
    this.drain(s, now);
    if (since === undefined) this.stats.held++;
    s.held.push({ payload: payload.slice(), at: since ?? now });
    while (s.held.length > MAX_HELD) { s.held.shift(); this.stats.stale++; }
  }

  private drain(s: Session, now: number): void {
    const keep = s.held.filter(h => now - h.at <= HOLD_MS);
    this.stats.stale += s.held.length - keep.length;
    s.held = keep;
  }

  // The keys of a new epoch have come: what waited for it is played
  private release(s: Session): void {
    const waiting = s.held;
    s.held = [];
    const now = this.now();
    for (const h of waiting) {
      if (now - h.at > HOLD_MS) { this.stats.stale++; continue; }
      this.deliver(s, h.payload, h.at);
    }
  }

  // ─── The keys: MLS, in order, one thing at a time ───────────────────────────

  private keyState() {
    return {
      keys: { prevUntil: 0 } as Session['keys'], held: [] as Session['held'], work: Promise.resolve(), warnings: new Set<string>(),
      log: [] as Session['log'], logSeq: 0, welcomes: new Map<string, { seq: number; bytes: Uint8Array }>(), kpHash: new Map<string, string>(),
      applied: 0, catchUp: false
    };
  }

  // This runtime can make the keys of a call, or no call is made (there is no unencrypted way)
  private canKey(): Promise<boolean> {
    return this.keyable ??= chachaAvailable() ? mlsAvailable() : Promise.resolve(false);
  }

  // The seed of my MLS signature key: derived from the identity by the caller; else from the call key, which is as private
  private signSeed(): Uint8Array {
    return this.o.mlsSeed ?? new Uint8Array(createHmac('sha256', this.o.keyPair.secretKey.subarray(0, 32)).update('libertad/mls-sign/v1').digest());
  }

  private newMls(s: Session): GroupMls {
    // A credential is acceptable when the admin has listed that key in a roster of this call. While I catch up (joining, or after a lost
    // link) I take the group's own word for who was in it: the commits come from the relay, and are signed by members of the group.
    return new GroupMls({ callKey: this.o.keyPair.publicKey, signSeed: this.signSeed() }, key => s.known.has(key) || s.catchUp);
  }

  // MLS work is done one thing at a time, in the order it arrived; a failure in one does not stop the next
  private job(s: Session, fn: () => Promise<void>): void {
    s.work = s.work.then(async () => {
      if (this.s !== s || s.closing) return;
      const t0 = this.now();
      try { await fn(); } catch (e) {
        this.stats.refused++;
        // Not silent any more: a member that cannot apply a commit cannot open anyone's audio from then on
        this.note(s, `MLS work refused (epoch ${this.epochOf(s)}): ${e instanceof Error ? e.constructor.name + ': ' + e.message : String(e)}`.slice(0, 300));
      }
      const took = this.now() - t0;
      if (took > 400) this.note(s, `MLS work took ${Math.round(took)} ms`);
    });
  }

  // The keys of the epoch the group is at now: the old ones are kept for 2 s for frames still on their way, and my packet counter starts again
  private async newEpoch(s: Session): Promise<void> {
    const mls = s.mls;
    if (!mls) return;
    const epoch = mls.epoch;
    const base = await mls.exporter(MEDIA_EXPORTER_LABEL, unhex(s.callId), 32);
    if (s.closing) { base.fill(0); return; }
    const keys = new FrameKeys(base, epoch);
    s.keys.prev?.wipe();
    if (s.keys.cur) { s.keys.prev = s.keys.cur; s.keys.prevUntil = this.now() + PREV_EPOCH_MS; } else s.keys.prev = undefined;
    s.keys.cur = keys;
    s.seq = 0;
    this.stats.epochs++;
    this.note(s, `epoch ${epoch}: new keys (${s.members.size} members, ${s.held.length} frames were waiting)`);
    this.release(s);
    this.host.changed();
  }

  private wipe(s: Session): void {
    s.keys.cur?.wipe();
    s.keys.prev?.wipe();
    s.keys.cur = s.keys.prev = undefined;
    s.held = [];
    clearTimeout(s.fallback);
    clearTimeout(s.catchTimer);
    if (s.mine) { clearTimeout(s.mine.timer); s.mine.pending.discard(); s.mine = undefined; }
  }

  private catchingUp(s: Session, on: boolean): void {
    clearTimeout(s.catchTimer);
    s.catchUp = on;
    // A relay that never says "up to date" does not keep the leniency on for ever
    if (on) s.catchTimer = unref(setTimeout(() => { s.catchUp = false; }, CATCH_UP_MS));
  }

  private inRoster(s: Session, key: string): boolean {
    return s.role === 'admin' ? s.members.has(key) : !!s.roster?.members.some(m => m.key === key);
  }

  // What a commit may do. The admin may add the people the call invited and remove anyone but themselves. Anyone else may only take out
  // someone the admin has already taken out of the roster (the member with the lowest call key does that when the admin is slow).
  // Nobody may do anything else: no updates, no resets, no extensions.
  private policy(s: Session): CommitPolicy {
    return c => {
      if (c.others || !c.sender) return false;
      if (c.sender === s.admin) return !c.removes.includes(s.admin) && (s.catchUp || c.adds.every(k => s.known.has(k)));
      return !c.adds.length && c.removes.every(k => k !== s.admin && (s.catchUp || !this.inRoster(s, k)));
    };
  }

  // ─── The keys: the relay's part ─────────────────────────────────────────────

  private logCommit(s: Session, commit: Uint8Array): number {
    const seq = ++s.logSeq;
    s.log.push({ seq, commit });
    if (s.log.length > MAX_LOG) s.log.shift();
    return seq;
  }

  // To the links of everyone who is in the keys (a member who is not yet has no use for a commit)
  private toTree(s: Session, frame: Uint8Array, except?: Link): void {
    for (const l of s.links.values()) {
      if (!l.hello || l === except || l.socket.destroyed || s.mls?.leafIndexOf(l.key) === undefined) continue;
      l.socket.write(frame);
    }
  }

  private async onRelayMls(s: Session, link: Link, m: MlsFrame): Promise<void> {
    // A link that has been replaced or has gone is not heard
    if (s.links.get(link.key) !== link || link.socket.destroyed || !s.mls) return;
    switch (m.kind) {
      case MLS_KIND.keyPackage: return this.relayAdd(s, link, m.body);
      case MLS_KIND.commit: return this.relayMemberCommit(s, link, m.body);
      case MLS_KIND.sync: return this.relaySync(s, link, m.ref);
    }
  }

  // A member's key package: they are added, everyone in the keys gets the commit, and they get the welcome
  private async relayAdd(s: Session, link: Link, keyPackage: Uint8Array): Promise<void> {
    const mls = s.mls!;
    const h = createHash('sha256').update(keyPackage).digest('hex');
    // The very package they used to get in: they did not get their welcome (a lost link); it is sent again, not another commit
    if (mls.leafIndexOf(link.key) !== undefined && s.kpHash.get(link.key) === h) {
      const w = s.welcomes.get(link.key);
      if (w) link.socket.write(encodeMls(MLS_KIND.welcome, w.seq, w.bytes));
      return;
    }
    let pending: PendingCommit;
    try {
      pending = await mls.add(keyPackage, link.key);
    } catch (err) {
      this.stats.refused++;
      // A credential that is not the key of the link it came on is shown to the admin as a warning, and the link is cut
      if (err instanceof IdentityMismatch) { s.warnings.add(link.key); this.host.changed(); }
      link.socket.destroy();
      return;
    }
    if (s.links.get(link.key) !== link || link.socket.destroyed || !s.members.has(link.key) || (pending.welcome?.length ?? 0) > MAX_MLS_BODY) {
      pending.discard();
      if (!link.socket.destroyed && s.links.get(link.key) === link) { this.stats.refused++; link.socket.destroy(); }
      return;
    }
    pending.accept();
    const seq = this.logCommit(s, pending.commit);
    s.kpHash.set(link.key, h);
    s.welcomes.set(link.key, { seq, bytes: pending.welcome! });
    this.toTree(s, encodeMls(MLS_KIND.commit, seq, pending.commit), link);
    link.socket.write(encodeMls(MLS_KIND.welcome, seq, pending.welcome!));
    await this.newEpoch(s);
    this.host.changed();
  }

  // Someone left or was taken out: the keys move on without them
  private async relayRemove(s: Session, key: string): Promise<void> {
    const mls = s.mls;
    if (!mls || mls.leafIndexOf(key) === undefined || key === this.callKey) return;
    const pending = await mls.remove(key);
    pending.accept();
    const seq = this.logCommit(s, pending.commit);
    this.toTree(s, encodeMls(MLS_KIND.commit, seq, pending.commit));
    await this.newEpoch(s);
  }

  // A commit made by a member (the fallback of Step 3: the admin was slow to take someone out). The relay takes the first one that
  // extends the epoch it is at, in the order they arrived; a second one made from the same epoch is void, and its maker is told.
  private async relayMemberCommit(s: Session, link: Link, body: Uint8Array): Promise<void> {
    const mls = s.mls!;
    const refuse = () => { this.stats.refused++; if (!link.socket.destroyed) link.socket.write(encodeMls(MLS_KIND.reject)); };
    if (mls.epochOf(body) !== mls.epoch || mls.leafIndexOf(link.key) === undefined) return refuse();
    const policy = this.policy(s);
    let r;
    try {
      r = await mls.processCommit(body, c => c.sender === link.key && policy(c));
    } catch {
      return refuse();
    }
    if (r.kind !== 'applied') return refuse();
    const seq = this.logCommit(s, body);
    link.socket.write(encodeMls(MLS_KIND.ack, seq));
    this.toTree(s, encodeMls(MLS_KIND.commit, seq, body), link);
    await this.newEpoch(s);
  }

  // A member who is back (or who has just joined) says how far they have come: the welcome they never got, and the commits after it
  private async relaySync(s: Session, link: Link, ref: number): Promise<void> {
    if (s.mls!.leafIndexOf(link.key) === undefined) return;
    let from = ref;
    const w = s.welcomes.get(link.key);
    if (w) {
      if (ref >= w.seq) s.welcomes.delete(link.key);
      else { link.socket.write(encodeMls(MLS_KIND.welcome, w.seq, w.bytes)); from = w.seq; }
    }
    // Further behind than the call remembers: they can not be brought up to date, and the call is better without them
    if (s.log.length && from < s.log[0].seq - 1) { this.stats.refused++; link.socket.destroy(); return; }
    for (const e of s.log) if (e.seq > from) link.socket.write(encodeMls(MLS_KIND.commit, e.seq, e.commit));
    link.socket.write(encodeMls(MLS_KIND.synced, s.logSeq));
  }

  // ─── The keys: a member's part ──────────────────────────────────────────────

  private async onMemberMls(s: Session, m: MlsFrame): Promise<void> {
    const mls = s.mls;
    const link = s.link;
    if (!mls) return;
    switch (m.kind) {
      case MLS_KIND.welcome: {
        if (mls.joined) return;
        try {
          await mls.processWelcome(m.body, { groupId: unhex(s.callId), admin: s.admin });
        } catch {
          this.stats.refused++;
          return void this.finish(s, 'keys');
        }
        s.applied = m.ref;
        await this.newEpoch(s);
        // Tell the relay where I am: it forgets the welcome, and sends what came after
        this.catchingUp(s, true);
        if (link && !link.socket.destroyed) link.socket.write(encodeMls(MLS_KIND.sync, s.applied));
        return;
      }
      case MLS_KIND.commit: {
        if (!mls.joined || m.ref <= s.applied) return;
        // One I was not sent: ask for what is missing (it comes in order)
        if (m.ref !== s.applied + 1) { if (link && !link.socket.destroyed) link.socket.write(encodeMls(MLS_KIND.sync, s.applied)); return; }
        let r;
        try {
          r = await mls.processCommit(m.body, this.policy(s));
        } catch {
          this.stats.refused++;
          return void this.finish(s, 'keys');
        }
        if (r.kind === 'refused') { this.stats.refused++; return void this.finish(s, 'keys'); }
        if (r.kind === 'future') { if (link && !link.socket.destroyed) link.socket.write(encodeMls(MLS_KIND.sync, s.applied)); return; }
        s.applied = m.ref;
        // Taken out of the keys: the roster says so too, and that ends my part; there is nothing to derive
        if (r.kind === 'applied' && !r.removed) { await this.newEpoch(s); this.reconcile(s); }
        return;
      }
      case MLS_KIND.ack: {
        const mine = s.mine;
        if (!mine) return;
        clearTimeout(mine.timer);
        s.mine = undefined;
        mine.pending.accept();
        s.applied = m.ref;
        await this.newEpoch(s);
        this.reconcile(s, true);
        return;
      }
      case MLS_KIND.reject: {
        const mine = s.mine;
        if (!mine) return;
        clearTimeout(mine.timer);
        s.mine = undefined;
        mine.pending.discard();
        this.reconcile(s, true);
        return;
      }
      case MLS_KIND.synced:
        this.catchingUp(s, false);
        this.reconcile(s);
        return;
    }
  }

  // The keys have to follow the roster: someone the admin has taken out of the call is taken out of the keys. The admin does it at once.
  // If it has not happened after FALLBACK_MS, the member with the lowest call key (not the admin) makes the commit.
  private reconcile(s: Session, soon = false): void {
    if (s.role !== 'member' || !s.mls?.joined || !s.roster || s.catchUp || this.s !== s) return;
    const stale = s.mls.members().filter(k => k !== s.admin && !this.inRoster(s, k));
    if (!stale.length) { clearTimeout(s.fallback); s.fallback = undefined; return; }
    const lowest = s.roster.members.map(m => m.key).filter(k => k !== s.admin).sort()[0];
    if (lowest !== this.callKey || s.fallback || s.mine) return;
    s.fallback = unref(setTimeout(() => { s.fallback = undefined; this.job(s, () => this.memberRemove(s)); }, soon ? 0 : this.fallbackMs));
  }

  private async memberRemove(s: Session): Promise<void> {
    const mls = s.mls;
    const link = s.link;
    if (!mls?.joined || s.mine || !link || link.socket.destroyed || !s.roster) return;
    const key = mls.members().find(k => k !== s.admin && !this.inRoster(s, k));
    if (!key) return;
    const pending = await mls.remove(key);
    const timer = unref(setTimeout(() => {
      if (s.mine?.pending !== pending) return;
      s.mine = undefined;
      pending.discard();
      this.reconcile(s, true);
    }, this.commitMs));
    s.mine = { pending, timer };
    link.socket.write(encodeMls(MLS_KIND.commit, 0, pending.commit));
  }

  // ─── Step 4: the relays ─────────────────────────────────────────────────────
  // Who carries the media, how a member finds them, and what happens when they stop answering. The election is planRelays()
  // (src/core/group-relay.ts); this is the part that has sockets.

  private relayState() {
    return {
      assign: null as GroupAssign | null, caps: new Map<string, { caps: Caps; at: number }>(), gate: new MigrationGate(undefined, this.tune.migrateMs), cap: INITIAL_CAP,
      deadRelays: new Map<string, number>(), allowed: new Set<string>(), rlinks: new Map<string, Link>(), peers: new Map<string, Link>(), peering: new Set<string>(),
      local: new ActiveSet(), viaControl: true, attaching: false, claims: new Map<string, number>(), started: 0, upKbps: 0, probedAt: -1, probing: false,
      tested: new Map<string, number>(), reach: new Set<string>(), fail: new Set<string>(), rtt: new Map<string, number>(), adminGone: false, pingSeq: 0,
      audioAt: -1e9, redials: 0, recovering: false
    };
  }

  // What the page tells me about this device (the two shared relay settings, and metered / battery / charging). Takes effect at once:
  // my own server starts or stops, and the admin hears new caps.
  setDevice(d: Partial<DeviceFacts>): void {
    this.dev = { ...this.dev, ...d };
    const s = this.s;
    if (!s || s.state !== 'active') return;
    this.ensureServing(s);
    this.reportCaps(s);
  }

  private canServe(): boolean { return this.dev.relayForOthers && this.dev.relayMaxUploadKbps > 0; }
  private dead(s: Session, key: string): boolean { const u = s.deadRelays.get(key); return u !== undefined && u > this.now(); }
  private markDead(s: Session, key: string, ms = DEAD_MS): void { if (key && key !== this.callKey) s.deadRelays.set(key, this.now() + ms); }

  // The admin of a call is number 0 until the call is passed on: then the number it had as a member stays its own
  private myId(s: Session): number | undefined { return s.role === 'admin' ? s.members.get(this.callKey)?.id : s.roster?.members.find(m => m.key === this.callKey)?.id; }
  private rosterHas(s: Session, id: number): boolean { return s.role === 'admin' ? [...s.members.values()].some(m => m.id === id) : !!s.roster?.members.some(m => m.id === id); }
  private idOf(s: Session, key: string): number | undefined {
    return s.role === 'admin' ? s.members.get(key)?.id : s.roster?.members.find(m => m.key === key)?.id;
  }
  private rosterKeys(s: Session): Set<string> { return s.role === 'admin' ? new Set(s.members.keys()) : new Set(s.roster?.members.map(m => m.key) ?? []); }

  // I carry media for others: the admin, or a member with its own server, that the assignment names
  private relaying(s: Session): boolean {
    const a = s.assign;
    if (!a || s.closing || (s.role !== 'admin' && !s.serving)) return false;
    return a.primary === this.callKey || a.cascade.includes(this.callKey);
  }

  // The links that are sent the room's audio
  private *mediaLinks(s: Session): Generator<Link> {
    for (const l of s.links.values()) if (l.hello && l.media === true) yield l;
    for (const l of s.rlinks.values()) if (l.role === 'member' && l.media === true) yield l;
  }
  private mediaCount(s: Session): number { let n = 0; for (const l of this.mediaLinks(s)) if (!l.socket.destroyed) n++; return n; }
  private localIds(s: Session): Set<number> { const ids = new Set<number>(); for (const l of this.mediaLinks(s)) ids.add(l.id); return ids; }

  // How many listeners I take before I say attachFull. The admin alone on rung 3 takes the whole room it announced.
  private slotsHere(s: Session): number {
    if (s.role === 'admin' && s.assign?.rung === 3) return Math.max(1, s.assign.cap);
    const up = effectiveUp(this.ownCaps(s)) || ASSUMED_UP_KBPS;
    return Math.max(1, slotsOf(up));
  }

  // The link that carries my audio and brings me the room's: my media link, or the control link while the admin relays for me
  private mediaLink(s: Session): Link | undefined {
    if (s.media && !s.media.socket.destroyed) return s.media;
    return s.viaControl && s.link && !s.link.socket.destroyed ? s.link : undefined;
  }
  private mediaKey(s: Session): string { return this.mediaLink(s)?.key ?? ''; }
  private isMediaLink(s: Session, l: Link): boolean { return l === s.media || (l === s.link && s.viaControl && !s.media); }

  // ─── Assignments ────────────────────────────────────────────────────────────

  private signAssign(s: Session, f: Omit<GroupAssign, 'callId' | 'signer' | 'sig'>): GroupAssign {
    const unsigned = { callId: s.callId, signer: this.callKey, ...f };
    return { ...unsigned, sig: signBytes(this.o.keyPair.secretKey, assignBytes(unsigned)) };
  }

  private onAssignFrame(s: Session, link: Link, payload: Uint8Array): void {
    const a = parseAssign(decodeJson(payload));
    if (!a) return;
    const trusted = link === s.link && link.key === s.admin;
    if (!acceptAssign(a, { callId: s.callId, admin: s.admin, roster: this.rosterKeys(s), cur: s.assign, verify: verifyBytes, trusted })) return;
    this.adoptAssign(s, a);
  }

  // A newer assignment is obeyed, and passed on once: the admin hands it to every control link, a relay to the members attached to it
  // and to the other relays. Whoever already holds it ignores it, so it does not go round.
  private adoptAssign(s: Session, a: GroupAssign): void {
    const old = s.assign;
    s.assign = a;
    if (!old || old.primary !== a.primary || old.standby !== a.standby || old.cascade.join() !== a.cascade.join()) {
      this.note(s, `assignment ${a.epoch}: relay ${this.short(a.primary)}, standby ${this.short(a.standby)}, ${a.cascade.length} more, signed by ${this.short(a.signer)}`);
    }
    s.cap = Math.max(s.cap, 0) && a.cap ? a.cap : s.cap;
    if (old && a.signer !== s.admin) {
      // A relay that was replaced by the standby is not asked again for a while
      const gone = relaySet(old).filter(k => !relaySet(a).includes(k));
      for (const k of gone) this.markDead(s, k);
    }
    const frame = encodeGroupJson(GROUP.assign, a);
    const to = new Set<Link>();
    if (s.role === 'admin') for (const l of s.links.values()) if (l.hello) to.add(l);
    for (const l of s.rlinks.values()) to.add(l);
    for (const l of s.peers.values()) to.add(l);
    for (const l of to) if (!l.socket.destroyed) l.socket.write(frame);
    // A promoted standby tells the admin too (over the control link), who hands it to everyone
    if (s.role !== 'admin' && a.signer === this.callKey && s.link && !s.link.socket.destroyed) s.link.socket.write(frame);
    s.router = undefined;
    this.syncDuty(s);
    this.reconcileLinks(s);
    this.host.changed();
  }

  // Relay duty began or ended with the new assignment
  private syncDuty(s: Session): void {
    const on = this.relaying(s);
    if (!on) {
      // Not a relay (any more): whoever was attached to me is told to go elsewhere, the other relays are let go
      for (const l of this.mediaLinks(s)) if (!l.socket.destroyed && l.kind === 'attach') { l.media = false; l.socket.write(encodeGroupJson(GROUP.attachFull, { reason: 'room', cap: 0 })); }
      for (const l of s.peers.values()) l.socket.destroy();
      s.peers.clear();
    }
  }

  // ─── The admin's election ───────────────────────────────────────────────────

  private schedulePlan(s: Session): void {
    if (s.role !== 'admin' || s.planSoon || s.closing) return;
    s.planSoon = unref(setTimeout(() => { s.planSoon = undefined; this.runPlan(s); }, 30));
  }

  private runPlan(s: Session): void {
    if (this.s !== s || s.role !== 'admin' || s.closing || !s.assign) return;
    const now = this.now();
    for (const [k, until] of s.deadRelays) if (until <= now) s.deadRelays.delete(k);
    s.caps.set(this.callKey, { caps: this.ownCaps(s), at: now });
    const members: Member[] = [...s.members.keys()].map(key => ({ key, caps: s.caps.get(key)?.caps ?? null }));
    const plan = planRelays({ admin: this.callKey, members, dead: s.deadRelays.keys() });
    s.plan = plan;
    s.cap = plan.cap;
    const cur = s.assign;
    // Nobody can carry the room: a call that is running ends with a plain message, never with a server behind it
    if (plan.rung === 4) { if (s.members.size > 1) this.endNoRelay(s); return; }
    const best = plan.relays[0];
    let primary = cur.primary;
    if (!s.members.has(cur.primary) || this.dead(s, cur.primary)) primary = best;
    else if (s.gate.decide(cur.primary, plan.scores[cur.primary] ?? null, best, plan.scores[best] ?? 0, now)) { primary = best; this.stats.migrations++; }
    // The set keeps the relays it has while they are fit (no churn) and is filled up to the planned number
    const cascade: string[] = [];
    for (const k of cur.cascade) if (k !== primary && plan.cands.includes(k) && s.members.has(k) && cascade.length < MAX_RELAYS - 1) cascade.push(k);
    for (const k of plan.relays) if (k !== primary && !cascade.includes(k) && 1 + cascade.length < plan.relays.length) cascade.push(k);
    const free = (k: string) => k !== primary && !cascade.includes(k) && s.members.has(k) && !this.dead(s, k);
    const standby = free(cur.standby) && plan.cands.includes(cur.standby) ? cur.standby : (plan.cands.find(free) ?? '');
    const cands = [...new Set([primary, ...cascade, standby, ...plan.cands].filter(Boolean))].slice(0, 5);
    const same = cur.primary === primary && cur.standby === standby && cur.rung === plan.rung && cur.cascade.length === cascade.length && cascade.every(k => cur.cascade.includes(k));
    if (same) return void this.host.changed();
    this.adoptAssign(s, this.signAssign(s, { epoch: cur.epoch + 1, primary, standby, cascade, cands, rung: plan.rung, cap: plan.cap }));
  }

  // The last relay is gone and the admin can not carry the room: members are told why, then the call ends
  private endNoRelay(s: Session): void {
    for (const l of s.links.values()) if (l.hello && !l.socket.destroyed) l.socket.write(encodeGroupJson(GROUP.attachFull, { reason: 'norelay', cap: 0 }));
    this.end('norelay');
  }

  // ─── Timers ─────────────────────────────────────────────────────────────────

  private startTimers(s: Session): void {
    if (s.beatTimer) return;
    s.beatAt = this.now();
    s.beatTimer = unref(setInterval(() => this.beat(s), this.tune.beatMs));
    s.capsTimer = unref(setInterval(() => this.slow(s), this.tune.capsMs));
    if (s.role === 'admin') s.planTimer = unref(setInterval(() => this.runPlan(s), this.tune.planMs));
    unref(setTimeout(() => this.slow(s), Math.min(1000, this.tune.capsMs)));
  }

  // Every relay link is pinged; a link that has been silent too long is dead
  private beat(s: Session): void {
    if (this.s !== s || s.closing) return;
    const now = this.now();
    // Who is attached to whom changes in many places; the page is told when it does, so the relay window stays true
    const topo = JSON.stringify(this.topology(s));
    if (topo !== s.topo) { const first = s.topo === undefined; s.topo = topo; if (!first) this.host.changed(); }
    const seq = ++s.pingSeq;
    // This timer ran late: the process was held up (a commit being worked out, a garbage collection, a slow disk). Whatever the relays
    // sent in that time is still waiting in the sockets to be read, and the timers run before the sockets are read, so "nothing heard"
    // measured over a stall says nothing about the relay. Every link gets a fresh window instead of being cut.
    const late = s.beatAt !== undefined && now - s.beatAt > this.tune.beatMs * 4;
    if (late) this.note(s, `this process was held up for ${now - (s.beatAt as number)} ms: the links are given a fresh window`);
    if (s.beatAt !== undefined) s.lagMax = Math.max(s.lagMax ?? 0, now - s.beatAt - this.tune.beatMs);
    s.beatAt = now;
    const links = [s.media, s.standby, s.viaControl ? s.link : undefined, ...[...s.peers.values()].filter(p => p.kind === 'out')];
    for (const l of links) {
      if (!l || l.socket.destroyed || l.dead) continue;
      if (late) l.heard = now;
      l.pingAt = now; l.pingSeq = seq;
      l.socket.write(encodePing(GROUP.ping, seq));
      if (now - l.heard > this.tune.deadMs) this.linkDead(s, l);
    }
    this.watchMedia(s, now);
    this.summarise(s, now);
  }

  // A member that is not a relay itself and has none carrying its audio hears nothing and says nothing. Whatever it gave up on, after a
  // moment it looks at all of them again (the admin's own election keeps its list: it is not a member looking for a relay).
  private watchMedia(s: Session, now: number): void {
    if (s.state !== 'active' || !s.assign || this.relaying(s) || this.mediaKey(s)) { s.noMediaSince = undefined; return; }
    s.noMediaSince ??= now;
    if (now - s.noMediaSince < NO_RELAY_MS || s.attaching) return;
    s.noMediaSince = now;
    if (s.role !== 'admin') s.deadRelays.clear();
    this.note(s, 'no relay carries my audio: all of them are tried again');
    this.reconcileLinks(s);
  }

  // The epoch for the log only: the getter throws once the group is gone
  private epochOf(s: Session): number { try { return s.mls ? Number(s.mls.epoch) : 0; } catch { return 0; } }

  private short(key: string): string { return key ? key.slice(0, 6) : '-'; }

  // One line to libertad.log about the relay machinery (events), see GroupHost.log
  private note(s: Session, text: string): void {
    try { this.o.host.log?.(`${s.role} ${this.short(s.assign?.primary ?? '')}: ${text}`); } catch { /* a logger that throws is not a reason to lose a call */ }
  }

  // Every SUMMARY_MS: how the audio went in that time, so that the next silence can be told where it began: my links (age of the last
  // thing heard, queue waiting to be written), this process (loop lag), the keys (epoch, frames waiting, refusals) or the relay itself.
  // Zeros are left out to keep the file small.
  private summarise(s: Session, now: number): void {
    if (!this.o.host.log || s.state !== 'active') return;
    if (s.summaryAt !== undefined && now - s.summaryAt < SUMMARY_MS) return;
    const cur = this.stats as unknown as Record<string, number>;
    const prev = s.summaryPrev ?? {};
    const d = (k: string): number => (cur[k] ?? 0) - (prev[k] ?? 0);
    s.summaryAt = now;
    s.summaryPrev = { ...cur };
    const a = s.assign;
    const media = this.relaying(s) ? 'me' : s.viaControl ? 'control' : s.media ? this.short(s.media.key) : 'NONE';
    const quiet = this.now() - s.audioAt;
    const lag = Math.round(s.lagMax ?? 0);
    s.lagMax = 0;
    const link = (name: string, l?: Link): string | undefined =>
      l && !l.socket.destroyed ? `${name}:${this.short(l.key)} heard ${Math.round(now - l.heard)}ms rtt ${Math.round(l.rtt ?? -1)} q ${l.socket.writableLength ?? 0}${l.dead ? ' DEAD' : ''}` : undefined;
    const links = [link('media', s.media), link('standby', s.standby), link('control', s.link), ...[...s.peers.values()].map(p => link('peer', p)),
      ...(this.relaying(s) ? [...s.rlinks.values()].map(l => link(l.role ?? 'listener', l)) : [])].filter(Boolean);
    const fields: Record<string, unknown> = {
      role: s.role, relay: this.short(a?.primary ?? ''), standby: this.short(a?.standby ?? ''), assign: a?.epoch ?? 0, media,
      epoch: this.epochOf(s), members: s.members.size, waiting: s.held.length, quiet: quiet > 1000 ? Math.round(quiet) : 0,
      heldUpMs: lag >= 100 ? lag : 0,
      sent: d('sent'), got: d('received'), opened: d('opened'), fwd: d('forwarded'), held: d('held'), stale: d('stale'),
      replay: d('replayed'), tamper: d('tampered'), qskip: d('queueSkipped'), idle: d('notActive'), unkeyed: d('unkeyed'), rate: d('rateLimited'),
      refused: d('refused'), failovers: d('failovers'), promotions: d('promotions'), migrations: d('migrations'), epochs: d('epochs')
    };
    for (const k of Object.keys(fields)) if (fields[k] === 0 || fields[k] === '' || fields[k] === '-') delete fields[k];
    this.note(s, `audio ${JSON.stringify(fields)} links ${JSON.stringify(links)}`);
  }

  private onPong(link: Link, payload: Uint8Array): void {
    const q = decodePing(payload);
    if (q === null || link.pingSeq !== q || link.pingAt === undefined) return;
    const ms = Math.max(0, this.now() - link.pingAt);
    link.rtt = link.rtt === undefined ? ms : link.rtt * 0.7 + ms * 0.3;
  }

  private linkDead(s: Session, l: Link): void {
    if (l.dead) return;
    this.note(s, `link to ${this.short(l.key)} (${l.role}) silent for ${this.now() - l.heard} ms: treated as dead`);
    l.dead = true;
    l.socket.destroy();
    this.onOutClose(s, l);
  }

  // Every capsMs: tell the admin how I am, look at my links, measure what is worth measuring
  private slow(s: Session): void {
    if (this.s !== s || s.closing || s.state !== 'active') return;
    for (const l of [s.media, s.standby, s.viaControl ? s.link : undefined]) if (l && !l.dead && l.rtt !== undefined) { s.reach.add(l.key); s.fail.delete(l.key); s.rtt.set(l.key, l.rtt); }
    this.ensureServing(s);
    this.reconcileLinks(s);
    void this.testReach(s).then(() => this.maybeProbe(s)).catch(() => {}).then(() => this.reportCaps(s));
  }

  // ─── Caps ───────────────────────────────────────────────────────────────────

  private ownCaps(s: Session): Caps {
    const d = this.dev;
    const rtt: Record<string, number> = {};
    for (const [k, v] of s.rtt) rtt[k] = Math.round(v);
    return {
      up_kbps: d.upKbps ?? s.upKbps, budget_kbps: d.relayMaxUploadKbps, rtt_ms: rtt, reach: [...s.reach].slice(0, 16), fail: [...s.fail].slice(0, 16), cpu: d.cpu, metered: d.metered,
      battery: { pct: d.batteryPct, charging: d.charging }, uptime_s: Math.floor(Math.max(0, this.now() - s.started) / 1000),
      relay: this.canServe() && (s.role === 'admin' || !!s.serving || !!s.startingServe)
    };
  }

  private reportCaps(s: Session): void {
    if (this.s !== s || s.closing || s.state !== 'active') return;
    if (s.role === 'admin') { s.caps.set(this.callKey, { caps: this.ownCaps(s), at: this.now() }); this.schedulePlan(s); return; }
    if (s.link && !s.link.socket.destroyed) s.link.socket.write(encodeGroupJson(GROUP.caps, this.ownCaps(s)));
  }

  // Looks at the candidates I am not linked to: whether I can reach them, and how fast. A short link that closes by itself.
  private async testReach(s: Session): Promise<void> {
    if (s.testing || !s.assign) return;
    s.testing = true;
    try {
      const linked = new Set([s.media?.key, s.standby?.key, ...(s.viaControl ? [s.relay] : []), ...s.peers.keys()]);
      for (const key of s.assign.cands) {
        if (this.s !== s || s.closing) return;
        if (key === this.callKey || linked.has(key) || (this.now() - (s.tested.get(key) ?? -1e9)) < this.tune.testEveryMs) continue;
        s.tested.set(key, this.now());
        const t0 = this.now();
        const l = await this.dialRelay(s, key, 'probe');
        if (l) { s.reach.add(key); s.fail.delete(key); s.rtt.set(key, this.now() - t0); l.left = true; l.socket.end(); }
        else { s.fail.add(key); s.reach.delete(key); }
      }
    } finally { s.testing = false; }
  }

  // ─── The upload probe ───────────────────────────────────────────────────────

  private probeLink(s: Session): Link | undefined {
    if (s.role === 'admin' && this.relaying(s)) { for (const l of s.links.values()) if (l.hello && !l.socket.destroyed) return l; return undefined; }
    if (this.relaying(s)) return s.link && !s.link.socket.destroyed ? s.link : undefined;
    return this.mediaLink(s);
  }

  // At most one burst in probeEveryMs, only when nobody is talking and the device is not busy forwarding something else
  private async maybeProbe(s: Session): Promise<void> {
    const now = this.now();
    if (s.probing || this.dev.upKbps !== undefined || this.dev.busy || (s.probedAt >= 0 && now - s.probedAt < this.tune.probeEveryMs)) return;
    if (now - s.audioAt < 1000 || this.mediaCount(s) > 0 && now - s.audioAt < 3000) return;
    const link = this.probeLink(s);
    if (!link) return;
    s.probing = true;
    s.probedAt = now;
    try {
      // The burst is paced at the budget the person set (1 to 8 Mbps, 2 Mbps when none): what it measures is what the link keeps up with
      const rate = Math.max(1000, Math.min(8000, this.dev.relayMaxUploadKbps || 2000));
      const chunk = Math.round(rate * 125 * 0.02);
      const n = Math.max(2, Math.round(this.tune.probeMs / 20));
      const result = new Promise<number>(resolve => { s.probeWait = resolve; unref(setTimeout(() => resolve(-1), 3000 + this.tune.probeMs)); });
      for (let i = 0; i < n && !link.socket.destroyed && this.s === s; i++) { link.socket.write(encodeProbeData(i, chunk)); await sleep(20); }
      if (!link.socket.destroyed) link.socket.write(encodeProbeEnd());
      const kbps = await result;
      s.probeWait = undefined;
      this.stats.probes++;
      if (kbps > 0) s.upKbps = kbps >= 0.9 * rate ? rate : Math.round(kbps);
    } finally { s.probing = false; }
  }

  private onProbe(s: Session, link: Link, payload: Uint8Array): void {
    const now = this.now();
    if (payload[0] === PROBE.data) {
      // The first packet starts the clock and is not counted: what is measured is the rate after it
      if (!link.probe) link.probe = { bytes: 0, first: now, last: now };
      else { link.probe.bytes += payload.length + 5; link.probe.last = now; }
    } else if (payload[0] === PROBE.end) {
      const p = link.probe;
      link.probe = undefined;
      if (!p || link.socket.destroyed) return;
      const ms = Math.max(1, p.last - p.first);
      link.socket.write(encodeProbeResult(p.bytes * 8 / ms, p.bytes));
    } else if (payload[0] === PROBE.result && payload.length >= 9) {
      s.probeWait?.(new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(1));
    }
  }

  // ─── Relay duty of a member: its own call server ────────────────────────────

  private ensureServing(s: Session): void {
    if (s.role === 'admin' || s.closing || s.state !== 'active') return;
    if (this.canServe() && !s.serving && !s.startingServe) {
      s.startingServe = true;
      const server = this.o.dht.createServer({ firewall: pk => !this.mayLink(s, hex(pk)) }, socket => this.onLink(s, socket));
      server.listen(this.o.keyPair).then(() => {
        s.startingServe = false;
        if (this.s !== s || s.closing || !this.canServe()) return void server.close().catch(() => {});
        s.serving = server;
        this.reportCaps(s);
        this.reconcileLinks(s);
      }, () => { s.startingServe = false; });
    } else if (!this.canServe() && s.serving) {
      const server = s.serving;
      s.serving = undefined;
      for (const l of s.rlinks.values()) l.socket.destroy();
      s.rlinks.clear();
      server.close().catch(() => {});
      this.reportCaps(s);
    }
  }

  // ─── Relay side: attaching, capacity, taking over ───────────────────────────

  private onAttach(s: Session, link: Link, payload: Uint8Array): void {
    const a = parseAttach(payload);
    const id = a && a.callId === s.callId ? this.idOf(s, link.key) : undefined;
    if (!a || id === undefined) return void link.socket.destroy();
    clearTimeout(link.timer);
    link.kind = 'attach';
    link.hello = true;
    link.id = id;
    link.role = a.role;
    link.media = false;
    if (a.role !== 'probe') {
      const slot = `${link.key}/${a.role === 'peer' ? 'peer' : a.role}`;
      const old = s.rlinks.get(slot);
      if (old && old !== link) { old.left = true; old.socket.destroy(); }
      s.rlinks.set(slot, link);
    } else link.timer = unref(setTimeout(() => link.socket.destroy(), 5000));
    this.attachRequest(s, link, a);
  }

  private onAttachClose(s: Session, link: Link): void {
    clearTimeout(link.timer);
    if (!link.left) this.note(s, `attached link from ${this.short(link.key)} closed (${link.role ?? '?'})`);
    for (const [k, l] of s.rlinks) if (l === link) s.rlinks.delete(k);
    if (link.role === 'peer' && s.peers.get(link.key) === link) s.peers.delete(link.key);
  }

  // A member asks for a role on this relay, on a fresh link (attach) or on its control link
  private attachRequest(s: Session, link: Link, a: GroupAttach): void {
    const reply = (f: Uint8Array) => { if (!link.socket.destroyed) link.socket.write(f); };
    const ok = () => reply(encodeGroupJson(GROUP.attachOk, { epoch: s.assign?.epoch ?? 0 }));
    const full = (reason: 'room' = 'room') => { link.media = false; this.stats.attachFull++; reply(encodeGroupJson(GROUP.attachFull, { reason, cap: s.cap })); };
    if (link.kind === 'attach') link.role = a.role;
    switch (a.role) {
      case 'probe': return link.kind === 'attach' ? ok() : undefined;
      case 'peer': {
        if (link.kind !== 'attach' || !this.relaying(s) || !relaySet(s.assign!).includes(link.key) || dialsPeer(this.callKey, link.key)) return void link.socket.destroy();
        s.peers.set(link.key, link);
        link.role = 'peer';
        ok();
        return;
      }
      case 'standby':
        link.media = false;
        this.noteState(s, link, a);
        ok();
        return;
      case 'member': {
        // A member whose relay stopped answering says so: this relay may be the one to take over
        if (a.dead) this.onClaim(s, link, a.dead);
        if (!this.relaying(s)) return full();
        if (!link.media && this.mediaCount(s) >= this.slotsHere(s)) { this.schedulePlan(s); return full(); }
        link.media = true;
        this.noteState(s, link, a);
        ok();
        if (s.assign && link.kind === 'attach') reply(encodeGroupJson(GROUP.assign, s.assign));
        return;
      }
    }
  }

  private noteState(s: Session, link: Link, a: GroupAttach): void {
    if (link.kind === 'attach' && (a.muted || a.deafened)) s.muted.set(link.id, { muted: a.muted, deafened: a.deafened });
  }

  // Members that lost their relay ask this one. It takes over when it is the standby (or on the order of succession), unless it can
  // see for itself that the relay is fine and only one member complains.
  private onClaim(s: Session, link: Link, dead: string): void {
    const a = s.assign;
    if (!a || this.relaying(s) || !(s.role === 'admin' || s.serving)) return;
    if (a.standby !== this.callKey && !a.cands.includes(this.callKey)) return;
    if (!this.rosterKeys(s).has(dead)) return;
    const now = this.now();
    s.claims.set(link.key, now);
    for (const [k, at] of s.claims) if (now - at > 3000) s.claims.delete(k);
    const mine = [s.media, s.standby, s.link, ...s.peers.values()].find(l => l && l.key === dead && !l.dead && !l.socket.destroyed && now - l.heard <= this.tune.deadMs);
    if (mine && s.claims.size < 2) return;
    this.promote(s, dead);
  }

  // Takes over from a relay that is gone: epoch + 1, naming me in its place, and a new standby from the order of succession
  private promote(s: Session, dead: string): void {
    const a = s.assign!;
    this.markDead(s, dead);
    let primary = a.primary;
    let cascade = a.cascade.filter(k => k !== dead);
    if (dead === a.primary) primary = this.callKey;
    else if (1 + cascade.length < MAX_RELAYS || a.cascade.includes(dead)) cascade = [...cascade, this.callKey];
    const roster = this.rosterKeys(s);
    const taken = new Set([primary, ...cascade]);
    const standby = a.cands.find(k => !taken.has(k) && k !== dead && roster.has(k) && !this.dead(s, k)) ?? '';
    const cands = [...new Set([primary, ...cascade, standby, ...a.cands.filter(k => k !== dead)].filter(Boolean))].slice(0, 5);
    this.stats.promotions++;
    this.note(s, `taking over from ${this.short(dead)}`);
    s.claims.clear();
    this.adoptAssign(s, this.signAssign(s, { epoch: a.epoch + 1, primary, standby, cascade, cands, rung: a.rung, cap: a.cap }));
  }

  // ─── Member side: finding a relay, the standby, the peers, failing over ─────

  // Opens a link to a relay and attaches with a role; resolves when the relay says attachOk, null when it does not (or is full).
  // register runs before anything else is read from the link, so no packet that follows the answer is lost.
  // ms: how long it may take. Opening a link to a relay is a DHT connection: finding it, hole punching through both routers, the
  // encrypted handshake, and only then the attach. That takes 1 to 4 seconds behind a strict router or on a slow line, and a limit of
  // 1.5 s for all of it cut the punch off half way: the link never came, the relay was written down as unreachable (and left out of
  // the election, as a relay that "cannot be reached" from someone who only had a slow start), and the next try began the punch again.
  private dialRelay(s: Session, key: string, role: AttachRole, dead = '', register?: (l: Link) => void, ms = this.tune.dialMs): Promise<Link | null> {
    return new Promise(resolve => {
      let socket: DhtSocket;
      try { socket = this.o.dht.connect(unhex(key), { keyPair: this.o.keyPair }); } catch { return resolve(null); }
      const link: Link = { socket, key, reader: new FrameReader(), id: -1, hello: true, left: false, kind: 'out', role, heard: this.now() };
      let done = false;
      const settle = (l: Link | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (l) { s.deadRelays.delete(key); register?.(l); } else if (!socket.destroyed) socket.destroy();
        resolve(l);
      };
      const timer = unref(setTimeout(() => settle(null), ms));
      socket.on('error', () => {});
      socket.on('data', (chunk: Buffer) => {
        link.heard = this.now();
        const frames = link.reader.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if (!frames) return void socket.destroy();
        for (const f of frames) {
          if (socket.destroyed || this.s !== s) return;
          if (!done) {
            if (f.type === GROUP.attachOk) settle(link);
            else if (f.type === GROUP.attachFull) settle(null);
            continue;
          }
          this.onMemberFrame(s, link, f.type, f.payload);
        }
      });
      socket.once('open', () => {
        if (this.s !== s || s.closing) return void socket.destroy();
        socket.write(encodeGroupJson(GROUP.attach, { callId: s.callId, role, epoch: s.assign?.epoch ?? 0, ...(dead && { dead }), muted: this.mine.muted, deafened: this.mine.deafened }));
      });
      socket.once('close', () => { settle(null); if (done && link.kind === 'out') this.onOutClose(s, link); });
    });
  }

  // A link I dialed has closed (or was found dead)
  private onOutClose(s: Session, l: Link): void {
    if (this.s !== s || s.closing || l.left) return;
    l.dead = true;
    this.note(s, `link to ${this.short(l.key)} closed (${l.role ?? l.kind}${s.media === l ? ', carried my audio' : ''})`);
    if (s.media === l) { s.media = undefined; this.failover(s, l.key); }
    else if (s.standby === l) { s.standby = undefined; this.markDead(s, l.key, 5000); unref(setTimeout(() => this.reconcileLinks(s), 300)); }
    else if (l.role === 'peer' && s.peers.get(l.key) === l) { s.peers.delete(l.key); unref(setTimeout(() => this.reconcileLinks(s), 500)); }
  }

  private onAttachOk(s: Session, link: Link): void {
    if (link === s.link && s.claimWait) { const w = s.claimWait; s.claimWait = undefined; w(true); }
  }

  private onAttachFull(s: Session, link: Link, payload: Uint8Array): void {
    const f = parseFull(payload);
    if (link === s.link) {
      if (f.reason === 'full' || f.reason === 'norelay') return void this.finish(s, f.reason);
      // 'room': no slot on the admin for my audio
      s.viaControl = false;
      if (s.claimWait) { const w = s.claimWait; s.claimWait = undefined; w(false); }
      this.reconcileLinks(s);
      return;
    }
    if (link === s.media) { s.media = undefined; link.left = true; link.socket.destroy(); this.markDead(s, link.key, 5000); this.failover(s, link.key); }
  }

  // Keeps what I need linked: a relay for my audio (unless I am one), the standby, and the other relays when I am one
  private reconcileLinks(s: Session): void {
    if (this.s !== s || s.closing || s.state !== 'active' || !s.assign) return;
    if (this.relaying(s)) {
      // I carry the media myself: no relay for me, no standby; my control link does not carry audio
      for (const l of [s.media, s.standby]) if (l) { l.left = true; l.socket.destroy(); }
      s.media = s.standby = undefined;
      if (s.viaControl && s.link && !s.link.socket.destroyed) { s.viaControl = false; s.link.socket.write(encodeGroupJson(GROUP.attach, { callId: s.callId, role: 'standby', epoch: s.assign.epoch, muted: this.mine.muted, deafened: this.mine.deafened })); }
      this.ensurePeers(s);
      return;
    }
    for (const p of s.peers.values()) p.socket.destroy();
    s.peers.clear();
    const set = relaySet(s.assign);
    const cur = this.mediaKey(s);
    if (!(cur && set.includes(cur)) && !s.attaching && !s.recovering) void this.attachBest(s, set);
    this.ensureStandby(s);
  }

  // The relays of the cascade are all linked: the one with the lower key dials
  private ensurePeers(s: Session): void {
    const set = relaySet(s.assign!);
    for (const [k, l] of s.peers) if (!set.includes(k) || l.socket.destroyed) { l.left = true; l.socket.destroy(); s.peers.delete(k); }
    for (const k of set) {
      if (k === this.callKey || s.peers.has(k) || s.peering.has(k) || !dialsPeer(this.callKey, k)) continue;
      s.peering.add(k);
      void this.dialRelay(s, k, 'peer', '', l => { s.peers.set(k, l); }).finally(() => { s.peering.delete(k); });
    }
  }

  private ensureStandby(s: Session): void {
    const want = s.assign!.standby;
    const have = s.standby;
    if (!want || want === this.callKey || want === this.mediaKey(s) || this.relaying(s)) {
      if (have) { have.left = true; have.socket.destroy(); s.standby = undefined; }
      return;
    }
    if (have && have.key === want && !have.socket.destroyed) return;
    if (have) { have.left = true; have.socket.destroy(); s.standby = undefined; }
    if (s.standbyDialing === want || this.dead(s, want)) return;
    s.standbyDialing = want;
    void this.dialRelay(s, want, 'standby', '', l => { s.standby = l; }).finally(() => { if (s.standbyDialing === want) s.standbyDialing = undefined; });
  }

  // The relay in the set that answers first and has room: lowest round trip first. The admin is reached over the control link.
  private async attachBest(s: Session, set: string[]): Promise<void> {
    s.attaching = true;
    try {
      // The ones not given up on first (the fastest first), then, as a last resort, the ones that were: a relay that is the only one
      // there is must never be left alone because of one bad moment
      const order = set.filter(k => k !== this.callKey).sort((a, b) => Number(this.dead(s, a)) - Number(this.dead(s, b)) || (s.rtt.get(a) ?? 1e9) - (s.rtt.get(b) ?? 1e9) || set.indexOf(a) - set.indexOf(b));
      for (const key of order) {
        if (this.s !== s || s.closing || s.state !== 'active') return;
        if (key === s.admin && s.role === 'member') {
          if (!s.link || s.link.socket.destroyed || !(await this.claimControl(s))) continue;
          const old = s.media;
          s.media = undefined; s.viaControl = true;
          if (old) { old.left = true; old.socket.destroy(); }
          return;
        }
        const l = await this.dialRelay(s, key, 'member', '', nl => {
          const old = s.media;
          s.media = nl; s.viaControl = false;
          if (old && old !== nl) { old.left = true; old.socket.destroy(); }
          // The admin keeps sending the room's audio to a control link that has not said otherwise
          if (s.link && !s.link.socket.destroyed) s.link.socket.write(encodeGroupJson(GROUP.attach, { callId: s.callId, role: 'standby', epoch: s.assign?.epoch ?? 0, muted: this.mine.muted, deafened: this.mine.deafened }));
        });
        if (l) return;
        s.fail.add(key);
      }
    } finally {
      s.attaching = false;
      if (this.s === s && !s.closing && !this.mediaKey(s) && !this.relaying(s)) unref(setTimeout(() => this.reconcileLinks(s), 500));
    }
  }

  // Asks the admin, over the control link, to carry my audio
  private claimControl(s: Session): Promise<boolean> {
    return new Promise(resolve => {
      const t = unref(setTimeout(() => { s.claimWait = undefined; resolve(false); }, this.tune.attachMs));
      s.claimWait = ok => { clearTimeout(t); resolve(ok); };
      s.link!.socket.write(encodeGroupJson(GROUP.attach, { callId: s.callId, role: 'member', epoch: s.assign?.epoch ?? 0, muted: this.mine.muted, deafened: this.mine.deafened }));
    });
  }

  // The relay that carried my audio stopped answering: the standby takes over at once, else the next of the order of succession
  private failover(s: Session, dead: string): void {
    if (this.s !== s || s.closing || s.recovering || this.relaying(s)) return;
    // The standby sees the relay go for itself: it takes over without waiting to be asked
    if (s.assign?.standby === this.callKey && s.serving && s.state === 'active') { this.stats.failovers++; this.promote(s, dead); return; }
    s.recovering = true;
    this.stats.failovers++;
    this.note(s, `the relay ${this.short(dead)} stopped answering: looking for another`);
    this.markDead(s, dead);
    void this.recover(s, dead).catch(() => {}).finally(() => { s.recovering = false; this.reconcileLinks(s); });
  }

  private async recover(s: Session, dead: string): Promise<void> {
    const sb = s.standby;
    if (sb && !sb.socket.destroyed && !sb.dead && sb.key !== dead) {
      // Already linked: my audio goes to it from this moment. Its answer comes on the link (a refusal sends me down the list).
      s.standby = undefined;
      sb.role = 'member';
      s.media = sb;
      s.viaControl = false;
      sb.socket.write(encodeGroupJson(GROUP.attach, { callId: s.callId, role: 'member', epoch: s.assign?.epoch ?? 0, dead, muted: this.mine.muted, deafened: this.mine.deafened }));
      return;
    }
    // The ones not given up on first; then, as a last resort, the ones that were (the one that just failed included): a call with a
    // single possible relay has nowhere else to go, and that relay is usually back within a second
    const tried = new Set<string>();
    for (const pass of [0, 1]) {
      for (const key of s.assign?.cands ?? []) {
        if (this.s !== s || s.closing) return;
        if (key === this.callKey || tried.has(key)) continue;
        if ((key === dead || this.dead(s, key)) !== (pass === 1)) continue;
        tried.add(key);
        if (key === s.admin && s.role === 'member') {
          if (s.link && !s.link.socket.destroyed) { s.viaControl = true; s.link.socket.write(encodeGroupJson(GROUP.attach, { callId: s.callId, role: 'member', epoch: s.assign?.epoch ?? 0, dead, muted: this.mine.muted, deafened: this.mine.deafened })); return; }
          continue;
        }
        const l = await this.dialRelay(s, key, 'member', key === dead ? '' : dead, nl => { s.media = nl; s.viaControl = false; }, this.tune.attachMs * 2);
        if (l) return;
        this.markDead(s, key, 5000);
      }
    }
  }

  // Cuts every relay link of a call (it is over for me)
  private stopRelayLinks(s: Session): void {
    for (const l of [s.media, s.standby, ...s.rlinks.values(), ...s.peers.values()]) if (l) { l.left = true; l.socket.destroy(); }
    s.media = s.standby = undefined;
    s.rlinks.clear(); s.peers.clear();
    const server = s.serving;
    s.serving = undefined;
    server?.close().catch(() => {});
  }

  // ─── Both ───────────────────────────────────────────────────────────────────

  // Member: leave the call. Admin: that ends it for everyone.
  leave(): boolean {
    const s = this.s;
    if (!s) return false;
    // The admin leaving does not end the call: it goes on under another member (when there is one to take it)
    if (s.role === 'admin') return this.handoff(s) || this.end();
    if (s.state === 'ringing') { this.decline(); return true; }
    if (s.link && !s.link.socket.destroyed) s.link.socket.write(encodeGroupFrame(GROUP.leave));
    this.finish(s, 'left');
    return true;
  }

  setMute(muted: boolean, deafened: boolean): void {
    const d = deafened || this.forced.deafened;
    this.mine = { muted: muted || this.forced.muted || d, deafened: d };
    const s = this.s;
    if (!s || s.state !== 'active') return;
    if (s.role === 'admin') {
      const me = s.members.get(this.callKey)?.id ?? 0;
      s.muted.set(me, { ...this.mine });
      this.broadcast(s, encodeGroupJson(GROUP.state, { id: me, ...this.mine }));
    } else if (s.link && !s.link.socket.destroyed) {
      const me = s.roster?.members.find(m => m.key === this.callKey);
      if (me) s.muted.set(me.id, { ...this.mine });
      s.link.socket.write(encodeGroupJson(GROUP.state, this.mine));
    }
    // The relay that carries me (and the standby) needs to know whom not to send to
    for (const l of [s.media, s.standby]) if (l && !l.socket.destroyed) l.socket.write(encodeGroupJson(GROUP.state, this.mine));
    this.host.changed();
  }

  // A moderation command from a member who is allowed (checked by electron/group-hub.ts): mute, deafen, lift them, or leave this group's call
  applyMod(groupId: string, op: 'mute' | 'unmute' | 'deafen' | 'undeafen' | 'kickCall'): boolean {
    const s = this.s;
    if (!s || s.group?.id !== groupId) return false;
    if (op === 'kickCall') {
      const ok = this.leave();
      if (this.lastEnd) this.lastEnd = { ...this.lastEnd, reason: 'kicked' };
      this.host.changed();
      return ok;
    }
    if (op === 'mute') this.forced.muted = true;
    else if (op === 'deafen') this.forced.deafened = true;
    else if (op === 'unmute') this.forced.muted = false;
    else this.forced.deafened = false;
    this.setMute(this.mine.muted, this.mine.deafened);
    this.host.changed();
    return true;
  }

  // Ends my part: timers stop, links close, and the page is told why
  private finish(s: Session, reason: P2pGroupEndReason): void {
    if (this.s !== s) return;
    this.s = null;
    s.closing = true;
    for (const t of [s.ringTimer, s.joinTimer, s.lostTimer, s.planSoon]) clearTimeout(t);
    clearInterval(s.beatTimer); clearInterval(s.capsTimer); clearInterval(s.planTimer);
    this.stopRelayLinks(s);
    this.wipe(s);
    if (s.burst) clearInterval(s.burst.timer);
    s.burst = undefined;
    for (const inv of s.invitees.values()) clearTimeout(inv.timer);
    const link = s.link;
    if (link) {
      s.link = undefined;
      // Whatever was written last (a goodbye) is flushed before the link is cut
      link.socket.end();
      unref(setTimeout(() => link.socket.destroy(), 1000));
    }
    this.lastEnd = { callId: s.callId, name: s.name, reason };
    this.forced = { muted: false, deafened: false };
    this.host.changed();
    if (s.state === 'active' && (reason === 'ended' || reason === 'lost' || reason === 'norelay')) this.handOver(s, false);
  }

  // A call of a saved group without its host does not end: the people still in it are told to pass it on (electron/group-hub.ts)
  private handOver(s: Session, staying: boolean): void {
    if (!s.group || s.role !== 'member' || !s.roster) return;
    const successors = s.roster.members.map(m => m.key).filter(k => k !== s.admin);
    this.host.handover?.({ groupId: s.group.id, callId: s.callId, name: s.name, successors, staying, ...(s.group.channel && { channel: s.group.channel }), ...(s.since !== undefined && { since: s.since }) });
  }

  // The call of a saved group that I am in without its host
  hostlessGroup(): string | null { return this.s?.group && this.s.adminGone ? this.s.group.id : null; }

  async stop(): Promise<void> {
    this.leave();
    await this.closing;
  }

  // ─── State for the page ─────────────────────────────────────────────────────

  // Who carries my audio, who is attached to me, and which other relays I am linked to
  private topology(s: Session): { via: string; attached: string[]; peerRelays: string[] } {
    const alive = (l?: Link): l is Link => !!l && !l.socket.destroyed;
    const relaying = this.relaying(s);
    const via = relaying ? this.callKey : s.viaControl ? s.admin : alive(s.media) ? s.media.key : '';
    const attached = relaying ? [...new Set([...this.mediaLinks(s)].filter(l => !l.socket.destroyed).map(l => l.key))] : [];
    const peerRelays = relaying ? [...s.peers.values()].filter(alive).map(l => l.key) : [];
    return { via, attached, peerRelays };
  }

  snapshot(): P2pGroupCall | null {
    const s = this.s;
    if (!s) return null;
    const roster = s.roster;
    const members = (roster?.members ?? []).map(m => {
      const friend = m.key === this.callKey ? undefined : this.host.friendOfCallKey(m.key);
      const mute = s.muted.get(m.id);
      const music = s.music.get(m.id);
      return { id: m.id, key: m.key, ...(friend && { friend }), name: m.name, muted: mute?.muted === true, deafened: mute?.deafened === true, ...(music && { music }) };
    });
    return {
      callId: s.callId, name: s.name, role: s.role, state: s.state, relay: s.assign?.primary ?? s.relay,
      relays: s.assign ? relaySet(s.assign) : [s.relay], standby: s.assign?.standby ?? '', iRelay: this.relaying(s),
      rung: s.assign?.rung ?? 3, cap: s.cap, capKnown: s.role === 'admin' ? (s.plan?.measured ?? false) : (s.assign?.rung ?? 3) !== 3 || s.cap !== INITIAL_CAP, adminGone: s.adminGone,
      ...(s.inviter && { inviter: s.inviter }),
      ...(s.group && { groupId: s.group.id }), ...(s.group?.channel && { channel: s.group.channel }), admin: s.admin,
      ...((this.forced.muted || this.forced.deafened) && { forced: { ...this.forced } }),
      me: roster?.members.find(m => m.key === this.callKey)?.id ?? -1,
      v: roster?.v ?? 0,
      keyed: !!s.keys.cur && (s.role === 'admin' || !!s.mls?.joined),
      epoch: s.keys.cur ? Number(s.keys.cur.epoch) : -1,
      warnings: [...s.warnings],
      members,
      invites: [...s.invitees.values()].map(i => ({ key: i.friend, name: i.name, state: i.state })),
      ...this.topology(s)
    };
  }
}
