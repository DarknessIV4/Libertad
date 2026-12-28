// Group calls over HyperDHT: what the members and the relay say to each other. The logic is in electron/group-core.ts;
// this file is the wire only and imports nothing from Node, so the page can use it too.
//
// A group link is an encrypted HyperDHT stream between a member and the relay, dialed with the member's call key (a second key
// pair derived from the identity, see callKeySeed in electron/p2p-core.ts). It uses the same framing as a friend link,
// [length u32 BE][type u8][payload] (FrameReader in p2p-wire.ts), with its own type numbers. Control frames carry JSON.
//
// The invite and its answer travel over the friend link (P2P.gcallInvite, P2P.gcallReply); everything else travels over group links.
import { FrameReader, MAX_NAME, MAX_SIGNAL, SIGNAL_CHANNEL, decodeJson } from './p2p-wire.ts';

export { FrameReader, decodeJson };

export const GROUP = {
  hello: 1,       // joiner -> relay, right after connecting: { callId, name, proof }
  roster: 2,      // admin-signed member list with a version number
  caps: 3,        // capability report (Step 4)
  assign: 4,      // relay assignment (Step 4)
  attach: 5,      // slot on a relay (Step 4)
  attachOk: 6,
  attachFull: 7,
  mls: 8,         // MLS messages: key packages, commits, welcomes and their answers (see MLS below)
  audio: 9,       // media frames (Step 2)
  state: 10,      // { muted, deafened } from a member; { id, muted, deafened } from the relay
  ping: 11,       // liveness and round-trip time (Step 4)
  pong: 12,
  leave: 13,      // graceful exit of a member
  chat: 14,       // reserved
  sig: 15,        // setup messages for what a member shares in the call (screen, camera, Watch Together), see Signals below
  probe: 16,      // Step 4: the paced burst that measures a member's upload (see Probe below)
  grant: 17,      // admin -> a member who has just been let in, in a call that belongs to a saved group: the group itself (see Saved groups below)
  takeover: 18,   // leaving admin -> the member who takes over: what only the admin held (the call's secret, the member numbers); only on the control link
  handoff: 19,    // leaving admin -> every member, signed: the call goes on under this member as admin
  music: 20       // { name } from a member; { id, name } from the relay: what the member plays as music in the call ('' when nothing); not tied to mute or deafen
} as const;
export type GroupType = typeof GROUP[keyof typeof GROUP];

// The most a roster may hold. How many a call takes at any moment is decided by the relays it has (electron/group-core.ts, planRelays):
// about 10 through one relay, and up to this many through cascaded relays once the scale test has passed on the build being shipped.
export const MAX_GROUP = 100;

export function encodeGroupFrame(type: GroupType, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  new DataView(out.buffer).setUint32(0, 1 + payload.length);
  out[4] = type;
  out.set(payload, 5);
  return out;
}

const GROUP_ENC = new TextEncoder();
export const encodeGroupJson = (type: GroupType, value: unknown): Uint8Array =>
  encodeGroupFrame(type, GROUP_ENC.encode(JSON.stringify(value)));

// ─── MLS (type 8) ─────────────────────────────────────────────────────────────

// [0] kind  [1..4] ref u32  [5..] body. The relay orders these and passes them on; it can not read a commit and can not make one.
//   keyPackage  member -> relay   ref 0       body: an MLS message holding the member's KeyPackage
//   commit      member -> relay   ref 0       body: an MLS message (a commit made by a member, see group-core.ts)
//   commit      relay -> members  ref = n     body: the same, as number n in the call's order (1, 2, 3 ...)
//   welcome     relay -> joiner   ref = n     body: an MLS Welcome that carries the ratchet tree; the joiner is at the epoch after commit n
//   ack         relay -> member   ref = n     the commit I made is number n
//   reject      relay -> member   ref 0       the commit I made did not extend the epoch the relay is at: it is void
//   sync        member -> relay   ref = n     I have applied commits up to n: send what came after (and my welcome, if I never got it)
//   synced      relay -> member   ref = n     that is everything up to commit n: you are up to date
export const MLS_KIND = { keyPackage: 1, commit: 2, welcome: 3, ack: 4, reject: 5, sync: 6, synced: 7 } as const;
export type MlsKind = typeof MLS_KIND[keyof typeof MLS_KIND];
// A whole frame is at most 64 KiB; a welcome with the ratchet tree of a large room is the largest thing sent
export const MAX_MLS_BODY = 60000;
export interface MlsFrame { kind: MlsKind; ref: number; body: Uint8Array }

export function encodeMls(kind: MlsKind, ref = 0, body: Uint8Array = new Uint8Array(0)): Uint8Array {
  const payload = new Uint8Array(5 + body.length);
  payload[0] = kind;
  new DataView(payload.buffer).setUint32(1, ref >>> 0);
  payload.set(body, 5);
  return encodeGroupFrame(GROUP.mls, payload);
}

export function decodeMls(payload: Uint8Array): MlsFrame | null {
  if (payload.length < 5 || payload.length > 5 + MAX_MLS_BODY) return null;
  const kind = payload[0];
  if (kind < MLS_KIND.keyPackage || kind > MLS_KIND.synced) return null;
  const ref = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(1);
  return { kind: kind as MlsKind, ref, body: payload.slice(5) };
}

// ─── Signals (type 15) ────────────────────────────────────────────────────────

// [0..1] peer (the roster id)  [2] channel (SIGNAL_CHANNEL)  [3..] the packet, the same bytes a Mumble server would carry as plugin data.
// Over a member's control link to the admin the peer is who the packet is FOR; over the admin's link to a member it is who it is FROM
// (the admin writes it, so a member cannot claim to be someone else). Only the admin forwards: the pictures and the sound themselves go
// straight between the computers over WebRTC, as in a friend call, so this carries only the few small messages that set them up.
export const SIG_HEADER = 3;

export function groupSigPayload(peer: number, channel: number, packet: Uint8Array): Uint8Array {
  const out = new Uint8Array(SIG_HEADER + packet.length);
  new DataView(out.buffer).setUint16(0, peer & 0xffff);
  out[2] = channel;
  out.set(packet, SIG_HEADER);
  return out;
}

export function decodeGroupSig(payload: Uint8Array): { peer: number; channel: number; packet: Uint8Array } | null {
  if (payload.length <= SIG_HEADER || payload.length > SIG_HEADER + MAX_SIGNAL) return null;
  const channel = payload[2];
  if (channel !== SIGNAL_CHANNEL.share && channel !== SIGNAL_CHANNEL.watch && channel !== SIGNAL_CHANNEL.draw) return null;
  return { peer: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint16(0), channel, packet: payload.slice(SIG_HEADER) };
}

// ─── Audio (type 9) ───────────────────────────────────────────────────────────

// [0] flags  [1..2] sender (the roster id)  [3..6] seq  [7..10] frame (the engine's 10 ms counter)  [11] level  [12..13] epoch  [14..] sealed Opus
// The header stays in the clear (the relay needs the sender, the flags and the level) and is authenticated as the additional data of
// the frame. What follows it is the Opus packet encrypted with the sender's key of that epoch (electron/group-frames.ts) with its
// 16-byte tag at the end. epoch is the low 16 bits of the MLS epoch the frame was sealed in.
export const AUDIO_HEADER = 14;
export const AUDIO_TAG = 16;
// The most the sealed part may be (an Opus packet is far smaller); a packet of Opus may be this much less the tag
export const MAX_GROUP_OPUS = 4000;
// music: the frame is the member's music (the soundboard), a stream of its own beside their voice: it has its own place in the relay and its own decoder at the listener
// fx: the frame is a sound effect the member plays (the soundboard's Effects), a third stream of its own, apart from the voice and from the music: its own place in the relay,
// its own decoder, and a volume and mute of its own at each listener. No name of it is told to the call.
export const AUDIO_FLAG = { last: 1, keepalive: 2, music: 4, fx: 8 } as const;

// The longest name of music that is passed on
export const MAX_MUSIC_NAME = 120;
export const cleanMusicName = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_MUSIC_NAME) : '';

// opus: what follows the header. On the wire in a call that is the sealed packet (ciphertext and tag); the member code opens it.
export interface GroupAudio { flags: number; sender: number; seq: number; frame: number; level: number; epoch: number; opus: Uint8Array }

// Input level in dBFS (0 loudest, down to -100) as the header's byte: 0 loudest to 127 quietest
export const levelByte = (db: number): number => Number.isFinite(db) ? Math.max(0, Math.min(127, Math.round(-db))) : 127;

export function groupAudioPayload(a: GroupAudio): Uint8Array {
  const out = new Uint8Array(AUDIO_HEADER + a.opus.length);
  const v = new DataView(out.buffer);
  out[0] = a.flags & 0xff;
  v.setUint16(1, a.sender & 0xffff);
  v.setUint32(3, a.seq >>> 0);
  v.setUint32(7, a.frame >>> 0);
  out[11] = a.level & 0x7f;
  v.setUint16(12, a.epoch & 0xffff);
  out.set(a.opus, AUDIO_HEADER);
  return out;
}

export const encodeGroupAudio = (a: GroupAudio): Uint8Array => encodeGroupFrame(GROUP.audio, groupAudioPayload(a));

export function decodeGroupAudio(payload: Uint8Array): GroupAudio | null {
  if (payload.length < AUDIO_HEADER || payload.length > AUDIO_HEADER + MAX_GROUP_OPUS) return null;
  const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    flags: payload[0], sender: v.getUint16(1), seq: v.getUint32(3), frame: v.getUint32(7), level: payload[11] & 0x7f, epoch: v.getUint16(12),
    opus: payload.slice(AUDIO_HEADER)
  };
}

// ─── Step 4: attaching to a relay, liveness, the upload probe ──────────────────

// A member says what it wants of a relay by the role it attaches with:
//   member   carry my audio and send me the room's (a claim on one of the relay's slots)
//   standby  keep an idle link ready; nothing is sent to me until I attach again as a member (failover)
//   peer     I am a relay of this call too (cascade): the loudest of my own senders will come across this link
//   probe    a short look at whether you can be reached and how fast; the link closes by itself
export type AttachRole = 'member' | 'standby' | 'peer' | 'probe';
// dead: the relay I was attached to that stopped answering (failover only). muted and deafened are the state I start with.
export interface GroupAttach { callId: string; role: AttachRole; epoch: number; dead: string; muted: boolean; deafened: boolean }

export function parseAttach(payload: Uint8Array): GroupAttach | null {
  const o = decodeJson(payload);
  const callId = cleanCallId(o?.callId);
  const role = o?.role;
  if (!o || !callId || (role !== 'member' && role !== 'standby' && role !== 'peer' && role !== 'probe')) return null;
  const epoch = typeof o.epoch === 'number' && Number.isInteger(o.epoch) && o.epoch >= 0 ? o.epoch : 0;
  return { callId, role, epoch, dead: o.dead === undefined ? '' : cleanCallKey(o.dead), muted: o.muted === true, deafened: o.deafened === true };
}

// attachFull also carries the reason a join is refused, and is the one frame the admin sends to say why a call is over for you
export type FullReason = 'room' | 'full' | 'norelay';
export function parseFull(payload: Uint8Array): { reason: FullReason; cap: number } {
  const o = decodeJson(payload);
  const reason = o?.reason === 'full' || o?.reason === 'norelay' ? o.reason : 'room';
  return { reason, cap: typeof o?.cap === 'number' && Number.isFinite(o.cap) ? Math.max(0, Math.min(100000, Math.floor(o.cap))) : 0 };
}

// ping and pong carry a counter and nothing else: [seq u32]. Liveness is "something arrived lately", so any frame counts, not only these.
export function encodePing(type: typeof GROUP.ping | typeof GROUP.pong, seq: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, seq >>> 0);
  return encodeGroupFrame(type, b);
}
export const decodePing = (payload: Uint8Array): number | null => payload.length === 4 ? new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0) : null;

// The upload probe: [phase u8] 1 = data ([seq u16] then padding), 2 = end of the burst, 3 = result ([kbps u32][bytes u32], from the receiver)
export const PROBE = { data: 1, end: 2, result: 3 } as const;
export const encodeProbeData = (seq: number, size: number): Uint8Array => {
  const b = new Uint8Array(Math.max(3, size));
  b[0] = PROBE.data;
  new DataView(b.buffer).setUint16(1, seq & 0xffff);
  return encodeGroupFrame(GROUP.probe, b);
};
export const encodeProbeEnd = (): Uint8Array => encodeGroupFrame(GROUP.probe, new Uint8Array([PROBE.end]));
export function encodeProbeResult(kbps: number, bytes: number): Uint8Array {
  const b = new Uint8Array(9);
  b[0] = PROBE.result;
  const v = new DataView(b.buffer);
  v.setUint32(1, Math.max(0, Math.min(0xffffffff, Math.round(kbps))));
  v.setUint32(5, Math.max(0, Math.min(0xffffffff, bytes)));
  return encodeGroupFrame(GROUP.probe, b);
}

// ─── Who is forwarded ─────────────────────────────────────────────────────────

export interface ActiveSetOptions {
  max?: number;        // speakers heard at once (3)
  hardMax?: number;    // including those who were just pushed out and are still held (4)
  holdMs?: number;     // a speaker stays in this long after the last packet (300)
  margin?: number;     // how much louder (dB) a newcomer has to be than the weakest to take a place (6)
  smoothMs?: number;   // the time constant of the level smoothing (200)
}

// The relay's choice of whom to forward: the loudest few. The caller passes the time (a monotonic clock in milliseconds), so this
// holds no clock of its own and is tested with a made-up one.
export class ActiveSet {
  private max: number; private hardMax: number; private holdMs: number; private margin: number; private smoothMs: number;
  // loud: smoothed level in dB (higher is louder); out: when the sender was pushed out by a louder one (held a moment more)
  private who = new Map<number, { loud: number; seen: number; out?: number }>();
  private heard = new Map<number, { loud: number; seen: number }>();

  constructor(o: ActiveSetOptions = {}) {
    this.max = o.max ?? 3; this.hardMax = o.hardMax ?? 4; this.holdMs = o.holdMs ?? 300; this.margin = o.margin ?? 6; this.smoothMs = o.smoothMs ?? 200;
  }

  // A packet came in: the sender's smoothed level follows it
  hear(sender: number, levelByte: number, now: number): void {
    const db = -levelByte;
    const prev = this.heard.get(sender);
    const loud = !prev || now - prev.seen > 1000 ? db : prev.loud + (db - prev.loud) * (1 - Math.exp(-(now - prev.seen) / this.smoothMs));
    this.heard.set(sender, { loud, seen: now });
    const e = this.who.get(sender);
    if (e) { e.loud = loud; e.seen = now; }
    if (this.heard.size > 64) for (const [id, h] of this.heard) if (now - h.seen > 1000) this.heard.delete(id);
  }

  private prune(now: number): void {
    for (const [id, e] of this.who) if (now - e.seen > this.holdMs || (e.out !== undefined && now - e.out > this.holdMs)) this.who.delete(id);
  }

  // Whether this sender's packet is forwarded now. Call after hear().
  admit(sender: number, now: number): boolean {
    this.prune(now);
    const mine = this.who.get(sender);
    if (mine && mine.out === undefined) return true;
    const loud = this.heard.get(sender)?.loud ?? -127;
    const live = [...this.who].filter(([, e]) => e.out === undefined);
    if (live.length < this.max) {
      // A sender who was pushed out and is back takes a free place again
      this.who.set(sender, { loud, seen: now });
      this.trim();
      return true;
    }
    let weakest = live[0];
    for (const x of live) if (x[1].loud < weakest[1].loud) weakest = x;
    if (loud < weakest[1].loud + this.margin) return !!mine;   // pushed out earlier: still held for a moment
    weakest[1].out = now;
    this.who.set(sender, { loud, seen: now });
    this.trim();
    return true;
  }

  // Never more than hardMax at once: the ones held longest give way
  private trim(): void {
    while (this.who.size > this.hardMax) {
      let oldest: [number, { out?: number }] | null = null;
      for (const x of this.who) if (x[1].out !== undefined && (!oldest || x[1].out < oldest[1].out!)) oldest = x;
      if (!oldest) return;
      this.who.delete(oldest[0]);
    }
  }

  // The sender left the call
  forget(sender: number): void { this.who.delete(sender); this.heard.delete(sender); }
  get size(): number { return this.who.size; }
  has(sender: number): boolean { return this.who.has(sender); }
}

// ─── Plain values ─────────────────────────────────────────────────────────────

const HEX = (bytes: number) => new RegExp(`^[0-9a-f]{${bytes * 2}}$`);
const CALL_ID = HEX(16);
const KEY = HEX(32);
const MAC = HEX(32);
const SIG = HEX(64);

export const cleanCallId = (v: unknown): string => typeof v === 'string' && CALL_ID.test(v) ? v : '';
// A call key, like a friend code: the 32-byte public key as 64 hex characters
export const cleanCallKey = (v: unknown): string => typeof v === 'string' && KEY.test(v) ? v : '';
// A saved group's id: 16 bytes as 32 hex characters (made from its secret, see electron/group-store.ts)
export const cleanGroupId = (v: unknown): string => typeof v === 'string' && CALL_ID.test(v) ? v : '';
export const cleanGroupSecret = (v: unknown): string => typeof v === 'string' && KEY.test(v) ? v : '';
export const cleanMac = (v: unknown): string => typeof v === 'string' && MAC.test(v) ? v : '';
// eslint-disable-next-line no-control-regex
export const cleanMemberName = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME) : '';

export const unhex = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};
export const toHex = (b: Uint8Array): string => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');

// ─── The invite and its answer (over the friend link) ─────────────────────────

// relayKey is the call key to dial. In this version it is also the admin's call key, which is how the roster is verified.
// from is the inviter's friend code: it travels over a friend link only, never over a group link.
// groupId: set when the call belongs to a saved group (see Saved groups below); the token is then the one made from the group's secret
export interface GroupInvite { callId: string; name: string; relayKey: string; from: string; token: string; groupId?: string }
export type GroupInviteMsg = ({ cancel?: false } & GroupInvite) | { cancel: true; callId: string };

export function parseInvite(payload: Uint8Array): GroupInviteMsg | null {
  const o = decodeJson(payload);
  const callId = cleanCallId(o?.callId);
  if (!o || !callId) return null;
  if (o.cancel === true) return { cancel: true, callId };
  const relayKey = cleanCallKey(o.relayKey);
  const from = cleanCallKey(o.from);
  const token = cleanMac(o.token);
  if (!relayKey || !from || !token) return null;
  const groupId = cleanGroupId(o.groupId);
  return { callId, name: cleanMemberName(o.name), relayKey, from, token, ...(groupId && { groupId }) };
}

export interface GroupReply { callId: string; accept: boolean; busy: boolean }
export function parseReply(payload: Uint8Array): GroupReply | null {
  const o = decodeJson(payload);
  const callId = cleanCallId(o?.callId);
  return o && callId ? { callId, accept: o.accept === true, busy: o.busy === true } : null;
}

// ─── Hello (group link) ───────────────────────────────────────────────────────

// proof = HMAC(token, relayKey || ownCallKey), hex. The token only the invitee and the admin hold: HMAC(inviteSecret, callId || inviteeCallKey).
// caps (Step 4): what the joiner is, so the admin can tell whether the room still fits before it lets the joiner in; it is parsed
// and clamped by parseCaps (group-relay.ts), not here
export interface GroupHello { callId: string; name: string; proof: string; caps?: unknown }
export function parseHello(payload: Uint8Array): GroupHello | null {
  const o = decodeJson(payload);
  const callId = cleanCallId(o?.callId);
  const proof = cleanMac(o?.proof);
  return o && callId && proof ? { callId, name: cleanMemberName(o.name), proof, ...(o.caps !== undefined && { caps: o.caps }) } : null;
}

// ─── Roster ───────────────────────────────────────────────────────────────────

export interface RosterMember { id: number; key: string; name: string }
// ended: the admin ended the call; members is empty then
export interface GroupRoster { callId: string; v: number; admin: string; ended: boolean; members: RosterMember[]; sig: string }

// What the admin signs. A fixed layout, so every machine produces the same bytes from the same roster. There is no time in it:
// freshness is the version number alone.
export function rosterBytes(r: Omit<GroupRoster, 'sig'>): Uint8Array {
  const body = JSON.stringify([r.callId, r.v, r.admin, r.ended ? 1 : 0, r.members.map(m => [m.id, m.key, m.name])]);
  return new TextEncoder().encode(`libertad/group/roster/v1\n${body}`);
}

// A roster from the wire. Nothing is changed on the way in (the signature covers the exact text), so a value that is not
// exactly what is allowed refuses the whole roster.
export function parseRoster(payload: Uint8Array): GroupRoster | null {
  const o = decodeJson(payload);
  if (!o) return null;
  const callId = cleanCallId(o.callId);
  const admin = cleanCallKey(o.admin);
  const sig = typeof o.sig === 'string' && SIG.test(o.sig) ? o.sig : '';
  const v = o.v;
  if (!callId || !admin || !sig || typeof v !== 'number' || !Number.isInteger(v) || v < 1 || typeof o.ended !== 'boolean' || !Array.isArray(o.members)) return null;
  if (o.members.length > MAX_GROUP || (o.ended && o.members.length)) return null;
  const members: RosterMember[] = [];
  const ids = new Set<number>();
  const keys = new Set<string>();
  for (const m of o.members as unknown[]) {
    const e = m as Record<string, unknown> | null;
    if (!e || typeof e !== 'object') return null;
    const id = e.id;
    const key = cleanCallKey(e.key);
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id > 0xffff || !key || typeof e.name !== 'string' || cleanMemberName(e.name) !== e.name) return null;
    if (ids.has(id) || keys.has(key)) return null;
    ids.add(id); keys.add(key);
    members.push({ id, key, name: e.name });
  }
  return { callId, v, admin, ended: o.ended, members, sig };
}


// ─── Saved groups ─────────────────────────────────────────────────────────────

// A saved group is a name, a 32-byte secret and a list of people who hold it. Whoever holds the secret is a member: they can start a call in
// the group, join one that is on, and ring any other member, friend or not. The id of a group is made from the secret (electron/group-store.ts),
// so the two can not be told apart by anyone who has only the id. Nothing about a group is on any server.
//
// Every member keeps a "door" for each group: a HyperDHT server on a key pair that anyone holding the secret can work out for that member
// (doorSeed in electron/group-store.ts). Members dial each other's doors to see who is online, to ring each other, to tell each other that a
// call is on, to exchange the member list and to send messages. A door link is encrypted and authenticated by the DHT (each side has proven
// the key it connects with) and starts with a hello that proves the secret.
//
// Frames use the same framing as everything else here, [length u32 BE][type u8][payload] (FrameReader), with their own type numbers.
export const DOOR = {
  hello: 1,       // dialer -> door: { groupId, name, proof }
  helloOk: 2,     // door -> dialer: { name }. The proof was good; from here both sides may send the rest.
  members: 3,     // { members: [{ key, name, at }], gone: [{ key, at }] }: my list of the group's people (merged by the receiver)
  callState: 4,   // { callId, name, relayKey, size, active }: a call of this group is on (or no longer)
  ring: 5,        // { callId, name, relayKey, token }: join this call (the answer is ringReply)
  ringReply: 6,   // { callId, accept, busy }
  ringCancel: 7,  // { callId }: I take the ring back
  chat: 8,        // one message (parseGroupMsg)
  have: 9,        // { sum } (a short summary of what I hold) and, when the summaries differ, { ids, ed, r } (see parseHaveMsg; ed: the edit time of my edited messages): the other side sends what I lack, and the edits I lack
  bye: 10,        // I left the group
  sync: 11,       // one message of the history, sent because the other side said what it holds (same body as chat; only taken while sharing history is on)
  imgWant: 12,    // { h }: send me this picture
  imgData: 13,    // a piece of a picture: [h 32 bytes][offset u32][total u32][bytes]
  del: 14,        // { id, author, at, sig, h? }: the author deleted this message (parseGroupDel); h: sent as history, taken only while this device shares history
  friendReq: 15,  // { code, name, nonce }: a friend request from the member this link is with (parseFriendReq). It carries only the sender's friend code.
  friendAck: 16,  // { nonce }: the request arrived (nothing about what the person will do with it)
  roles: 17,      // { entries: [...] }: signed entries of the group's roles (src/core/group-roles.ts); the receiver checks them and passes on what is new
  mod: 18,        // a signed moderation command for the person this link is with: mute, deafen, or leave the call (parseMod)
  typing: 19,     // { on }: I am writing a message in this group (or stopped); sent straight to each linked member, never passed on (parseTyping)
  fileWant: 20,   // { h, off }: send me this file from byte off on (a file of any kind that a message carries)
  fileData: 21,   // a piece of a file: [h 32 bytes][offset f64][total f64][bytes] (numbers, not u32: a file may be bigger than 4 GB)
  fileNo: 22      // { h }: from the one asked: I do not have it (or will not send it); from the one who asked: stop sending it
} as const;
export type DoorType = typeof DOOR[keyof typeof DOOR];

// A friend request from a member of a group: the sender's own friend code (64 hex), the name they go by, and a one-time secret that only
// the person it is sent to gets to see (their answer over the friend network proves itself with it). Nothing of the receiver is in it.
export interface GroupFriendReq { code: string; name: string; nonce: string }
export function parseFriendReq(payload: Uint8Array): GroupFriendReq | null {
  const o = decodeJson(payload);
  if (!o || typeof o.code !== 'string' || !/^[0-9a-f]{64}$/.test(o.code) || typeof o.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(o.nonce)) return null;
  return { code: o.code, name: cleanMemberName(o.name), nonce: o.nonce };
}

// Typing: who is writing is told over the same door links as the messages, and only to the members this device is linked with. The link says
// who it is (the DHT proved the key), so there is nothing to sign and nothing to pass on. It is a hint that lasts: the one who hears it counts it
// for TYPING_TTL_MS and no longer unless it is said again, so a lost "stopped" (a link that dropped, a window that closed) never leaves a name
// stuck on someone's screen. The writer says it again every TYPING_REFRESH_MS while they keep writing.
export const TYPING_TTL_MS = 6000;
export const TYPING_REFRESH_MS = 3000;
// The most a device will keep of who is writing in one group (a hint only; the rest are counted by the ones it keeps)
export const MAX_TYPERS = 100;
export function parseTyping(payload: Uint8Array): boolean | null {
  const o = decodeJson(payload);
  return o && typeof o.on === 'boolean' ? o.on : null;
}

export const MAX_GROUP_NAME = 48;
export const MAX_GROUP_TEXT = 2000;
export const MAX_GROUP_KEPT = 500;
// A member who has not been seen for this long is still a member; this only limits how many are kept in one group
export const MAX_GROUP_PEOPLE = 200;
// How many ids a "have" holds, and how many messages are sent back at most
export const HAVE_IDS = 200;
export const SYNC_MAX = 100;
// A picture in a message: the most it may be, how it is cut into frames, and the kinds that are taken
export const MAX_GROUP_IMG = 384 * 1024;
export const IMG_CHUNK = 64 * 1024;
export const IMG_MIMES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;
export type ImgMime = typeof IMG_MIMES[number];
// A file of any kind in a message: the most it may be, and how it is cut into frames. The bytes never go through the message: they are asked for
// (fileWant) and come as pieces (fileData), are written to disk as they arrive, and are taken only when they are the file the message names.
export const MAX_GROUP_FILE = 5 * 1024 ** 5;
export const FILE_CHUNK = 64 * 1024;
export const MAX_FILE_NAME = 200;
export const MAX_FILE_MIME = 100;

// eslint-disable-next-line no-control-regex
export const cleanGroupName = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_GROUP_NAME) : '';
// Message text: no control characters but line breaks and tabs
// eslint-disable-next-line no-control-regex
export const cleanGroupText = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, MAX_GROUP_TEXT) : '';

export interface GroupPerson { key: string; name: string; at: number }
export interface GroupGone { key: string; at: number }
export interface GroupPeople { members: GroupPerson[]; gone: GroupGone[] }

const cleanAt = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 8.64e15 ? Math.floor(v) : 0;

export function parsePeople(o: Record<string, unknown> | null): GroupPeople | null {
  if (!o || !Array.isArray(o.members) || !Array.isArray(o.gone)) return null;
  const members: GroupPerson[] = [];
  for (const m of (o.members as unknown[]).slice(0, MAX_GROUP_PEOPLE)) {
    const e = m as Record<string, unknown> | null;
    const key = cleanCallKey(e?.key), at = cleanAt(e?.at);
    if (e && key && at) members.push({ key, name: cleanMemberName(e.name), at });
  }
  const gone: GroupGone[] = [];
  for (const g of (o.gone as unknown[]).slice(0, MAX_GROUP_PEOPLE)) {
    const e = g as Record<string, unknown> | null;
    const key = cleanCallKey(e?.key), at = cleanAt(e?.at);
    if (e && key && at) gone.push({ key, at });
  }
  return { members, gone };
}

// Two lists of people become one: a person is in when they were last seen after they were last said to be gone, and the newest name wins.
// Nothing here uses a clock of its own, so it can be tested with made-up times.
export function mergePeople(a: GroupPeople, b: GroupPeople): GroupPeople {
  const seen = new Map<string, GroupPerson>();
  for (const m of [...a.members, ...b.members]) {
    const old = seen.get(m.key);
    if (!old || m.at > old.at || (m.at === old.at && !old.name && m.name)) seen.set(m.key, { ...m, name: m.name || old?.name || '' });
    else if (old && !old.name && m.name) old.name = m.name;
  }
  const gone = new Map<string, GroupGone>();
  for (const g of [...a.gone, ...b.gone]) { const old = gone.get(g.key); if (!old || g.at > old.at) gone.set(g.key, g); }
  const members = [...seen.values()].filter(m => (gone.get(m.key)?.at ?? 0) < m.at).sort((x, y) => y.at - x.at).slice(0, MAX_GROUP_PEOPLE);
  const kept = new Set(members.map(m => m.key));
  // A tombstone is only worth keeping for someone who might otherwise come back
  return { members: members.sort((x, y) => x.key < y.key ? -1 : 1), gone: [...gone.values()].filter(g => !kept.has(g.key)).sort((x, y) => y.at - x.at).slice(0, MAX_GROUP_PEOPLE) };
}

// A picture sent in a message: h is the SHA-256 of its bytes (64 hex), n their number. The bytes travel apart (imgWant, imgData) and are
// checked against h; the message is signed with h in it, so a picture can not be swapped for another.
export interface GroupImg { h: string; mime: ImgMime; n: number }
// at: when the author sent it, in UTC (milliseconds since 1970-01-01T00:00:00Z, which is what Date.now() is on every machine). Nothing in a
// message says where the author is: each machine turns the same instant into its own time zone when it shows it (see src/lib/time.ts).
// edited: when the author last changed the text, in UTC. The edit keeps the id, the author and the time sent, so it takes the place of the message
// everywhere; the copy that is held with the newest edited time wins, and an older copy that comes back (history sharing) never replaces it.
// re: the id of the message this one answers (a reply). It is part of what the author signs (v4), so it can not be changed or added by anyone else.
// A device that does not know replies yet can not verify such a message and leaves it out.
// A file sent in a message (instead of a picture): h is the SHA-256 of all its bytes, n their number, name what it is called, mime what the sender
// says it is (only used to show it; it is never trusted to run anything). Signed with the message, so a file can not be swapped for another.
export interface GroupFile { h: string; n: number; name: string; mime: string }
// ch: the chat channel it was written in (absent: the group's own Chat)
// A poll is a message: its text is the question, and opts are the answers (2 to MAX_POLL_OPTS). multi: more than one answer may be picked. hide: the page
// does not show who picked what (the votes are still signed messages that every member holds, so this is how the app shows it, not a secret).
// end: the moment (UTC) after which a vote no longer counts; absent: the poll stays open.
export interface GroupPoll { opts: string[]; multi: boolean; hide: boolean; end?: number }
// A vote is a message too, hidden from the chat: re is the id of the poll, vote the indexes of the answers picked (none: the vote was taken back).
// Its id is made from the poll and the voter (voteId in electron/group-hub.ts), so a member has one vote per poll, and a new vote is an edit of it.
export interface GroupMsg { id: string; author: string; name: string; text: string; at: number; sig: string; img?: GroupImg; file?: GroupFile; edited?: number; re?: string; ch?: string; poll?: GroupPoll; vote?: number[] }
export const MIN_POLL_OPTS = 2;
export const MAX_POLL_OPTS = 12;
export const MAX_POLL_OPT = 100;
// The longest a poll may be open (a year)
export const MAX_POLL_SPAN = 366 * 86400000;

const MSG_ID = HEX(8);
const IMG_HASH = HEX(32);
export const cleanMsgId = (v: unknown): string => typeof v === 'string' && MSG_ID.test(v) ? v : '';
export const cleanImgHash = (v: unknown): string => typeof v === 'string' && IMG_HASH.test(v) ? v : '';

// What the author signs (with their call key): a fixed layout, so every machine checks the same bytes. A message without a picture keeps the
// first layout (v1), so messages signed before pictures existed still verify; one with a picture has its own (v2) with the picture in it.
// An edited message has its own layout (v3) with the time of the edit and the picture (if any) in it, signed again by the author.
export function msgBytes(groupId: string, m: Omit<GroupMsg, 'sig'>): Uint8Array {
  // A poll or a vote (v7): the layout of a message in a channel, with the poll or the vote at the end
  if (m.poll || m.vote) return new TextEncoder().encode(`libertad/group/chat/v7\n${JSON.stringify([groupId, m.id, m.author, m.name, m.at, m.text, m.edited ?? 0, m.re ?? null, m.ch ?? null, m.poll ? [m.poll.opts, m.poll.multi, m.poll.hide, m.poll.end ?? 0] : null, m.vote ?? null])}`);
  // In a channel (v6): everything of a file message (the file may be absent), with the channel at the end. A message of the group's own Chat keeps the layout it always had.
  if (m.ch) return new TextEncoder().encode(`libertad/group/chat/v6\n${JSON.stringify([groupId, m.id, m.author, m.name, m.at, m.text, m.edited ?? 0, m.img ? [m.img.h, m.img.mime, m.img.n] : null, m.re ?? null, m.file ? [m.file.h, m.file.n, m.file.name, m.file.mime] : null, m.ch])}`);
  // A file (v5): everything of an edited reply, with the file at the end
  if (m.file) return new TextEncoder().encode(`libertad/group/chat/v5\n${JSON.stringify([groupId, m.id, m.author, m.name, m.at, m.text, m.edited ?? 0, m.img ? [m.img.h, m.img.mime, m.img.n] : null, m.re ?? null, [m.file.h, m.file.n, m.file.name, m.file.mime]])}`);
  // A reply (v4): the layout of an edited message with the id of the message it answers at the end (0 when it was not edited)
  if (m.re) return new TextEncoder().encode(`libertad/group/chat/v4\n${JSON.stringify([groupId, m.id, m.author, m.name, m.at, m.text, m.edited ?? 0, m.img ? [m.img.h, m.img.mime, m.img.n] : null, m.re])}`);
  if (m.edited) return new TextEncoder().encode(`libertad/group/chat/v3\n${JSON.stringify([groupId, m.id, m.author, m.name, m.at, m.text, m.edited, m.img ? [m.img.h, m.img.mime, m.img.n] : null])}`);
  if (m.img) return new TextEncoder().encode(`libertad/group/chat/v2\n${JSON.stringify([groupId, m.id, m.author, m.name, m.at, m.text, m.img.h, m.img.mime, m.img.n])}`);
  return new TextEncoder().encode(`libertad/group/chat/v1\n${JSON.stringify([groupId, m.id, m.author, m.name, m.at, m.text])}`);
}

// A message from the wire, exactly as allowed (the signature covers the text as it is, so nothing is tidied up behind it).
// A message with a picture may have no text.
export function parseGroupMsg(o: Record<string, unknown> | null): GroupMsg | null {
  if (!o) return null;
  const id = cleanMsgId(o.id), author = cleanCallKey(o.author), at = cleanAt(o.at);
  const sig = typeof o.sig === 'string' && SIG.test(o.sig) ? o.sig : '';
  if (!id || !author || !at || !sig || typeof o.text !== 'string' || typeof o.name !== 'string') return null;
  if (cleanGroupText(o.text) !== o.text || cleanMemberName(o.name) !== o.name) return null;
  // An edit time, when there is one, is a real time and not before the message was sent
  const edit = o.edited === undefined ? 0 : cleanAt(o.edited);
  if (o.edited !== undefined && edit < at) return null;
  // The message this one answers, when there is one: a real message id
  if (o.re !== undefined && !cleanMsgId(o.re)) return null;
  // The channel it was written in, when it was not the group's own chat: a channel id
  if (o.ch !== undefined && !/^[0-9a-f]{8}$/.test(String(o.ch))) return null;
  const e = { ...(edit ? { edited: edit } : {}), ...(o.re !== undefined ? { re: o.re as string } : {}), ...(o.ch !== undefined ? { ch: o.ch as string } : {}) };
  // A poll (its question is the text) or a vote (it answers a poll and has no words): neither carries a picture or a file
  if (o.poll !== undefined || o.vote !== undefined) {
    if (o.img !== undefined || o.file !== undefined || (o.poll !== undefined && o.vote !== undefined)) return null;
    if (o.poll !== undefined) {
      const poll = parsePoll(o.poll);
      return poll && o.text && o.re === undefined ? { id, author, name: o.name, text: o.text, at, ...e, sig, poll } : null;
    }
    const vote = parseVote(o.vote);
    return vote && o.re !== undefined && !o.text ? { id, author, name: o.name, text: '', at, ...e, sig, vote } : null;
  }
  // A message carries a picture or a file, not both
  if (o.file !== undefined) {
    const f = parseGroupFile(o.file);
    return f && o.img === undefined ? { id, author, name: o.name, text: o.text, at, ...e, sig, file: f } : null;
  }
  if (o.img === undefined) return o.text ? { id, author, name: o.name, text: o.text, at, ...e, sig } : null;
  const i = o.img as Record<string, unknown> | null;
  const h = cleanImgHash(i?.h), n = i?.n;
  if (!i || typeof i !== 'object' || !h || !(IMG_MIMES as readonly unknown[]).includes(i.mime) || typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_GROUP_IMG) return null;
  return { id, author, name: o.name, text: o.text, at, ...e, sig, img: { h, mime: i.mime as ImgMime, n } };
}

// An answer of a poll: one line, no control characters
// eslint-disable-next-line no-control-regex
export const cleanPollOpt = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_POLL_OPT) : '';
export function parsePoll(v: unknown): GroupPoll | null {
  const p = v as Record<string, unknown> | null;
  if (!p || typeof p !== 'object' || !Array.isArray(p.opts) || p.opts.length < MIN_POLL_OPTS || p.opts.length > MAX_POLL_OPTS) return null;
  const opts = (p.opts as unknown[]).map(cleanPollOpt);
  if (opts.some((x, i) => !x || x !== (p.opts as unknown[])[i])) return null;
  if (typeof p.multi !== 'boolean' || typeof p.hide !== 'boolean') return null;
  const end = p.end === undefined ? 0 : cleanAt(p.end);
  if (p.end !== undefined && !end) return null;
  return { opts, multi: p.multi, hide: p.hide, ...(end ? { end } : {}) };
}
// The answers picked: whole numbers, none twice, at most MAX_POLL_OPTS (an empty list is a vote taken back)
export function parseVote(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length > MAX_POLL_OPTS) return null;
  const out: number[] = [];
  for (const x of v) {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= MAX_POLL_OPTS || out.includes(x)) return null;
    out.push(x);
  }
  return out;
}

// What a poll stands at: for each answer how many picked it (and who), from the votes held. A member's vote counts once; a vote made after the poll
// ended does not count; a poll that takes one answer counts the first of a vote that lists more. A vote for an answer that does not exist is left out.
export interface PollVote { author: string; at: number; edited?: number; vote?: number[] }
export interface PollTally { counts: number[]; voters: string[][]; total: number }
export function tallyPoll(poll: GroupPoll, votes: readonly PollVote[]): PollTally {
  const counts = poll.opts.map(() => 0);
  const voters: string[][] = poll.opts.map(() => []);
  const seen = new Set<string>();
  let total = 0;
  for (const v of votes) {
    if (!v.vote || seen.has(v.author) || (poll.end && (v.edited ?? v.at) > poll.end)) continue;
    seen.add(v.author);
    const picks = (poll.multi ? v.vote : v.vote.slice(0, 1)).filter(i => i < poll.opts.length);
    if (!picks.length) continue;
    total++;
    for (const i of picks) { counts[i]++; voters[i].push(v.author); }
  }
  return { counts, voters, total };
}

// No path, no control characters: a name is only a label (the person picks where a file is saved)
// eslint-disable-next-line no-control-regex
export const cleanFileName = (v: unknown): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').trim().slice(0, MAX_FILE_NAME) : '';
export function parseGroupFile(v: unknown): GroupFile | null {
  const i = v as Record<string, unknown> | null;
  if (!i || typeof i !== 'object') return null;
  const h = cleanImgHash(i.h), n = i.n, name = cleanFileName(i.name);
  const mime = typeof i.mime === 'string' && i.mime.length <= MAX_FILE_MIME && /^(?:[\w.+-]+\/[\w.+-]+)?$/.test(i.mime) ? i.mime : null;
  if (!h || typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_GROUP_FILE || !name || name !== i.name || mime === null) return null;
  return { h, n, name, mime };
}

// A message deleted by its author: signed by the author with their call key, so only the author can delete it. at: the moment of the deletion (UTC).
// It is sent to everybody linked when it happens, and again to whoever holds the message when histories are compared (while both share history).
// Everybody who takes it removes the message and keeps only this (its id, author, time and signature) in its place, so it is not taken again.
export interface GroupDel { id: string; author: string; at: number; sig: string }
export function delBytes(groupId: string, d: Omit<GroupDel, 'sig'>): Uint8Array {
  return new TextEncoder().encode(`libertad/group/del/v1\n${JSON.stringify([groupId, d.id, d.author, d.at])}`);
}
export function parseGroupDel(o: Record<string, unknown> | null): (GroupDel & { history: boolean }) | null {
  if (!o) return null;
  const id = cleanMsgId(o.id), author = cleanCallKey(o.author), at = cleanAt(o.at);
  const sig = typeof o.sig === 'string' && SIG.test(o.sig) ? o.sig : '';
  return id && author && at && sig ? { id, author, at, sig, history: o.h === true } : null;
}

// What the picture bytes are, by their first bytes (the sender's word is not taken)
export function sniffImage(b: Uint8Array): ImgMime | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

// The order of a history: by the time sent (UTC), and by id when two share a millisecond, so every machine puts the same messages in the same order
// and a message that was missing and arrives late goes where it belongs, among the newer ones
export const byTime = (a: { at: number; id: string }, b: { at: number; id: string }): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// A short summary of a history: how many messages, the time of the newest, and the XOR of their ids. Two machines that hold the same messages
// have the same summary, so one small frame says "nothing to exchange"; if they differ, the ids are compared.
export interface HaveSum { n: number; last: number; x: string }
// An edited message counts with the time of its edit as well, so two machines that hold different versions of it do not look the same.
export function haveSum(list: readonly { id: string; at: number; edited?: number }[]): HaveSum {
  const x = new Uint8Array(8);
  let last = 0;
  for (const m of list) {
    for (let i = 0; i < 8; i++) x[i] ^= parseInt(m.id.slice(i * 2, i * 2 + 2), 16);
    if (m.edited) for (let i = 0; i < 8; i++) x[i] ^= Math.floor(m.edited / 256 ** i) % 256;
    if (m.at > last) last = m.at;
  }
  return { n: list.length, last, x: toHex(x) };
}
export const sameSum = (a: HaveSum, b: HaveSum): boolean => a.n === b.n && a.last === b.last && a.x === b.x;

// The edited messages among mine, by id: the time of the edit each one has. Sent beside the ids, so the other side can tell which of its copies are older.
export function editsOf(list: readonly { id: string; edited?: number }[]): Record<string, number> {
  const ed: Record<string, number> = {};
  for (const m of list) if (m.edited) ed[m.id] = m.edited;
  return ed;
}

export interface HaveMsg { sum: HaveSum | null; ids: string[] | null; ed: Record<string, number> | null; reply: boolean }
export function parseHaveMsg(o: Record<string, unknown> | null): HaveMsg | null {
  if (!o) return null;
  const s = o.sum as Record<string, unknown> | undefined;
  const sum = s && typeof s === 'object' && typeof s.n === 'number' && Number.isInteger(s.n) && s.n >= 0 && s.n <= 1e7 && cleanAt(s.last) >= 0 && typeof s.x === 'string' && /^[0-9a-f]{16}$/.test(s.x)
    ? { n: s.n, last: typeof s.last === 'number' && s.last >= 0 && s.last < 8.64e15 ? Math.floor(s.last) : 0, x: s.x } : null;
  const ids = Array.isArray(o.ids) ? (o.ids as unknown[]).slice(0, HAVE_IDS).map(cleanMsgId).filter(Boolean) : null;
  if (!sum && !ids) return null;
  let ed: Record<string, number> | null = null;
  if (ids && o.ed && typeof o.ed === 'object' && !Array.isArray(o.ed)) {
    ed = {};
    let n = 0;
    for (const [k, v] of Object.entries(o.ed as Record<string, unknown>)) {
      if (++n > HAVE_IDS) break;
      const id = cleanMsgId(k), t = cleanAt(v);
      if (id && t) ed[id] = t;
    }
  }
  return { sum, ids, ed, reply: o.r === true };
}

export const parseHave = (o: Record<string, unknown> | null): string[] | null =>
  o && Array.isArray(o.ids) ? (o.ids as unknown[]).slice(0, HAVE_IDS).map(cleanMsgId).filter(Boolean) : null;

export interface DoorHello { groupId: string; name: string; proof: string }
export function parseDoorHello(payload: Uint8Array): DoorHello | null {
  const o = decodeJson(payload);
  const groupId = cleanGroupId(o?.groupId), proof = cleanMac(o?.proof);
  return o && groupId && proof ? { groupId, name: cleanMemberName(o.name), proof } : null;
}

// ch: the voice channel the call is in (absent: the group's own Call)
export interface DoorCallState { callId: string; name: string; relayKey: string; size: number; active: boolean; ch?: string; age?: number; since?: number }
// How long a call has been on, in ms, as told over the network. A length of time and not a clock time, so computers whose clocks differ agree.
// since (never sent): when it started by my own clock, worked out from the age on arrival.
export const cleanAge = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 366 * 86400000 ? Math.floor(v) : undefined);
const cleanCh = (v: unknown): string | undefined => (typeof v === 'string' && /^[0-9a-f]{8}$/.test(v) ? v : undefined);
export function parseCallState(payload: Uint8Array): DoorCallState | null {
  const o = decodeJson(payload);
  const callId = cleanCallId(o?.callId);
  if (!o || !callId) return null;
  const size = typeof o.size === 'number' && Number.isInteger(o.size) ? Math.max(0, Math.min(MAX_GROUP, o.size)) : 0;
  if (o.active === false) return { callId, name: '', relayKey: '', size: 0, active: false };
  const relayKey = cleanCallKey(o.relayKey);
  const ch = cleanCh(o.ch);
  const age = cleanAge(o.age);
  return relayKey ? { callId, name: cleanMemberName(o.name), relayKey, size, active: true, ...(ch && { ch }), ...(age !== undefined && { age }) } : null;
}

// The ring over a door is the same as an invite over a friend link, without "from" (the door link says who is ringing)
export interface DoorRing { callId: string; name: string; relayKey: string; token: string; ch?: string }
export function parseDoorRing(payload: Uint8Array): DoorRing | null {
  const o = decodeJson(payload);
  const callId = cleanCallId(o?.callId), relayKey = cleanCallKey(o?.relayKey), token = cleanMac(o?.token);
  const ch = cleanCh(o?.ch);
  return o && callId && relayKey && token ? { callId, name: cleanMemberName(o.name), relayKey, token, ...(ch && { ch }) } : null;
}

// What the admin hands a member it has just let in: the group (its secret, so the member can be in it from now on) and the people it knows
export interface GroupGrant { groupId: string; name: string; secret: string; members: { key: string; name: string }[]; owner: string; age?: number }
export function parseGrant(payload: Uint8Array): GroupGrant | null {
  const o = decodeJson(payload);
  const groupId = cleanGroupId(o?.groupId), secret = cleanGroupSecret(o?.secret);
  if (!o || !groupId || !secret || !Array.isArray(o.members)) return null;
  const members: GroupGrant['members'] = [];
  for (const m of (o.members as unknown[]).slice(0, MAX_GROUP)) {
    const e = m as Record<string, unknown> | null;
    const key = cleanCallKey(e?.key);
    if (e && key) members.push({ key, name: cleanMemberName(e.name) });
  }
  const age = cleanAge(o.age);
  return { groupId, name: cleanGroupName(o.name), secret, members, owner: cleanCallKey(o.owner), ...(age !== undefined && { age }) };
}
