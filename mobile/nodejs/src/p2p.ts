import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import type { IdentityStore } from '../../../electron/identity-store.ts';
import {
  P2p, FriendStore, ProfileStore, keySeed, noteSent, applyRequest, applyAnswer, friendHashes, sentHashes,
  type Dht, type Saved, type ServerResult
} from '../../../electron/p2p-core.ts';
import { emptyP2pState, parseFriendCode, type P2pState, type FriendProfileData } from '../../../src/core/p2p-wire.ts';
import { createPairing, importBundleText, exportBundleText } from '../../../electron/pair-core.ts';
import { toB64, fromB64 } from './connections.ts';
import type { P2pCall, P2pEventMsg } from '../../shared/protocol.ts';

// Friends and calls over HyperDHT, on the phone: the same logic as the desktop app's electron/p2p.ts, with the Electron parts
// (ipcMain, BrowserWindow, app paths) replaced by the channel to the page. The network itself (electron/p2p-core.ts) is shared,
// so a fix there reaches both apps.
//
// HyperDHT and its native parts (sodium-native, udx-native) can not be bundled by esbuild: scripts/build-node.mjs copies them,
// with their Android prebuilds, into the backend's node_modules, and they are loaded from there on the first use.

export interface DhtModule {
  new (opts?: object): Dht;
  keyPair(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
}

export interface MobileP2pOptions {
  // The folder the app keeps between launches (friends/<identity>.json, friend-profiles/<identity>/)
  dataDir: () => string;
  identities: () => Promise<IdentityStore>;
  emit: (e: P2pEventMsg) => void;
  // A call became active or ended: the app has to stay awake for it (foreground service) and the page may not be put to sleep
  onCallChange?: (on: boolean) => void;
  // A friend is calling (their name), or no friend is calling any more (null). Used to alert the person while the page is closed.
  onRing?: (name: string | null) => void;
  // Where hyperdht comes from (tests give a node on a local test network)
  loadDht?: () => Promise<DhtModule>;
  // Passed to every DHT that is made (tests: a bootstrap list)
  dhtOptions?: () => object | undefined;
  // Waits between attempts to reach a friend who is not online, and how long an unanswered call rings (tests make them short)
  retryMs?: number[];
  ringMs?: number;
}

const okKey = (v: unknown): string => {
  const key = typeof v === 'string' ? parseFriendCode(v) : null;
  if (!key) throw new Error('That is not a friend code. It is 64 letters and digits (0-9, a-f).');
  return key;
};

// Pictures are as large as the person's limit in Settings allows (megabytes), far more than one message on the channel to the page
// carries comfortably, so they cross it in pieces: my own are uploaded first and named in the profile, a friend's are read back
// by offset (see the page side, native-android.ts).
type WireProfile = { text: string; slots: Record<string, unknown> };
export const PROFILE_PIECE = 192 * 1024;
const PIECE = PROFILE_PIECE;

// hyperdht from the backend's own node_modules (next to index.js). Every way that was tried is reported when none works, because on a
// phone the reason (the folder missing from the app, or a native part that would not load) is the only clue there is.
export const loadFromDisk = async (): Promise<DhtModule> => {
  const spec = 'hyperdht';
  const here = typeof __dirname === 'string' ? __dirname : process.cwd();
  const tried: string[] = [];
  // What a native part says when the phone refuses to load it: Node wraps it ("Cannot load addon ..."), and the useful words
  // (a missing library, a symbol that is not found) are in the cause or in what dlopen itself answers
  const explain = (e: any): string => {
    const parts: string[] = [];
    for (let err = e, i = 0; err && i < 4; err = err.cause, i++) parts.push(String(err.message ?? err).split('\n')[0].slice(0, 300));
    const url = e?.url?.href ?? e?.url;
    if (e?.code === 'CANNOT_LOAD' && typeof url === 'string' && url.startsWith('file://')) {
      const file = decodeURIComponent(url.slice('file://'.length));
      try { process.dlopen({ exports: {} } as never, file); parts.push('dlopen worked on a second try'); } catch (e2) { parts.push(`dlopen: ${String((e2 as Error).message).split('\n')[0].slice(0, 300)}`); }
    }
    return parts.join(' <- ');
  };
  const attempt = (label: string, load: () => unknown): DhtModule | null => {
    try {
      const m = load() as { default?: DhtModule } & DhtModule;
      return (m?.default ?? m) as DhtModule;
    } catch (e) {
      const why = explain(e);
      if (!tried.some(t => t.endsWith(why))) tried.push(`${label}: ${why}`);
      return null;
    }
  };
  // 1. The bundle's own require (not bundled: the name is a variable), which looks in node_modules next to index.js
  if (typeof require === 'function') {
    const m = attempt('require', () => require(spec));
    if (m) return m;
  }
  // 2. By path, from the folder of this file and from the working folder (a computer running the tests)
  for (const dir of [here, process.cwd()]) {
    const r = createRequire(path.join(dir, 'index.js'));
    const m = attempt(dir, () => r(r.resolve(spec, { paths: [dir] })));
    if (m) return m;
  }
  let listing = 'missing';
  try { listing = (await fs.readdir(path.join(here, 'node_modules'))).length + ' packages'; } catch { /* missing */ }
  throw new Error(`Friends need HyperDHT, which could not be loaded (node_modules next to ${path.basename(here) || here}: ${listing}). ${tried.join(' | ')}`);
};

export function createMobileP2p(opts: MobileP2pOptions) {
  let node: P2p | null = null;
  let dht: Dht | null = null;
  let identityId = '';
  let callOn = false;
  let loading: Promise<DhtModule> | null = null;
  const books = new Map<string, FriendStore>();
  const kept = new Map<string, ProfileStore>();
  let ownProfile: unknown = null;
  let pictureLimit = 8_000_000;
  // Pieces of pictures being uploaded by the page, by upload name; and the last friend profile read, for the page to fetch by offset
  const uploads = new Map<string, Buffer[]>();
  let reading: { key: string; data: FriendProfileData; timer: ReturnType<typeof setTimeout> } | null = null;

  // My profile as the page hands it over: a picture is the name of an upload; the pieces are joined here
  const decodeProfile = (input: unknown): unknown => {
    const p = input as { text?: unknown; slots?: Record<string, any> } | null;
    if (!p || typeof p !== 'object' || !p.slots || typeof p.slots !== 'object') return input;
    const slots: Record<string, unknown> = {};
    for (const [slot, item] of Object.entries(p.slots)) {
      if (item && item.kind === 'file' && typeof item.upload === 'string') {
        const parts = uploads.get(item.upload);
        if (!parts) throw new Error('A picture did not arrive in full');
        const { upload: _name, size: _size, ...rest } = item;
        slots[slot] = { ...rest, bytes: new Uint8Array(Buffer.concat(parts)) };
      } else slots[slot] = item;
    }
    for (const item of Object.values(p.slots)) if (item && typeof item.upload === 'string') uploads.delete(item.upload);
    return { ...p, slots };
  };

  const load = () => (loading ??= (opts.loadDht ?? loadFromDisk)().catch(e => { loading = null; throw e; }));
  const emit = (name: P2pEventMsg['name'], ...args: unknown[]) => opts.emit({ name, args });

  async function book(id: string): Promise<FriendStore> {
    let b = books.get(id);
    if (!b) {
      b = new FriendStore(path.join(opts.dataDir(), 'friends', `${id}.json`));
      await b.load();
      books.set(id, b);
    }
    return b;
  }
  const profilesOf = (id: string): ProfileStore => {
    let k = kept.get(id);
    if (!k) { k = new ProfileStore(path.join(opts.dataDir(), 'friend-profiles', id)); kept.set(id, k); }
    return k;
  };

  function setCall(on: boolean): void {
    if (on === callOn) return;
    callOn = on;
    try { opts.onCallChange?.(on); } catch { /* not ready */ }
  }

  async function shutdown(): Promise<void> {
    const n = node, d = dht;
    node = null; dht = null; identityId = '';
    setCall(false);
    try { opts.onRing?.(null); } catch { /* not ready */ }
    await n?.stop();
    await d?.destroy().catch(() => {});
  }

  // The node for the identity that is the default now; a different default replaces it
  async function ensure(): Promise<P2p> {
    const id = await (await opts.identities()).get();
    if (node && identityId === id.id) return node;
    await shutdown();
    const DHT = await load();
    const keyPair = DHT.keyPair(keySeed(id.keyPem));
    const store = await book(id.id);
    dht = new DHT(opts.dhtOptions?.());
    // A dropped connection reports itself here; nobody needs to hear about it
    (dht as unknown as { on?: (ev: string, fn: () => void) => void }).on?.('error', () => {});
    identityId = id.id;
    node = new P2p({
      dht, keyPair, store, name: id.name, hash: id.fingerprint,
      profiles: profilesOf(id.id),
      retryMs: opts.retryMs,
      ringMs: opts.ringMs,
      onProfile: key => emit('profile', key),
      onState: s => {
        emit('state', s);
        setCall(s.call?.state === 'active');
        const ringing = s.call?.dir === 'in' && s.call.state === 'ringing';
        const who = ringing ? (s.friends.find(f => f.key === s.call!.key)?.name || `${s.call!.key.slice(0, 8)}…`) : null;
        try { opts.onRing?.(who); } catch { /* not ready */ }
      },
      onAudio: (key, frame, isLast, opus) => emit('audio', key, frame, isLast, toB64(opus)),
      onSignal: (key, channel, packet) => emit('signal', key, channel, toB64(packet))
    });
    if (ownProfile) node.setProfile(ownProfile);
    node.setPictureLimit(pictureLimit);
    return node;
  }

  // Before the network is joined: just who I am, so the friend code can be shown and copied
  async function idle(): Promise<P2pState> {
    const id = await (await opts.identities()).get();
    const DHT = await load();
    const key = Buffer.from(DHT.keyPair(keySeed(id.keyPem)).publicKey).toString('hex');
    const d = (await book(id.id)).data;
    return { ...emptyP2pState(), self: { key, name: id.name }, friendHashes: friendHashes(d), sentHashes: sentHashes(d) };
  }

  // A friend request, or the answer to one, that came through a Mumble server. It only changes the saved list: the network
  // is not joined for it, and nobody is contacted before both sides agreed.
  async function viaServer(run: (d: Saved, self: string) => ServerResult, key = ''): Promise<ServerResult> {
    if (node) return node.viaServer(run, key);
    const id = await (await opts.identities()).get();
    const DHT = await load();
    const self = Buffer.from(DHT.keyPair(keySeed(id.keyPem)).publicKey).toString('hex');
    const store = await book(id.id);
    const result = run(store.data, self);
    if (result !== 'none') {
      await store.save();
      emit('state', await idle());
    }
    return result;
  }

  // Receiving an identity's friends and pictures from the desktop app (see electron/pair-core.ts). The page does the WebRTC; this is the
  // meeting point it sets it up through, and where the friends are added. The bundle comes in pieces, like a picture.
  const pairing = createPairing({ load, dhtOptions: opts.dhtOptions, emit: line => emit('pair', line) });
  let bundle: string[] = [];
  let out: string | null = null;
  const pairCalls = {
    'identities.pairJoin': (code: unknown) => pairing.join(String(code ?? '')),
    'identities.pairSend': (line: unknown) => { pairing.send(String(line ?? '')); },
    'identities.pairClose': () => pairing.close(),
    'identities.bundleIn': (offset: unknown, piece: unknown) => {
      if (typeof piece !== 'string') throw new Error('Bad piece');
      if (offset === 0) bundle = [];
      else if (!bundle.length) throw new Error('A piece came out of order');
      bundle.push(piece);
    },
    // Giving this phone's friends (and their pictures) to another of the person's devices, in pieces: bundleOut(id, withCards, offset, length)
    'identities.bundleOut': async (id: unknown, withCards: unknown, offset: unknown, length: unknown, withRemoved?: unknown) => {
      const at = Number(offset), len = Number(length);
      if (!Number.isInteger(at) || at < 0 || !Number.isInteger(len) || len < 1 || len > 1024 * 1024) throw new Error('Bad piece');
      if (at === 0) {
        const store = await opts.identities();
        if (!(await store.list()).identities.some(i => i.id === id)) throw new Error('Identity not found.');
        const i = await store.get(String(id));
        out = await exportBundleText(await book(i.id), profilesOf(i.id), !!withCards, !!withRemoved);
      } else if (out === null) throw new Error('A piece was asked for out of order');
      const size = out!.length;
      const piece = out!.slice(at, at + len);
      if (at + len >= size) out = null;
      return { size, piece };
    },
    'identities.importBundle': async (id: unknown) => {
      const text = bundle.join('');
      bundle = [];
      const store = await opts.identities();
      if (!(await store.list()).identities.some(i => i.id === id)) throw new Error('Identity not found.');
      const i = await store.get(String(id));
      const DHT = await load();
      const self = Buffer.from(DHT.keyPair(keySeed(i.keyPem)).publicKey).toString('hex');
      const r = await importBundleText(await book(i.id), profilesOf(i.id), text, self);
      for (const k of r.removedKeys) node?.dropConnection(k);
      return r;
    }
  };

  const calls: Record<P2pCall, (...a: any[]) => unknown> = {
    'p2p.state': async () => (node ? node.snapshot() : idle()),
    'p2p.start': async () => { const n = await ensure(); await n.start(); return n.snapshot(); },
    'p2p.stop': async () => { await shutdown(); return idle(); },
    'p2p.addFriend': async (code: unknown, name: unknown) => {
      const n = await ensure();
      await n.start();
      await n.addFriend(okKey(code), typeof name === 'string' ? name : '');
    },
    'p2p.serverSent': (hash: unknown, nonce: unknown) => viaServer(d => noteSent(d, String(hash ?? ''), String(nonce ?? '')) ? 'changed' : 'none'),
    'p2p.serverRequest': (code: unknown, name: unknown, hash: unknown, nonce: unknown) => {
      const key = okKey(code);
      return viaServer((d, self) => applyRequest(d, self, key, String(name ?? ''), String(hash ?? ''), String(nonce ?? '')), key);
    },
    'p2p.serverAnswer': (code: unknown, name: unknown, hash: unknown) => {
      const key = okKey(code);
      return viaServer((d, self) => applyAnswer(d, self, key, String(name ?? ''), String(hash ?? '')), key);
    },
    'p2p.acceptRequest': async (key: unknown) => { await node?.acceptRequest(okKey(key)); },
    'p2p.declineRequest': async (key: unknown) => { await node?.declineRequest(okKey(key)); },
    'p2p.removeFriend': async (key: unknown) => { await node?.removeFriend(okKey(key)); },
    'p2p.renameFriend': async (key: unknown, name: unknown) => { await node?.renameFriend(okKey(key), String(name ?? '')); },
    'p2p.setAcceptRequests': async (on: unknown) => { await node?.setAcceptRequests(!!on); },
    'p2p.setPictureLimit': (bytes: unknown) => { const n = Number(bytes); pictureLimit = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; node?.setPictureLimit(pictureLimit); },
    // One piece of a picture of mine, by the name the page gave it (pieces arrive in order)
    'p2p.upload': (name: unknown, offset: unknown, piece: unknown) => {
      if (typeof name !== 'string' || !name || typeof piece !== 'string') throw new Error('Bad picture piece');
      const parts = offset === 0 ? [] : uploads.get(name);
      if (!parts) throw new Error('A picture piece came out of order');
      parts.push(Buffer.from(fromB64(piece)));
      uploads.set(name, parts);
      // A page that gave up leaves pieces behind: few can be waiting at once
      if (uploads.size > 8) uploads.delete(uploads.keys().next().value!);
    },
    'p2p.setProfile': (input: unknown) => { ownProfile = decodeProfile(input); node?.setProfile(ownProfile); },
    // A friend's profile as kept on this phone (nothing needs the network for this). Pictures are named by their size; the page reads
    // them with p2p.profileBytes.
    'p2p.profile': async (key: unknown): Promise<WireProfile | null> => {
      if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return null;
      const id = await (await opts.identities()).get();
      const data = await profilesOf(id.id).read(key, pictureLimit);
      if (!data) return null;
      if (reading) clearTimeout(reading.timer);
      reading = { key, data, timer: setTimeout(() => { reading = null; }, 60_000) };
      return {
        text: data.text,
        slots: Object.fromEntries(Object.entries(data.slots).map(([slot, item]) => [slot, item && item.kind === 'file' ? { ...item, bytes: undefined, size: item.bytes.length } : item]))
      };
    },
    'p2p.profileBytes': (key: unknown, slot: unknown, offset: unknown) => {
      const item = reading && reading.key === key ? reading.data.slots[String(slot) as keyof FriendProfileData['slots']] : null;
      if (!item || item.kind !== 'file') throw new Error('That picture is no longer there');
      const at = Math.max(0, Number(offset) || 0);
      return toB64(item.bytes.subarray(at, at + PIECE));
    },
    'p2p.call': async (key: unknown) => (await node?.callFriend(okKey(key))) ?? false,
    'p2p.accept': async () => (await node?.acceptCall()) ?? false,
    'p2p.decline': () => { node?.declineCall(); },
    'p2p.hangUp': () => { node?.hangUp(); },
    'p2p.sendChat': async (text: unknown) => (await node?.sendChat(text)) ?? false,
    // Setup messages of what is shared in the call; a message that does not fit is dropped (the call has no queue for them)
    'p2p.sendSignal': async (channel: unknown, packet: unknown) => (await node?.sendSignal(channel, fromB64(packet))) ?? false
  };

  const casts = {
    p2pMute: (muted: unknown, deafened: unknown) => { node?.setMute(!!muted, !!deafened); },
    p2pAudio: (frame: unknown, isLast: unknown, opus: unknown) => {
      if (typeof frame !== 'number' || typeof opus !== 'string') return;
      const bytes = fromB64(opus);
      if (bytes.length > 4000) return;
      node?.sendAudio(frame, !!isLast, bytes);
    }
  };

  return { calls: { ...calls, ...pairCalls }, casts, shutdown: async () => { await pairing.close(); await shutdown(); }, inCall: () => callOn };
}

export type MobileP2p = ReturnType<typeof createMobileP2p>;
