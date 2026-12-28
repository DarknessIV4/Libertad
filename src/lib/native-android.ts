import type { YoutubeResult } from '../core/youtube-search.ts';
import type { PlatformApi, IdentitySummary, PingResult, PublicServer, PhoneTorrentApi, P2pApi } from './native.ts';
import type { P2pState, P2pGroupMessage, FriendProfileData, ProfileSlot, FriendProfileItem, BundleResult, GroupsResult, P2pGroupFileEvent } from '../core/p2p-wire.ts';
import type { DevicesState, DeviceView } from '../core/devices-wire.ts';
import type { TorrentInfo, TorrentPlay, TorrentStats } from '../core/torrent-meta.ts';
import type { Cue, SubtitleOption } from '../core/subtitles.ts';
import type { FoundEpisodes } from '../core/episodes.ts';
import type { FoundTorrent, TitleResult } from '../core/search.ts';
import type { Transport, ServerCertInfo, UdpChannel, CertDetails } from '../core/transport.ts';
import {
  CH, type CallMethod, type CastMethod, type CallMsg, type CastMsg, type ReplyMsg, type EventMsg, type EventName, type P12Backup, type P2pEventMsg, type GroupAudioIn, type GroupAudioOut
} from '../../mobile/shared/protocol.ts';
import { installAndroidDisplayMedia } from './android-capture.ts';
import { installAndroidCameraKeeper } from './android-camera.ts';
import { createKeepAlive, capacitorConnectionService, backgroundPref, CALL_PREFIX, RING_PREFIX, GROUP_CALL_PREFIX, GROUP_RING_PREFIX, ONLINE_LABEL, type ConnectionService } from './android-service.ts';
import { isAndroid } from './platform.ts';
import { androidAppInfo } from './android-update.ts';
import { createDeveloperApi, browserPhone, type PhoneDeveloperApi } from './developer-android.ts';

// The Android app's side of Mumble server support: the same PlatformApi and transport the desktop app gets from
// Electron's preload script (see native.ts), but backed by the Node.js backend in mobile/nodejs.
//
// That backend runs inside Node.js for Mobile Apps (nodejs-mobile), started by the capacitor-nodejs plugin. This page
// is the Capacitor WebView; the two talk over the plugin's channel (NodeJS.send / NodeJS.addListener), which carries
// JSON, so bytes are sent as base64 (mobile/shared/protocol.ts). The Mumble protocol itself (core/client.ts) stays here
// in the page; only what a WebView cannot do, TLS and UDP sockets and the certificate store, is done by the backend.

// ─── The line to the backend ──────────────────────────────────────────────────

export interface Bridge {
  // Resolves once the listener is in place
  on(event: string, fn: (...args: any[]) => void): Promise<void>;
  send(event: string, ...args: unknown[]): Promise<void>;
}

// The capacitor-nodejs plugin, loaded only on Android so the desktop and web builds never touch it
async function capacitorBridge(): Promise<Bridge> {
  const { NodeJS } = await import('capacitor-nodejs');
  await NodeJS.whenReady();
  return {
    on: async (event, fn) => { await NodeJS.addListener(event, e => fn(...e.args)); },
    send: (event, ...args) => NodeJS.send({ eventName: event, args })
  };
}

// ─── Bytes as base64 ──────────────────────────────────────────────────────────

export function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// ─── The backend ──────────────────────────────────────────────────────────────

const HELLO_MS = 300;
const START_TIMEOUT_MS = 20000;
const CALL_TIMEOUT_MS = 60000;
// Looking a torrent up waits for its file list (up to 90 s in the engine), and the subtitle search reads both ends of the file first
const LONG_CALL_MS = 150000;
// identities.pairJoin: the local network first, then HyperDHT for up to 70 s (electron/pair-core.ts)
const LONG_CALLS: ReadonlySet<CallMethod> = new Set<CallMethod>(['torrent.inspect', 'torrent.inspectFile', 'torrent.play', 'torrent.subtitles', 'identities.pairJoin']);

type ConnHandler = (name: EventName, ...args: any[]) => void;
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class AndroidBackend {
  private bridgeFor: () => Promise<Bridge>;
  private wired: Promise<Bridge> | null = null;
  private ready: Promise<Bridge> | null = null;
  private onReady: (() => void) | null = null;
  // Tells the backend which page this is: a new page closes the old one's connections, repeated hellos change nothing
  private token = crypto.randomUUID();
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private conns = new Map<string, ConnHandler>();
  // Connections that are up (their TLS handshake is done), by what to call them in the service's notification
  private active = new Map<string, string>();
  private onActive: ((labels: string[]) => void) | null;
  // Who listens to the friend network (state, call audio, call setup messages, profiles)
  private p2pListeners = new Set<(e: P2pEventMsg) => void>();

  constructor(bridgeFor: () => Promise<Bridge> = capacitorBridge, onActive: ((labels: string[]) => void) | null = null) {
    this.bridgeFor = bridgeFor;
    this.onActive = onActive;
  }

  // Listens once, before anything is sent, so no answer or event can be missed
  private wire(): Promise<Bridge> {
    return (this.wired ??= (async () => {
      const bridge = await this.bridgeFor();
      await Promise.all([
        bridge.on(CH.ready, (token: unknown) => { if (token === this.token) this.onReady?.(); }),
        bridge.on(CH.reply, (r: ReplyMsg) => this.answer(r)),
        bridge.on(CH.event, (e: EventMsg) => this.dispatch(e)),
        bridge.on(CH.p2p, (e: P2pEventMsg) => this.dispatchP2p(e))
      ]);
      return bridge;
    })().catch(e => { this.wired = null; throw e; }));
  }

  // The backend may have started before this page was listening, so say hello until it answers
  private start(): Promise<Bridge> {
    return (this.ready ??= (async () => {
      const bridge = await this.wire();
      const answered = new Promise<void>(res => { this.onReady = res; });
      const hello = () => { bridge.send(CH.hello, this.token).catch(() => { /* tried again */ }); };
      hello();
      const again = setInterval(hello, HELLO_MS);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The Mumble backend did not start')), START_TIMEOUT_MS); });
      try { await Promise.race([answered, late]); } finally { clearInterval(again); clearTimeout(timer); this.onReady = null; }
      return bridge;
    })().catch(e => { this.ready = null; throw e; }));
  }

  // A call with an answer
  async call<T = unknown>(method: CallMethod, ...args: unknown[]): Promise<T> {
    const bridge = await this.start();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`The Mumble backend did not answer (${method})`)); }, LONG_CALLS.has(method) ? LONG_CALL_MS : CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      bridge.send(CH.call, { id, method, args } satisfies CallMsg).catch((e: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      });
    });
  }

  // A message with no answer. Every one goes through the same promise, so they reach the backend in the order they were made.
  cast(method: CastMethod, ...args: unknown[]): void {
    this.start().then(bridge => bridge.send(CH.cast, { method, args } satisfies CastMsg)).catch(() => { /* the connection's own call reports it */ });
  }

  // Events of one connection
  subscribe(connId: string, handler: ConnHandler): () => void {
    this.conns.set(connId, handler);
    return () => {
      if (this.conns.get(connId) === handler) this.conns.delete(connId);
      this.setActive(connId, null);
    };
  }

  // Events of the friend network. Listening starts the line to the backend, so none is missed after this.
  onP2p(fn: (e: P2pEventMsg) => void): () => void {
    this.p2pListeners.add(fn);
    this.start().catch(() => { /* the first call reports it */ });
    return () => { this.p2pListeners.delete(fn); };
  }

  private dispatchP2p(e: P2pEventMsg): void {
    if (!e || typeof e.name !== 'string' || !Array.isArray(e.args)) return;
    for (const fn of [...this.p2pListeners]) { try { fn(e); } catch (err) { console.warn('[p2p] listener', err); } }
  }

  // A connection came up (with its label) or went away (null). The service that keeps the app alive follows the set.
  setActive(connId: string, label: string | null): void {
    if (label === null) {
      if (!this.active.delete(connId)) return;
    } else {
      if (this.active.get(connId) === label) return;
      this.active.set(connId, label);
    }
    this.onActive?.([...this.active.values()]);
  }

  private answer(r: ReplyMsg): void {
    const p = r && this.pending.get(r.id);
    if (!p) return;
    this.pending.delete(r.id);
    clearTimeout(p.timer);
    if (r.ok) p.resolve(r.value);
    else p.reject(new Error(r.error));
  }

  private dispatch(e: EventMsg): void {
    const handler = e && this.conns.get(e.connId);
    if (!handler) return;
    // Bytes arrive as base64
    const args = e.name === 'data' || e.name === 'udpVoice' ? [fromB64(String(e.args[0]))] : e.args;
    handler(e.name, ...args);
  }
}

// ─── A connection to a Mumble server ──────────────────────────────────────────

// Transport backed by a TLS socket in the Node.js backend, like ElectronTransport is by one in Electron's main process.
// `secure` resolves once the TLS handshake is done, before any Mumble data is sent,
// so the caller can check the server certificate before sending a password.
export class AndroidTransport implements Transport {
  onData: ((chunk: Uint8Array) => void) | null = null;
  onClose: ((reason: string) => void) | null = null;
  readonly secure: Promise<ServerCertInfo>;
  udp: UdpChannel;
  private id = crypto.randomUUID();
  private backend: AndroidBackend;
  private unsubscribe: () => void;

  constructor(backend: AndroidBackend, host: string, port: number, identityId?: string) {
    this.backend = backend;
    let resolveSecure!: (i: ServerCertInfo) => void;
    let rejectSecure!: (e: Error) => void;
    this.secure = new Promise((res, rej) => { resolveSecure = res; rejectSecure = rej; });
    const id = this.id;
    // UDP voice lives in the backend; this bridges it to the client's UdpChannel
    const udp: UdpChannel = {
      onVoice: null, onState: null, onResync: null,
      setup: (k, c, s, p) => backend.cast('udpSetup', id, toB64(k), toB64(c), toB64(s), p),
      setServerNonce: n => backend.cast('udpNonce', id, toB64(n)),
      clientNonce: async () => {
        const n = await backend.call<string | null>('udpClientNonce', id);
        return n ? fromB64(n) : null;
      },
      send: p => backend.cast('udpSend', id, toB64(p))
    };
    this.udp = udp;
    this.unsubscribe = backend.subscribe(id, (name, ...args) => {
      switch (name) {
        case 'secure': backend.setActive(id, host); resolveSecure(args[0]); break;
        case 'data': this.onData?.(args[0]); break;
        case 'udpVoice': udp.onVoice?.(args[0]); break;
        case 'udpState': udp.onState?.(!!args[0], Number(args[1]) || 0); break;
        case 'udpResync': udp.onResync?.(); break;
        case 'close':
          this.unsubscribe();
          rejectSecure(new Error(String(args[0])));
          this.onClose?.(String(args[0]));
          break;
      }
    });
    backend.call('open', id, host, port, identityId ?? null).catch(e => { this.unsubscribe(); rejectSecure(e); });
  }

  send(bytes: Uint8Array): void { this.backend.cast('send', this.id, toB64(bytes)); }
  close(): void { this.backend.cast('close', this.id); }
}

// ─── What the app uses ────────────────────────────────────────────────────────

// Public list of servers, which the Electron preload has as well (native.ts declares it on its own interface)
export type AndroidPlatform = PlatformApi & { publicServers(url: string): Promise<PublicServer[]> };

// Android has no save dialog the backend could open, so the backup is written by the page
async function saveBackupFile(name: string, base64: string): Promise<string | null> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const file = `${name.replace(/[^\w.-]+/g, '_') || 'identity'}.p12`;
  const saved = await Filesystem.writeFile({ path: `Libertad/${file}`, data: base64, directory: Directory.Documents, recursive: true });
  return saved.uri;
}

// A .torrent file the person picks (the page reads it, Node never sees a path); null when they cancel
export function pickTorrentFile(): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    // Android's picker can not filter by an extension it does not know, so everything is offered and the file is checked
    input.accept = '.torrent,application/x-bittorrent,*/*';
    let done = false;
    const finish = (f: () => void) => { if (!done) { done = true; window.removeEventListener('focus', onFocus); f(); } };
    // Older WebViews have no "cancel" event: coming back to the page with nothing chosen is a cancel
    const onFocus = () => setTimeout(() => { if (!input.files?.length) finish(() => resolve(null)); }, 1000);
    input.addEventListener('cancel', () => finish(() => resolve(null)));
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return finish(() => resolve(null));
      if (file.size > 5 * 1024 * 1024) return finish(() => reject(new Error('That file is too large for a .torrent')));
      file.arrayBuffer().then(b => finish(() => resolve(new Uint8Array(b))), e => finish(() => reject(e)));
    });
    window.addEventListener('focus', onFocus);
    input.click();
  });
}

// ─── Friends and calls ────────────────────────────────────────────────────────

// Pictures cross the line to the backend in pieces of this many bytes (base64 makes a piece a third larger), so a picture can be as
// large as the limits in Settings allow, as on the desktop, without one huge message
const PIECE = 192 * 1024;

// My profile for the backend: each picture is uploaded in pieces first, and named in the profile
async function encodeProfileOut(profile: { text: string; slots: Record<string, unknown> }, call: (m: CallMethod, ...a: unknown[]) => Promise<unknown>) {
  const slots: Record<string, unknown> = {};
  for (const [slot, item] of Object.entries(profile.slots)) {
    const it = item as { kind?: string; bytes?: Uint8Array } | null;
    if (it?.kind === 'file' && it.bytes instanceof Uint8Array) {
      const upload = crypto.randomUUID();
      for (let at = 0; at < it.bytes.length || at === 0; at += PIECE) await call('p2p.upload', upload, at, toB64(it.bytes.subarray(at, at + PIECE)));
      const { bytes: _bytes, ...rest } = it as Record<string, unknown>;
      slots[slot] = { ...rest, upload, size: it.bytes.length };
    } else slots[slot] = item;
  }
  return { text: profile.text, slots };
}

// A friend's profile from the backend: each picture is read back in pieces
async function decodeProfileIn(key: string, data: { text: string; slots: Record<string, any> } | null, call: (m: CallMethod, ...a: unknown[]) => Promise<unknown>): Promise<FriendProfileData | null> {
  if (!data) return null;
  const slots: Partial<Record<ProfileSlot, FriendProfileItem>> = {};
  for (const [slot, item] of Object.entries(data.slots ?? {})) {
    if (item?.kind === 'file' && typeof item.size === 'number') {
      const bytes = new Uint8Array(item.size);
      for (let at = 0; at < item.size; at += PIECE) bytes.set(fromB64(String(await call('p2p.profileBytes', key, slot, at))), at);
      const { size: _size, ...rest } = item;
      slots[slot as ProfileSlot] = { ...rest, bytes } as FriendProfileItem;
    } else slots[slot as ProfileSlot] = item;
  }
  return { text: data.text, slots };
}

export function createP2pApi(backend: AndroidBackend): P2pApi {
  const call = <T>(method: CallMethod, ...args: unknown[]) => backend.call<T>(method, ...args);
  const on = (name: P2pEventMsg['name'], fn: (...args: any[]) => void) => backend.onP2p(e => { if (e.name === name) fn(...e.args); });
  let outbox: GroupAudioOut[] = [];
  let outboxTimer: ReturnType<typeof setTimeout> | null = null;

  // What a friend call needs of the phone is what a server connection needs: the app has to keep running in the background.
  // So the service runs while I am online for friends (a call can only arrive then), while one rings, and during a call.
  const marks = new Map<string, string | null>();
  const mark = (id: string, label: string | null) => { if (marks.get(id) !== label) { marks.set(id, label); backend.setActive(id, label); } };
  let lastState: P2pState | null = null;
  const follow = (s: P2pState) => {
    lastState = s;
    const name = s.call ? (s.friends.find(f => f.key === s.call!.key)?.name || `${s.call.key.slice(0, 8)}…`) : '';
    // Being online keeps the service (and so the app's process) alive only when Settings, System asks for it
    // (still joining counts: the service must not stop in the moment between the page opening and being online)
    mark('p2p-online', (s.running || s.starting) && backgroundPref.keepOnline() ? ONLINE_LABEL : null);
    mark('p2p-ring', s.call?.dir === 'in' && s.call.state === 'ringing' ? `${RING_PREFIX}${name}` : null);
    mark('p2p-call', s.call?.state === 'active' ? `${CALL_PREFIX}${name}` : null);
    // A group call keeps the service the same way: while an invitation rings, and during the call (and the connection to it)
    const g = s.group;
    const gname = g ? (g.name || 'Group call') : '';
    mark('p2p-gring', g?.state === 'ringing' ? `${GROUP_RING_PREFIX}${gname}` : null);
    mark('p2p-gcall', g && g.state !== 'ringing' ? `${GROUP_CALL_PREFIX}${gname}` : null);
  };
  // The checkbox was changed: the online label follows it at once
  backgroundPref.subscribe(() => { if (lastState) follow(lastState); });
  let following = false;
  const watch = () => { if (!following) { following = true; backend.onP2p(e => { if (e.name === 'state') follow(e.args[0] as P2pState); }); } };

  return {
    state: async () => { watch(); const s = await call<P2pState>('p2p.state'); follow(s); return s; },
    start: async () => { watch(); const s = await call<P2pState>('p2p.start'); follow(s); return s; },
    stop: async () => { const s = await call<P2pState>('p2p.stop'); follow(s); return s; },
    addFriend: async (code, name) => { await call('p2p.addFriend', code, name); },
    acceptRequest: async key => { await call('p2p.acceptRequest', key); },
    declineRequest: async key => { await call('p2p.declineRequest', key); },
    removeFriend: async key => { await call('p2p.removeFriend', key); },
    renameFriend: async (key, name) => { await call('p2p.renameFriend', key, name); },
    setAcceptRequests: async on => { await call('p2p.setAcceptRequests', on); },
    serverSent: async (hash, nonce) => String(await call('p2p.serverSent', hash, nonce)),
    serverRequest: async (code, name, hash, nonce) => String(await call('p2p.serverRequest', code, name, hash, nonce)),
    serverAnswer: async (code, name, hash) => String(await call('p2p.serverAnswer', code, name, hash)),
    call: async key => (await call('p2p.call', key)) === true,
    accept: async () => (await call('p2p.accept')) === true,
    decline: async () => { await call('p2p.decline'); },
    hangUp: async () => { await call('p2p.hangUp'); },
    sendChat: async text => (await call('p2p.sendChat', text)) === true,
    groupStart: async (friendKeys, name) => (await call('p2p.groupStart', friendKeys, name ?? '')) === true,
    groupInvite: async friendKeys => Number(await call('p2p.groupInvite', friendKeys)) || 0,
    groupAccept: async () => (await call('p2p.groupAccept')) === true,
    groupDecline: async () => { await call('p2p.groupDecline'); },
    groupLeave: async () => { await call('p2p.groupLeave'); },
    groupEnd: async () => (await call('p2p.groupEnd')) === true,
    sgCreate: async (name, friendKeys) => String(await call('p2p.sgCreate', name, friendKeys) ?? ''),
    sgForget: async id => { await call('p2p.sgForget', id); },
    sgHistory: async (keep, limit) => { await call('p2p.sgHistory', keep, limit); },
    sgShare: async (on, messages, images) => { await call('p2p.sgShare', on, messages, images); },
    sgPoll: async (id, question, opts, multi, hide, end) => (await call('p2p.sgPoll', id, question, opts, multi, hide, end)) === true,
    sgVote: async (id, pollId, picks) => (await call('p2p.sgVote', id, pollId, picks)) === true,
    sgSendImage: async (id, bytes, text, re) => {
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return (await call('p2p.sgSendImage', id, btoa(bin), text, re)) === true;
    },
    sgImage: async (id, h) => {
      const r = await call('p2p.sgImage', id, h);
      return typeof r === 'string' ? Uint8Array.from(atob(r), c => c.charCodeAt(0)) : null;
    },
    // A file goes over in pieces of base64 (the bridge carries text); the phone saves from pieces read back
    sgFileBegin: async (id, name, size, mime) => { const r = await call('p2p.sgFileBegin', id, name, size, mime); return typeof r === 'string' ? r : null; },
    sgFilePiece: async (up, offset, bytes) => {
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return (await call('p2p.sgFilePiece', up, offset, btoa(bin))) === true;
    },
    sgFileEnd: async (up, text, re) => (await call('p2p.sgFileEnd', up, text, re)) === true,
    sgFileAbort: async up => { await call('p2p.sgFileAbort', up); },
    sgFileGet: async (id, h) => (await call('p2p.sgFileGet', id, h)) === true,
    sgFileCancel: async (id, h) => (await call('p2p.sgFileCancel', id, h)) === true,
    sgFileRead: async (id, h, off, len) => {
      const r = await call('p2p.sgFileRead', id, h, off, len);
      return typeof r === 'string' ? Uint8Array.from(atob(r), c => c.charCodeAt(0)) : null;
    },
    sgFileSave: async () => null,
    sgFileReveal: async () => false,
    onSgFile: fn => on('sgFile', e => fn(e as P2pGroupFileEvent)),
    sgRename: async (id, name) => { await call('p2p.sgRename', id, name); },
    sgCall: async (id, ring) => (await call('p2p.sgCall', id, ring)) === true,
    sgJoin: async id => (await call('p2p.sgJoin', id)) === true,
    sgInvite: async (id, who) => Number(await call('p2p.sgInvite', id, who)) || 0,
    sgChannel: async (id, kind, ch) => (await call('p2p.sgChannel', id, kind, ch)) === true,
    sgRoles: async (id, act) => String((await call('p2p.sgRoles', id, act)) ?? ''),
    sgMod: async (id, member, op) => String((await call('p2p.sgMod', id, member, op)) ?? ''),
    sgFriendRequest: async (id, callKey) => String((await call('p2p.sgFriendRequest', id, callKey)) ?? ''),
    sgSend: async (id, text, re) => (await call('p2p.sgSend', id, text, re)) === true,
    sgEdit: async (id, msgId, text) => (await call('p2p.sgEdit', id, msgId, text)) === true,
    sgDelete: async (id, msgId) => (await call('p2p.sgDelete', id, msgId)) === true,
    sgClear: async id => (await call('p2p.sgClear', id)) === true,
    sgMessages: async id => (await call('p2p.sgMessages', id)) as P2pGroupMessage[],
    sgRead: async id => { await call('p2p.sgRead', id); },
    sgTyping: async (id, on) => (await call('p2p.sgTyping', id, on)) === true,
    onSgTyping: fn => on('sgTyping', (id, keys) => fn(String(id), Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [])),
    onSgChat: fn => on('sgChat', (id, m) => fn(String(id), m as P2pGroupMessage)),
    groupKick: async id => (await call('p2p.groupKick', id)) === true,
    groupDevice: async facts => { await call('p2p.groupDevice', facts); },
    groupLoad: async () => Number(await call('p2p.groupLoad')) || 0,
    setBootstrap: async text => (await call('p2p.setBootstrap', text)) === true,
    networkChanged: async () => { await call('p2p.networkChanged'); },
    setProfile: async profile => { await call('p2p.setProfile', await encodeProfileOut(profile, call)); },
    setProfileText: async text => { await call('p2p.setProfileText', text); },
    setPictureLimit: async bytes => { await call('p2p.setPictureLimit', bytes); },
    profile: async key => decodeProfileIn(key, await call('p2p.profile', key), call),
    onProfile: fn => on('profile', key => fn(String(key))),
    setMute: (muted, deafened) => backend.cast('p2pMute', muted, deafened),
    sendAudio: (frame, last, opus) => backend.cast('p2pAudio', frame, last, toB64(opus)),
    // The packets made within one 20 ms tick leave together (see GroupAudioOut)
    groupAudio: (frame, last, level, opus) => {
      outbox.push({ frame, last, level, b64: toB64(opus) });
      outboxTimer ??= setTimeout(() => { outboxTimer = null; const batch = outbox; outbox = []; backend.cast('p2pGroupAudio', batch); }, 20);
    },
    onGroupAudio: fn => on('groupAudio', (batch: GroupAudioIn[]) => {
      if (Array.isArray(batch)) for (const p of batch) fn(Number(p.id), Number(p.frame), !!p.last, fromB64(String(p.b64)), !!p.music, !!p.fx);
    }),
    // My music in a group call (the soundboard): a packet at a time, and the name of the song
    groupMusic: (frame, last, opus) => backend.cast('p2pGroupMusic', frame, last, toB64(opus)),
    groupFx: (frame, last, opus) => backend.cast('p2pGroupFx', frame, last, toB64(opus)),
    setGroupMusic: name => backend.cast('p2pGroupMusicName', name),
    sendSignal: async (channel, packet) => (await call('p2p.sendSignal', channel, toB64(packet))) === true,
    onSignal: fn => on('signal', (key, channel, packet) => fn(String(key), Number(channel), fromB64(String(packet)))),
    sendGroupSignal: async (to, channel, packet) => (await call('p2p.sendGroupSignal', to, channel, toB64(packet))) === true,
    onGroupSignal: fn => on('groupSignal', (id, channel, packet) => fn(Number(id), Number(channel), fromB64(String(packet)))),
    onState: fn => on('state', s => fn(s as P2pState)),
    onAudio: fn => on('audio', (key, frame, last, opus) => fn(String(key), Number(frame), !!last, fromB64(String(opus))))
  };
}

export interface AndroidOptions {
  // Asks for a .torrent file (see pickTorrentFile)
  pickTorrent?: () => Promise<Uint8Array | null>;
  // Where an identity backup goes; resolves to where it was saved, or null when cancelled
  saveBackup?: (name: string, base64: string) => Promise<string | null>;
  // The foreground service that keeps connections alive in the background (android-service.ts); null for none
  service?: (() => Promise<ConnectionService>) | null;
}

export function createAndroidApi(bridgeFor: () => Promise<Bridge> = capacitorBridge, options: AndroidOptions = {}) {
  // The service runs while at least one server is connected
  // The service says where it listens for calls while the app is closed; the backend is told once per address
  let linked = '';
  const link = (r: { ringPort?: number; ringToken?: string }) => {
    if (!r.ringPort || !r.ringToken) return;
    const key = `${r.ringPort}:${r.ringToken}`;
    if (key === linked) return;
    linked = key;
    backend.call('native.link', r.ringPort, r.ringToken).catch(() => { linked = ''; });
  };
  const keepAlive = options.service === null ? null : createKeepAlive(options.service ?? capacitorConnectionService, link);
  const backend: AndroidBackend = new AndroidBackend(bridgeFor, labels => keepAlive?.update(labels));
  // The notification choice posts the notification again as it should be
  backgroundPref.subscribe(() => keepAlive?.refresh());
  const saveBackup = options.saveBackup ?? saveBackupFile;
  const call = <T>(method: CallMethod, ...args: unknown[]) => backend.call<T>(method, ...args);

  const platform: AndroidPlatform = {
    devices: {
      state: () => call<DevicesState>('devices.state'),
      start: () => call<DevicesState>('devices.start'),
      add: (info, fingerprint) => call<DeviceView>('devices.add', info, fingerprint),
      remove: async key => { await call('devices.remove', key); },
      rename: async name => { await call('devices.rename', name); },
      send: async (key, line) => (await call('devices.send', key, line)) === true,
      onState: fn => backend.onP2p(e => { if (e.name === 'devicesState') fn(e.args[0] as DevicesState); }),
      onLine: fn => backend.onP2p(e => { if (e.name === 'devicesLine') fn(String(e.args[0]), String(e.args[1])); })
    },
    platformInfo: () => call<{ os: string; osVersion: string }>('platformInfo'),
    localAddresses: () => call<string[]>('localAddresses'),
    youtubeSearch: q => call<YoutubeResult[]>('youtubeSearch', q),
    describeCerts: ders => call<CertDetails[]>('describeCerts', ders.map(toB64)),
    pingServer: (host, port) => call<PingResult | null>('pingServer', host, port),
    publicServers: url => call<PublicServer[]>('publicServers', url),
    identities: {
      list: () => call<{ identities: IdentitySummary[]; setupDone: boolean }>('identities.list'),
      create: (name, email) => call<IdentitySummary>('identities.create', name, email),
      importP12: (bytes, password, name) => call<IdentitySummary>('identities.importP12', toB64(bytes), password, name),
      findMumble: () => call<{ name: string } | null>('identities.findMumble'),
      importMumble: name => call<IdentitySummary>('identities.importMumble', name),
      exportP12: async (id, password) => {
        const backup = await call<P12Backup>('identities.exportP12', id, password);
        return saveBackup(backup.name, backup.bytes);
      },
      exportShare: id => call<string>('identities.exportShare', id),
      importShare: text => call<IdentitySummary>('identities.importShare', text),
      setDefault: async id => { await call('identities.setDefault', id); },
      rename: async (id, name) => { await call('identities.rename', id, name); },
      remove: async id => { await call('identities.remove', id); },
      finishSetup: async () => { await call('identities.finishSetup'); },
      // Receiving friends and pictures from the desktop app. The phone only joins (the desktop opens the meeting point) and imports.
      pairOpen: () => Promise.reject(new Error('A phone can only receive this, not show it.')),
      pairJoin: async code => { await call('identities.pairJoin', code); },
      pairSend: async line => { await call('identities.pairSend', line); },
      pairClose: async () => { await call('identities.pairClose'); },
      onPairLine: fn => backend.onP2p(e => { if (e.name === 'pair') fn((e.args[0] as string | null) ?? null); }),
      // For a sync between the person's own devices: the same text as on the computer, fetched in pieces
      exportBundle: async (id, withCards, withRemoved) => {
        let text = '';
        for (;;) {
          const r = await call<{ size: number; piece: string }>('identities.bundleOut', id, withCards, text.length, PIECE, !!withRemoved);
          text += r.piece;
          if (text.length >= r.size) return text;
        }
      },
      // The text goes over in pieces, like a picture: it holds the friends' pictures
      exportGroups: (id, withRemoved) => call<string>('identities.groupsOut', id, !!withRemoved),
      importGroups: (id, text) => call<GroupsResult>('identities.groupsIn', id, text),
      importBundle: async (id, bundle) => {
        for (let at = 0; at < bundle.length || at === 0; at += PIECE) await call('identities.bundleIn', at, bundle.slice(at, at + PIECE));
        return await call<BundleResult>('identities.importBundle', id);
      }
    }
  };

  // Torrent Together: the desktop app's `torrent` calls, answered by the Node backend (mobile/nodejs/src/torrent.ts)
  const pickTorrent = options.pickTorrent ?? pickTorrentFile;
  const torrent: PhoneTorrentApi = {
    inspect: input => call<TorrentInfo>('torrent.inspect', input),
    openFile: async () => {
      const bytes = await pickTorrent();
      return bytes ? call<TorrentInfo>('torrent.inspectFile', toB64(bytes)) : null;
    },
    play: meta => call<TorrentPlay>('torrent.play', meta),
    stats: (infoHash, fileIdx) => call<TorrentStats>('torrent.stats', infoHash, fileIdx),
    stop: async infoHash => { await call('torrent.stop', infoHash); },
    subtitles: (infoHash, fileIdx, query) => call<SubtitleOption[]>('torrent.subtitles', infoHash, fileIdx, query ?? null),
    subtitleFile: (url, lang) => call<Cue[]>('torrent.subtitleFile', url, lang),
    subtitleUrl: (url, lang) => call<string>('torrent.subtitleUrl', url, lang),
    findEpisodes: (filename, count, providers) => call<FoundEpisodes>('torrent.findEpisodes', filename, count, providers),
    absoluteEpisode: filename => call<number | null>('torrent.absoluteEpisode', filename),
    searchTitles: query => call<TitleResult[]>('torrent.searchTitles', query),
    searchTorrents: (t, season, episode, providers) => call<FoundTorrent[]>('torrent.searchTorrents', { source: t.source, id: t.id, type: t.type }, season, episode, providers)
  };

  // Friends and calls: the desktop app's `p2p` calls, answered by the Node backend (mobile/nodejs/src/p2p.ts)
  const p2p = createP2pApi(backend);

  // Settings > Developer: the desktop app's `developer` calls, answered by the Node backend and the WebView (developer-android.ts)
  const developer = createDeveloperApi(call, browserPhone(async () => {
    const i = await androidAppInfo();
    return i.flavor ? `${i.version} (${i.flavor})` : i.version;
  }));

  return { backend, platform, torrent, p2p, developer, openTransport: (host: string, port: number, identityId?: string) => new AndroidTransport(backend, host, port, identityId) };
}

// Only inside the Capacitor Android app; everywhere else (desktop, a browser) these answer null and nothing is loaded

let shared: ReturnType<typeof createAndroidApi> | null = null;
const api = () => (shared ??= createAndroidApi());

// native.ts: `native` is this on Android. Nothing talks to the backend until the first call.
export function androidPlatform(): AndroidPlatform | null {
  if (!isAndroid()) return null;
  // The WebView has no getDisplayMedia: screen sharing out goes through the native capture plugin (android-capture.ts)
  installAndroidDisplayMedia();
  installAndroidCameraKeeper(capacitorConnectionService);
  return api().platform;
}

// Loudspeaker or earpiece / headset while connected (nothing off Android). A headset in use is never overridden.
export async function setAndroidSpeakerphone(on: boolean): Promise<void> {
  if (isAndroid()) await (await capacitorConnectionService()).setSpeakerphone({ on });
}

// native.ts: `developerApi` on Android (Settings > Developer; nothing talks to the backend until the tab is opened)
export function androidDeveloper(): PhoneDeveloperApi | null {
  return isAndroid() ? api().developer : null;
}

// native.ts: `torrentApi` on Android (Torrent Together; nothing talks to the backend until a torrent is used)
export function androidTorrent(): PhoneTorrentApi | null {
  return isAndroid() ? api().torrent : null;
}

// native.ts: `p2pApi` on Android (Friends and calls; nothing talks to the backend until the page asks)
export function androidP2p(): P2pApi | null {
  return isAndroid() ? api().p2p : null;
}

// native.ts: openTransport() on Android
export function androidTransport(host: string, port: number, identityId?: string): (Transport & { secure: Promise<ServerCertInfo> }) | null {
  return isAndroid() ? api().openTransport(host, port, identityId) : null;
}
