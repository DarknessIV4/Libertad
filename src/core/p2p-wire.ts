// Direct friend connections (HyperDHT): what two Libertad clients say to each other over the encrypted stream
// they open between their identity keys. No Mumble server is involved, and nobody needs to know an IP address.
//
// A frame is [length u32 BE][type u8][payload]; the length covers the type byte and the payload.

import type { GroupRolesView } from './group-roles.ts';
export const P2P = {
  hello: 1,      // first thing each side sends: { name, hash } (the name the person uses, and their certificate hash)
  request: 2,    // "please add me": { name }
  accept: 3,     // "yes, we are friends" ({ nonce } when answering a request that went through a server)
  invite: 4,     // calling you
  answer: 5,     // you picked up
  decline: 6,    // you did not ({ busy } when already in a call)
  hangup: 7,     // the call is over
  audio: 8,      // [flags u8 (1 = last packet of a burst)][frame u32 BE][opus...]
  state: 9,      // { muted, deafened } for the call
  chat: 10,      // { text }: a message typed during the call, kept only until the call ends
  profile: 11,   // my profile as a list (ProfileManifest): sent when the connection opens and whenever it changes
  profileWant: 12, // { slot, hash }: send me this picture, I do not have it
  profileFile: 13, // { slot, hash, size, mime }: the picture follows in profileData frames
  profileData: 14, // [slot u8][bytes]: a piece of the picture, in order
  signal: 15,      // [channel u8][bytes]: setup messages for what is shared in the call (screen, camera, Watch Together)
  gcallInvite: 16, // { callId, name, relayKey, from, token }: join my group call (see core/group-wire.ts), or { callId, cancel } to take it back
  gcallReply: 17   // { callId, accept, busy }: the answer to a group invite
} as const;
export type P2pType = typeof P2P[keyof typeof P2P];

// Room for a 64 KB group chunk (FILE_CHUNK / IMG_CHUNK in group-wire.ts) plus its header. A client with the old 64 KB limit cuts the link on
// a frame bigger than that, so a group that still has such a client in it needs it updated before it can take files from this one.
export const MAX_FRAME = 128 * 1024;
export const MAX_NAME = 64;
const SLAB = 2 * 1024 * 1024;
export const MAX_CHAT = 2000;
export const MAX_CHAT_KEPT = 200;

export function encodeFrame(type: P2pType, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  new DataView(out.buffer).setUint32(0, 1 + payload.length);
  out[4] = type;
  out.set(payload, 5);
  return out;
}

const ENC = new TextEncoder();
const DEC = new TextDecoder();

export const encodeJson = (type: P2pType, value: unknown): Uint8Array =>
  encodeFrame(type, ENC.encode(JSON.stringify(value)));

export function decodeJson(payload: Uint8Array): Record<string, unknown> | null {
  try {
    const v = JSON.parse(DEC.decode(payload));
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// Screen sharing, the camera and Watch Together signal each other with the same packets they send through a Mumble
// server as plugin data. In a call they travel on the call's own connection instead: [channel][packet].
export const SIGNAL_CHANNEL = { share: 1, watch: 2, draw: 3 } as const;
export type SignalChannel = typeof SIGNAL_CHANNEL[keyof typeof SIGNAL_CHANNEL];
// Larger than one packet of any signal (they are cut to 1000 bytes), far below MAX_FRAME
export const MAX_SIGNAL = 8 * 1024;

export const encodeSignalFrame = (channel: SignalChannel, packet: Uint8Array): Uint8Array => {
  const body = new Uint8Array(1 + packet.length);
  body[0] = channel;
  body.set(packet, 1);
  return encodeFrame(P2P.signal, body);
};

export function decodeSignalFrame(payload: Uint8Array): { channel: SignalChannel; packet: Uint8Array } | null {
  if (payload.length < 2 || payload.length > MAX_SIGNAL + 1) return null;
  const channel = payload[0];
  if (channel !== SIGNAL_CHANNEL.share && channel !== SIGNAL_CHANNEL.watch && channel !== SIGNAL_CHANNEL.draw) return null;
  return { channel, packet: payload.slice(1) };
}

export function encodeAudio(frame: number, last: boolean, opus: Uint8Array): Uint8Array {
  const body = new Uint8Array(5 + opus.length);
  body[0] = last ? 1 : 0;
  new DataView(body.buffer).setUint32(1, frame >>> 0);
  body.set(opus, 5);
  return encodeFrame(P2P.audio, body);
}

export function decodeAudio(payload: Uint8Array): { frame: number; last: boolean; opus: Uint8Array } | null {
  if (payload.length < 5) return null;
  return {
    last: (payload[0] & 1) === 1,
    frame: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(1),
    opus: payload.slice(5)
  };
}

// Puts the stream's chunks back into frames. A peer that sends an oversized or empty frame is cut off
// by the caller (push returns null).
export class FrameReader {
  // The chunks as they came, not joined: a frame that is cut across reads is copied once, when it is whole, and what is left over is
  // never copied again. `skip` is how many bytes of the first chunk are used up already.
  private parts: Uint8Array[] = [];
  private skip = 0;
  private have = 0;
  // slab: big payloads (a file chunk) are cut from shared blocks of memory instead of each getting an allocation of its own. For readers whose
  // payloads are used and let go soon (electron/group-hub.ts); the other kind of payload is a copy of its own, as before.
  private slab: Uint8Array | null = null;
  private slabAt = 0;
  private useSlab: boolean;
  constructor(opts: { slab?: boolean } = {}) { this.useSlab = !!opts.slab; }

  push(chunk: Uint8Array): { type: number; payload: Uint8Array }[] | null {
    if (chunk.length) { this.parts.push(chunk); this.have += chunk.length; }
    const out: { type: number; payload: Uint8Array }[] = [];
    while (this.have >= 4) {
      const len = this.peek4();
      if (len < 1 || len > MAX_FRAME) return null;
      if (this.have < 4 + len) break;
      this.drop(4);
      const type = this.take(1)[0];
      out.push({ type, payload: this.take(len - 1) });
    }
    return out;
  }

  // The first four bytes as a number, without taking them
  private peek4(): number {
    let v = 0, need = 4, k = 0, at = this.skip;
    while (need) {
      const p = this.parts[k];
      while (need && at < p.length) { v = v * 256 + p[at++]; need--; }
      k++; at = 0;
    }
    return v;
  }

  private drop(n: number): void {
    this.have -= n;
    while (n) {
      const p = this.parts[0];
      const here = Math.min(n, p.length - this.skip);
      this.skip += here; n -= here;
      if (this.skip === p.length) { this.parts.shift(); this.skip = 0; }
    }
  }

  // n bytes as a new array of their own
  private take(n: number): Uint8Array {
    let out: Uint8Array;
    if (this.useSlab && n >= 4096 && n <= SLAB / 4) {
      if (!this.slab || this.slabAt + n > this.slab.length) { this.slab = new Uint8Array(SLAB); this.slabAt = 0; }
      out = this.slab.subarray(this.slabAt, this.slabAt + n);
      this.slabAt += n;
    } else out = new Uint8Array(n);
    let at = 0;
    this.have -= n;
    while (at < n) {
      const p = this.parts[0];
      const here = Math.min(n - at, p.length - this.skip);
      out.set(p.subarray(this.skip, this.skip + here), at);
      at += here; this.skip += here;
      if (this.skip === p.length) { this.parts.shift(); this.skip = 0; }
    }
    return out;
  }
}

// ─── Friend codes ─────────────────────────────────────────────────────────────

// A friend code is the 32-byte public key as 64 hex characters. People paste it with spaces, dashes, a
// prefix or in capitals, so all of that is forgiven.
export function parseFriendCode(input: string): string | null {
  const hex = input.trim().replace(/^libertad:(\/\/)?(friend\/)?/i, '').replace(/[\s:-]/g, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

export const friendLink = (key: string): string => `libertad:friend/${key}`;

// "a1b2c3d4 e5f6a7b8 ...": easier to read out loud and compare than one long string
export const groupKey = (key: string): string => key.replace(/(.{8})(?=.)/g, '$1 ');

// Whose connection wins when both people connect to each other at the same moment: the one that
// the smaller key opened. Both sides work this out alike, so they keep the same one.
export const keepsOutgoing = (mine: string, theirs: string): boolean => mine < theirs;

// ─── What the page sees ───────────────────────────────────────────────────────

export interface P2pFriend {
  key: string;
  name: string;
  // 'friend': both agreed. 'pending': I asked, they have not answered.
  status: 'friend' | 'pending';
  online: boolean;
  // The Mumble certificate hash of the person, when the friendship started on a server
  hash?: string;
}
// callKey: the request came from a member of a group (their call key), not through a server
export interface P2pRequest { key: string; name: string; hash?: string; callKey?: string }
// A message of the current call: it exists only while the call does
export interface P2pChatMessage { mine: boolean; text: string; at: number }
export interface P2pCall {
  key: string;
  dir: 'in' | 'out';
  state: 'ringing' | 'active';
  // The other person's mute and deafen, for the call bar
  muted: boolean;
  deafened: boolean;
  // The link to them was lost and is being made again; the call is held for a while meanwhile
  reconnecting?: boolean;
}
// ─── Group calls (see core/group-wire.ts for the wire, electron/group-core.ts for the logic) ──────────────
export interface P2pGroupMember {
  // The number the call gave this member; never reused in the call
  id: number;
  // The member's call key (not their friend code: a member who is not my friend never learns mine)
  key: string;
  // The friend code, when this member's call key matches a friend's hello
  friend?: string;
  name: string;
  muted: boolean;
  deafened: boolean;
  // The music this member plays in the call (the name of the song); absent when none
  music?: string;
}
// What became of someone I invited (admin only). 'joining': they accepted and are connecting.
export interface P2pGroupInvite { key: string; name: string; state: 'ringing' | 'joining' | 'declined' | 'busy' | 'unanswered' | 'offline' | 'failed' }
export interface P2pGroupCall {
  callId: string;
  name: string;
  role: 'admin' | 'member';
  // 'ringing': an invite I have not answered. 'joining': I accepted and am connecting. 'active': I hold a verified roster.
  state: 'ringing' | 'joining' | 'active';
  // The call key of whoever relays the call now (the primary relay once the call has an assignment; the admin's until then)
  relay: string;
  // The friend who invited me (while I am a member)
  inviter?: string;
  // My own number in the call, or -1 until I am in the roster
  me: number;
  // The version of the roster I hold (0 before the first)
  v: number;
  // I hold the keys of the call: my voice is sent and others' is heard only when this is true
  keyed: boolean;
  // The MLS epoch I am in (-1 before I have keys), and the call keys whose credential was not the key of their link (a warning)
  epoch: number;
  warnings: string[];
  members: P2pGroupMember[];
  invites: P2pGroupInvite[];
  // Step 4: the relays. relays: the primary first, then the cascade relays (call keys); standby: the relay held in reserve ('' when
  // none). iRelay: this device carries media for others now. rung: how far down the relay ladder the call is (1 normal; 2 a metered
  // member serves; 3 the admin serves and the room is capped; 4 nobody can carry it). cap: the most people the room takes now.
  // capKnown: false while the number rests on the assumed upload (nobody has measured it yet). adminGone: the admin dropped out
  // and the call goes on without them on the keys it has (nobody can join or be removed).
  relays: string[];
  standby: string;
  iRelay: boolean;
  rung: 1 | 2 | 3 | 4;
  cap: number;
  capKnown: boolean;
  adminGone: boolean;
  // The saved group this call belongs to ('' for a call that was made from a list of friends); and the admin's call key (what a member who
  // joins late dials)
  groupId?: string;
  // The voice channel of the saved group this call is in (absent: the group's own Call)
  channel?: string;
  admin: string;
  // Muted or deafened by someone with the power to (a role of the group): I can not undo it myself
  forced?: { muted: boolean; deafened: boolean };
  // Who is connected to whom, as far as this device knows it. via: the call key of the relay that carries my audio now ('' when none
  // yet; my own key when I relay). attached: the members whose audio I carry as a relay (call keys). peerRelays: the other relays
  // of the cascade I am linked to.
  via?: string;
  attached?: string[];
  peerRelays?: string[];
}
// 'full': the room is at its limit and the join was refused. 'norelay': nobody left can relay the call (shown as "Nobody left can relay this call.")
export type P2pGroupEndReason = 'left' | 'ended' | 'kicked' | 'lost' | 'declined' | 'unanswered' | 'unreachable' | 'keys' | 'full' | 'norelay';

// ─── Saved groups (see core/group-wire.ts, electron/group-hub.ts) ───────────────
// A group is kept on this computer like a Mumble server is: a name, a secret that everyone in it holds, and the people. Everything below is
// "group" to the person; in code a group call (P2pGroupCall) is one call, and a saved group (P2pSavedGroup) is what calls and messages
// belong to.
export interface P2pSavedGroupMember {
  // The member's call key: the same key that names them in a call's roster
  key: string;
  name: string;
  // The friend code, when this member is one of my friends (their picture and my name for them come from there)
  friend?: string;
  online: boolean;
  self: boolean;
}
// A call of the group that is on. mine: I am in it (joining or active). size: how many people are in it.
// ch: the voice channel it is in (absent: the group's own Call). since: when it started by this device's clock, for the counter (absent while
// not known, or when its host runs an older version)
export interface P2pSavedGroupCall { callId: string; name: string; admin: string; size: number; mine: boolean; ch?: string; since?: number }
export interface P2pSavedGroup {
  id: string;
  name: string;
  // The group's roles and what I may do (src/core/group-roles.ts)
  roles?: GroupRolesView;
  createdAt: number;
  members: P2pSavedGroupMember[];
  call: P2pSavedGroupCall | null;
  // Every call of the group that is on, one for each voice channel that has one (call is the one I am in, else the biggest)
  calls?: P2pSavedGroupCall[];
  // Messages from others that I have not seen, and when the last one came
  unread: number;
  lastAt: number;
}
// A message of a group, kept on this computer. author is the author's call key.
// at is the time it was sent in UTC (ms since 1970-01-01T00:00:00Z); the page turns it into the person's own time zone. img: a picture sent with it
// (have: its bytes are on this computer yet).
export interface P2pGroupImage { h: string; mime: string; n: number; have: boolean }
// edited: when the author last changed the text (UTC ms), absent for a message that was never edited
// deleted: the message was deleted (by its author, or here) and is to be taken off the page; the rest of it is not to be shown
// file: a file of any kind sent with it (have: all of it is on this computer; got: how much, while it is coming)
export interface P2pGroupFile { h: string; n: number; name: string; mime: string; have: boolean; got?: number }
export interface P2pGroupMessage { id: string; author: string; name: string; text: string; at: number; mine: boolean; ch?: string; img?: P2pGroupImage; file?: P2pGroupFile; edited?: number; re?: string; deleted?: boolean; poll?: { opts: string[]; multi: boolean; hide: boolean; end?: number }; vote?: number[] }
// How a file of a group is coming (from the hub, see electron/group-hub.ts): looking for it, coming, here, or why it did not
export type P2pGroupFileState = 'asking' | 'loading' | 'done' | 'failed';
export interface P2pGroupFileEvent { id: string; h: string; state: P2pGroupFileState; got: number; total: number; error?: string }

export interface P2pState {
  // Joined the network: calls and requests can arrive
  running: boolean;
  starting: boolean;
  error: string;
  self: { key: string; name: string } | null;
  acceptRequests: boolean;
  friends: P2pFriend[];
  requests: P2pRequest[];
  // Mumble certificate hashes: people who are my friends, and people I sent a request to that is not answered yet.
  // Kept while offline too, so a profile card knows whether to offer "Add Friend".
  friendHashes: string[];
  sentHashes: string[];
  // The call keys of group members I sent a friend request to that is not answered yet (their friend codes are not known to me until they accept)
  sentCallKeys: string[];
  call: P2pCall | null;
  // What was typed during the current call, by either side; gone when the call ends
  chat: P2pChatMessage[];
  // Why the last call ended, for a line in the window
  lastEnd: { key: string; reason: 'hangup' | 'declined' | 'busy' | 'lost' | 'unanswered' | 'offline' } | null;
  // The group call I am in or am being invited to; and why the last one ended
  group: P2pGroupCall | null;
  groupEnd: { callId: string; name: string; reason: P2pGroupEndReason } | null;
  // The saved groups of this identity
  groups: P2pSavedGroup[];
}

export const emptyP2pState = (): P2pState => ({
  running: false, starting: false, error: '', self: null, acceptRequests: true,
  friends: [], requests: [], friendHashes: [], sentHashes: [], sentCallKeys: [], call: null, chat: [], lastEnd: null, group: null, groupEnd: null, groups: []
});

// ─── Friend requests through a Mumble server ─────────────────────────────────
// A request from a profile card is a private Mumble message that carries only the sender's friend code, as a hidden
// HTML comment: <!--libertad:friend:req:CODE-->. Nothing else is sent: no address, no connection, and the
// other side is not contacted directly until they accept. Accepting answers the same way with their own code
// (<!--libertad:friend:ok:CODE-->), and only then do the two computers connect.
export type FriendTagKind = 'req' | 'ok';
// A request also carries a one-time secret (nonce) that only the person it was sent to gets to see. If they accept
// while the sender is away from the server, their answer travels over the friend network instead, with this secret
// as proof that it comes from the person who was asked.
const FRIEND_TAG = /<!--libertad:friend:(req|ok):([0-9a-f]{64})(?::([0-9a-f]{32}))?-->/;
export const friendTag = (kind: FriendTagKind, key: string, nonce = ''): string => `<!--libertad:friend:${kind}:${key}${nonce ? ':' + nonce : ''}-->`;
export function parseFriendTag(html: string): { kind: FriendTagKind; key: string; nonce: string } | null {
  const m = FRIEND_TAG.exec(html);
  return m ? { kind: m[1] as FriendTagKind, key: m[2], nonce: m[3] ?? '' } : null;
}
// A Mumble certificate hash (SHA-1, 40 hex digits), or ''
export const cleanHash = (v: unknown): string => typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v) ? v.toLowerCase() : '';
export const cleanNonce = (v: unknown): string => typeof v === 'string' && /^[0-9a-f]{32}$/i.test(v) ? v.toLowerCase() : '';


// ─── Profiles between friends ─────────────────────────────────────────────────
// What a friend shows of themselves (picture, banner, card backgrounds, description) travels over the same
// connection as everything else, with no Mumble server. A friend sends a short list of what they have, with
// the SHA-256 of each picture; the other side compares it with what it kept of them and asks for only what
// is new or different. The list goes out when the connection opens (so a change made while we were apart is
// found at once) and again whenever the owner changes something.
export type ProfileSlot = 'avatar' | 'banner' | 'card' | 'profile';
export const PROFILE_SLOTS: readonly ProfileSlot[] = ['avatar', 'banner', 'card', 'profile'];
export type ProfileScope = 'under' | 'whole';
export type ProfileItem =
  | { kind: 'color'; color: string; scope?: ProfileScope }
  | { kind: 'file'; hash: string; mime: string; size: number; scope?: ProfileScope };
export interface ProfileManifest { text: string; slots: Partial<Record<ProfileSlot, ProfileItem>> }

// What adding a friend bundle (from another device) did: friends added, pictures saved, and each picture that could not be used, with the reason
// removed / removedKeys: friends the other device had removed on purpose (a sync between the person's own devices only)
// What importing saved groups from another device did: groups added, and groups removed because they were removed there later than joined here
export interface GroupsResult { added: number; removed: number }
export interface BundleResult { added: number; pictures: number; skipped: string[]; removed: number; removedKeys: string[] }

export const MAX_PROFILE_TEXT = 40000;
// The most a friend's picture can be at all; what is fetched is decided by the limit in Settings (largest 1000 Mbit = 125 MB)
export const MAX_PROFILE_FILE = 128 * 1024 * 1024;
export const PROFILE_CHUNK = 16 * 1024;
export const PROFILE_MIME = /^(?:image\/(?:gif|png|jpeg|webp)|video\/(?:mp4|webm))$/;
const COLOR = /^#[0-9a-f]{6}$/i;

export const isProfileSlot = (v: unknown): v is ProfileSlot => typeof v === 'string' && (PROFILE_SLOTS as readonly string[]).includes(v);
export const cleanProfileHash = (v: unknown): string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : '';
// Only the card background of the profile has a scope: under the banner, or the whole card
const scopeOf = (slot: ProfileSlot, v: unknown): { scope?: ProfileScope } => slot === 'profile' && (v === 'under' || v === 'whole') ? { scope: v } : {};

// One entry of a list from a friend: nothing that is not exactly what is allowed gets through
export function cleanProfileItem(slot: ProfileSlot, v: unknown): ProfileItem | null {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== 'object') return null;
  if (o.kind === 'color') return slot !== 'avatar' && typeof o.color === 'string' && COLOR.test(o.color) ? { kind: 'color', color: o.color.toLowerCase(), ...scopeOf(slot, o.scope) } : null;
  if (o.kind !== 'file') return null;
  const hash = cleanProfileHash(o.hash);
  const size = Number(o.size);
  if (!hash || typeof o.mime !== 'string' || !PROFILE_MIME.test(o.mime) || !Number.isInteger(size) || size < 1 || size > MAX_PROFILE_FILE) return null;
  return { kind: 'file', hash, mime: o.mime, size, ...scopeOf(slot, o.scope) };
}

export function cleanManifest(v: unknown): ProfileManifest | null {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== 'object') return null;
  const text = typeof o.text === 'string' && o.text.length <= MAX_PROFILE_TEXT ? o.text : '';
  const slots: ProfileManifest['slots'] = {};
  const given = o.slots && typeof o.slots === 'object' ? o.slots as Record<string, unknown> : {};
  for (const slot of PROFILE_SLOTS) {
    const item = cleanProfileItem(slot, given[slot]);
    if (item) slots[slot] = item;
  }
  return { text, slots };
}

export const sameProfileItem = (a: ProfileItem | undefined, b: ProfileItem | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// A piece of a picture: [slot index u8][bytes]
export function encodeProfileData(slot: ProfileSlot, bytes: Uint8Array): Uint8Array {
  const body = new Uint8Array(1 + bytes.length);
  body[0] = PROFILE_SLOTS.indexOf(slot);
  body.set(bytes, 1);
  return encodeFrame(P2P.profileData, body);
}
export function decodeProfileData(payload: Uint8Array): { slot: ProfileSlot; bytes: Uint8Array } | null {
  const slot = PROFILE_SLOTS[payload[0]];
  return payload.length >= 1 && slot ? { slot, bytes: payload.subarray(1) } : null;
}

// What a friend's saved profile looks like to the page: the pictures come as bytes
export type FriendProfileItem =
  | { kind: 'color'; color: string; scope?: ProfileScope }
  | { kind: 'file'; hash: string; mime: string; bytes: Uint8Array; scope?: ProfileScope };
export interface FriendProfileData { text: string; slots: Partial<Record<ProfileSlot, FriendProfileItem>> }
