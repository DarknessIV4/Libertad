import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import type { IdentityStore } from '../../../electron/identity-store.ts';
import {
  P2p, FriendStore, ProfileStore, keySeed, callKeySeed, mlsSignSeed, noteSent, applyRequest, applyAnswer, friendHashes, sentHashes, sentCallKeys,
  type Dht, type Saved, type ServerResult
} from '../../../electron/p2p-core.ts';
import { emptyP2pState, parseFriendCode, type P2pState, type FriendProfileData } from '../../../src/core/p2p-wire.ts';
import { parseBootstrap } from '../../../src/core/bootstrap.ts';
import { nodeOptions, setNamedBootstrap, warmUp, withRelay } from '../../../src/core/dht-net.ts';
import { startDirect } from '../../../electron/dht-direct.ts';
import { withTunnels } from '../../../electron/dht-tunnel.ts';
import { createPairing, importBundleText, exportBundleText } from '../../../electron/pair-core.ts';
import { exportGroupsText, importGroupsText } from '../../../electron/group-sync.ts';
import { toB64, fromB64 } from './connections.ts';
import { GroupStore, setGroupHistory, setGroupShare } from '../../../electron/group-store.ts';
import { idleGroups, idleMessages, idleDelete, idleClear } from '../../../electron/group-hub.ts';
import type { P2pCall, P2pEventMsg, GroupAudioIn } from '../../shared/protocol.ts';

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
  // For a group invitation, `group` is set and `from` is the friend who invited me.
  onRing?: (name: string | null, group?: { group: true; from: string }) => void;
  // Where hyperdht comes from (tests give a node on a local test network)
  loadDht?: () => Promise<DhtModule>;
  // Passed to every DHT that is made (tests: a bootstrap list)
  dhtOptions?: () => object | undefined;
  // Waits between attempts to reach a friend who is not online, and how long an unanswered call rings (tests make them short)
  retryMs?: number[];
  ringMs?: number;
  // Group calls: how long a lost link may be mended, and how long someone who accepted has to get through (tests make them short)
  groupGraceMs?: number;
  groupJoinMs?: number;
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
  // The load is kept, not the finished store, so two callers at start-up share one copy of the file
  const books = new Map<string, Promise<FriendStore>>();
  const kept = new Map<string, ProfileStore>();
  let ownProfile: unknown = null;
  let pictureLimit = 8_000_000;
  // DHT bootstrap nodes named in Settings, Advanced; none means the ones in opts.dhtOptions (tests) or the public ones
  let bootstrap: string[] = [];
  let stopDirect: (() => Promise<void>) | null = null;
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

  // Group call audio to the page: the packets of each 20 ms tick leave as one message
  let inbox: GroupAudioIn[] = [];
  let inboxTimer: ReturnType<typeof setTimeout> | null = null;
  const flushInbox = () => {
    inboxTimer = null;
    const batch = inbox;
    inbox = [];
    if (batch.length) emit('groupAudio', batch);
  };
  const groupAudioIn = (id: number, frame: number, last: boolean, opus: Uint8Array, music?: boolean, fx?: boolean) => {
    inbox.push({ id, frame, last, b64: toB64(opus), ...(music && { music: true }), ...(fx && { fx: true }) });
    if (inbox.length >= 64) { if (inboxTimer) clearTimeout(inboxTimer); flushInbox(); }
    else inboxTimer ??= setTimeout(flushInbox, 20);
  };

  function book(id: string): Promise<FriendStore> {
    let b = books.get(id);
    if (!b) {
      const made = new FriendStore(path.join(opts.dataDir(), 'friends', `${id}.json`));
      b = made.load().then(() => made);
      books.set(id, b);
      b.catch(() => books.delete(id));
    }
    return b;
  }
  const gstores = new Map<string, Promise<GroupStore>>();
  function groupsOf(id: string): Promise<GroupStore> {
    let g = gstores.get(id);
    if (!g) {
      const made = new GroupStore(path.join(opts.dataDir(), 'groups', id));
      g = made.load().then(() => made);
      gstores.set(id, g);
      g.catch(() => gstores.delete(id));
    }
    return g;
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

  // Starting, stopping and switching identity change the one node everything hangs on, and each takes many awaits (loading hyperdht,
  // the friend book, the groups, stopping the old node). The page asks for a start from several places at launch (going online, a
  // linked device that sent friends, the background service), and two of them overlapping each made a node: the second tore the first
  // one's DHT down underneath it, and the first kept going on a dead socket. One at a time, so a second start finds the first's node.
  let gate: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const next = gate.then(run, run);
    gate = next.catch(() => {});
    return next;
  };

  async function shutdownNow(): Promise<void> {
    const n = node, d = dht;
    node = null; dht = null; identityId = '';
    setCall(false);
    try { opts.onRing?.(null); } catch { /* not ready */ }
    const direct = stopDirect;
    stopDirect = null;
    await direct?.();
    await n?.stop();
    await d?.destroy().catch(() => {});
  }

  const shutdown = (): Promise<void> => exclusive(shutdownNow);

  // The node for the identity that is the default now; a different default replaces it
  const ensure = (): Promise<P2p> => exclusive(ensureNow);
  async function ensureNow(): Promise<P2p> {
    const id = await (await opts.identities()).get();
    if (node && identityId === id.id) return node;
    await shutdownNow();
    const DHT = await load();
    const keyPair = DHT.keyPair(keySeed(id.keyPem));
    const store = await book(id.id);
    // The bootstrap nodes of Settings (when named) over the options tests give: the same for every node the app makes (src/core/dht-net.ts)
    dht = withTunnels(withRelay(new DHT(nodeOptions(opts.dhtOptions?.()))));
    // A dropped connection reports itself here; nobody needs to hear about it
    (dht as unknown as { on?: (ev: string, fn: () => void) => void }).on?.('error', () => {});
    // What the phone's network allows, once joining has been tried: no bootstrap here means DNS or UDP does not work inside
    // the backend (nothing can be found); bootstrapped but firewalled/randomized means the routers will not let a friend in
    const started = Date.now(), joined = dht;
    const report = (when: string) => console.log(`[p2p] DHT ${when} (${Math.round((Date.now() - started) / 1000)}s): bootstrapped ${joined.bootstrapped} | firewalled ${joined.firewalled} | randomized ${joined.randomized} | nodes ${joined.nodes?.length ?? '-'} | public ${joined.host ?? '-'}:${joined.port ?? '-'}`);
    void (joined as unknown as { ready?: () => Promise<void> }).ready?.().then(() => report('ready'), e => console.log('[p2p] DHT could not start:', (e as Error)?.message));
    for (const t of [30_000, 120_000]) setTimeout(() => { if (dht === joined) report('status'); }, t).unref?.();
    identityId = id.id;
    node = new P2p({
      dht, keyPair, store, name: id.name, hash: id.fingerprint,
      // A phone that has just started knows too little of the network to punch through a router: friends over the internet are tried again once it does
      warm: () => warmUp(joined),
      callKeyPair: DHT.keyPair(callKeySeed(id.keyPem)),
      mlsSeed: mlsSignSeed(id.keyPem),
      profiles: profilesOf(id.id),
      groupStore: await groupsOf(id.id),
      onGroupChat: (gid, m) => emit('sgChat', gid, m),
      onGroupTyping: (gid, keys) => emit('sgTyping', gid, keys),
      onGroupFile: e => emit('sgFile', e),
      retryMs: opts.retryMs,
      ringMs: opts.ringMs,
      groupGraceMs: opts.groupGraceMs,
      groupJoinMs: opts.groupJoinMs,
      onProfile: key => emit('profile', key),
      onState: s => {
        emit('state', s);
        // A call with a friend, or a group call, that is active: the app stays awake and the page is kept running
        setCall(s.call?.state === 'active' || s.group?.state === 'active');
        // Ringing: a friend calling, or an invitation to a group call (the group's name, and who invited me)
        const ringing = s.call?.dir === 'in' && s.call.state === 'ringing';
        const named = (key: string) => s.friends.find(f => f.key === key)?.name || `${key.slice(0, 8)}…`;
        const invited = s.group?.state === 'ringing' && s.group.role === 'member' ? s.group : null;
        try {
          if (invited) opts.onRing?.(invited.name, { group: true, from: invited.inviter ? named(invited.inviter) : '' });
          else opts.onRing?.(ringing ? named(s.call!.key) : null);
        } catch { /* not ready */ }
      },
      onAudio: (key, frame, isLast, opus) => emit('audio', key, frame, isLast, toB64(opus)),
      onGroupAudio: groupAudioIn,
      onSignal: (key, channel, packet) => emit('signal', key, channel, toB64(packet)),
      onGroupSignal: (id, channel, packet) => emit('groupSignal', id, channel, toB64(packet))
    });
    const made = node;
    stopDirect = startDirect({
      self: [keyPair.publicKey, DHT.keyPair(callKeySeed(id.keyPem)).publicKey], friends: () => store.data.friends,
      found: () => made.networkChanged(), log: line => console.log(line)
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
    // Saved groups know me by my call key (see group-hub.ts), not my friend key
    const groupKey = Buffer.from(DHT.keyPair(callKeySeed(id.keyPem)).publicKey).toString('hex');
    const d = (await book(id.id)).data;
    // The saved friends are listed too (nobody online): their names, pictures and cards are kept here, and a saved group knows which of its members are friends
    const owners = new Map(d.friends.flatMap(f => (f.callKey ? [[f.callKey, f.key] as const] : [])));
    const named = (k: string) => d.friends.find(f => f.key === k)?.name || `${k.slice(0, 8)}…`;
    return {
      ...emptyP2pState(), self: { key, name: id.name },
      friends: d.friends.map(f => ({ key: f.key, name: f.name, status: f.status, online: false, ...(f.hash && { hash: f.hash }) })),
      friendHashes: friendHashes(d), sentHashes: sentHashes(d), sentCallKeys: sentCallKeys(d),
      groups: idleGroups(await groupsOf(id.id), groupKey, k => owners.get(k), named, d.friends)
    };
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
    // The saved groups for another of the person's devices: small (no messages), so one call each way
    'identities.groupsOut': async (id: unknown, withRemoved?: unknown) => {
      const store = await opts.identities();
      if (!(await store.list()).identities.some(i => i.id === id)) throw new Error('Identity not found.');
      const i = await store.get(String(id));
      return exportGroupsText(await groupsOf(i.id), !!withRemoved);
    },
    'identities.groupsIn': async (id: unknown, text: unknown) => {
      const store = await opts.identities();
      if (!(await store.list()).identities.some(i => i.id === id)) throw new Error('Identity not found.');
      const i = await store.get(String(id));
      const groups = await groupsOf(i.id);
      const live = node && identityId === i.id ? node : null;
      const r = await importGroupsText(groups, String(text ?? ''), live ? gid => live.forgetSavedGroup(gid) : undefined);
      if (live) await live.adoptSavedGroups();
      else emit('state', await idle());
      return { added: r.added, removed: r.removed };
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
    'p2p.setProfileText': (text: unknown) => {
      ownProfile = { ...((ownProfile as object | null) ?? { slots: {} }), text: typeof text === 'string' ? text : '' };
      node?.setProfileText(text);
    },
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
    // Group calls (electron/group-core.ts, shared with the desktop app)
    'p2p.groupStart': async (friendKeys: unknown, name: unknown) => (await node?.startGroup(friendKeys, typeof name === 'string' ? name : '')) ?? false,
    'p2p.groupInvite': (friendKeys: unknown) => node?.inviteGroup(friendKeys) ?? 0,
    'p2p.groupAccept': () => node?.acceptGroup() ?? false,
    'p2p.groupDecline': () => { node?.declineGroup(); },
    'p2p.groupLeave': () => { node?.leaveGroup(); },
    'p2p.groupEnd': () => node?.endGroup() ?? false,
    'p2p.groupKick': (id: unknown) => node?.kickGroup(id) ?? false,
    // Saved groups (electron/group-hub.ts, shared with the desktop app)
    'p2p.sgCreate': async (name: unknown, friendKeys: unknown) => { const n = await ensure(); await n.start(); return n.createSavedGroup(name, friendKeys); },
    'p2p.sgHistory': (keep: unknown, limit: unknown) => { setGroupHistory(keep, limit); },
    // Share history with others; pictures cross this bridge as base64 text
    'p2p.sgShare': (on: unknown, messages: unknown, images: unknown) => { setGroupShare(on, messages, images); node?.savedGroupShareChanged(); },
    'p2p.sgPoll': (id: unknown, question: unknown, opts: unknown, multi: unknown, hide: unknown, end: unknown) => node?.sendSavedGroupPoll(id, question, opts, multi, hide, end) ?? false,
    'p2p.sgVote': (id: unknown, pollId: unknown, picks: unknown) => node?.voteSavedGroup(id, pollId, picks) ?? false,
    'p2p.sgSendImage': (id: unknown, b64: unknown, text: unknown, re: unknown) => (typeof b64 === 'string' ? node?.sendSavedGroupImage(id, new Uint8Array(Buffer.from(b64, 'base64')), text, re) : false) ?? false,
    'p2p.sgImage': (id: unknown, h: unknown) => { const b = node?.savedGroupImage(id, h); return b ? Buffer.from(b).toString('base64') : null; },
    'p2p.sgFileBegin': (id: unknown, name: unknown, size: unknown, mime: unknown) => node?.beginGroupFile(id, name, size, mime) ?? null,
    'p2p.sgFilePiece': (up: unknown, offset: unknown, b64: unknown) => (typeof b64 === 'string' ? node?.groupFilePiece(up, offset, new Uint8Array(Buffer.from(b64, 'base64'))) : false) ?? false,
    'p2p.sgFileEnd': (up: unknown, text: unknown, re: unknown) => node?.endGroupFile(up, text, re) ?? false,
    'p2p.sgFileAbort': (up: unknown) => { node?.abortGroupFile(up); },
    'p2p.sgFileGet': (id: unknown, h: unknown) => node?.getGroupFile(id, h) ?? false,
    'p2p.sgFileCancel': (id: unknown, h: unknown) => node?.cancelGroupFile(id, h) ?? false,
    'p2p.sgFileRead': async (id: unknown, h: unknown, off: unknown, len: unknown) => { const b = await node?.readGroupFile(id, h, off, len); return b ? Buffer.from(b).toString('base64') : null; },
    'p2p.sgForget': async (id: unknown) => {
      if (node) return node.forgetSavedGroup(id);
      if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return false;
      const i = await (await opts.identities()).get();
      await (await groupsOf(i.id)).remove(id);
      emit('state', await idle());
      return true;
    },
    'p2p.sgRename': (id: unknown, name: unknown) => node?.renameSavedGroup(id, name) ?? false,
    'p2p.sgCall': async (id: unknown, ring: unknown) => (await node?.callSavedGroup(id, ring)) ?? false,
    'p2p.sgJoin': (id: unknown) => node?.joinSavedGroup(id) ?? false,
    'p2p.sgInvite': (id: unknown, who: unknown) => node?.inviteSavedGroup(id, who) ?? 0,
    // Add friend from a member of a group (their call key): my friend code goes over the group's own link; answers what to tell the person, '' when sent
    'p2p.sgFriendRequest': (id: unknown, callKey: unknown) => node?.requestGroupFriend(id, callKey) ?? 'You are offline. Go online in Friends.',
    // Roles of a group, and commands for a person in its call (electron/group-hub.ts, shared with the desktop app)
    'p2p.sgChannel': (id: unknown, kind: unknown, ch: unknown) => node?.useGroupChannel(id, kind, ch) ?? false,
    'p2p.sgRoles': (id: unknown, act: unknown) => node?.groupRoles(id, act) ?? 'You are offline. Go online in Friends.',
    'p2p.sgMod': (id: unknown, member: unknown, op: unknown) => node?.groupMod(id, member, op) ?? 'You are offline. Go online in Friends.',
    'p2p.sgSend': (id: unknown, text: unknown, re: unknown) => node?.sendSavedGroup(id, text, re) ?? false,
    'p2p.sgEdit': (id: unknown, msgId: unknown, text: unknown) => node?.editSavedGroupMessage(id, msgId, text) ?? false,
    'p2p.sgDelete': async (id: unknown, msgId: unknown) => {
      if (node) return node.deleteSavedGroupMessage(id, msgId);
      if (typeof id !== 'string' || typeof msgId !== 'string') return false;
      const i = await (await opts.identities()).get();
      const DHT = await load();
      const key = Buffer.from(DHT.keyPair(callKeySeed(i.keyPem)).publicKey).toString('hex');
      return idleDelete(await groupsOf(i.id), id, msgId, key);
    },
    'p2p.sgClear': async (id: unknown) => {
      if (node) return node.clearSavedGroupMessages(id);
      if (typeof id !== 'string') return false;
      const i = await (await opts.identities()).get();
      return idleClear(await groupsOf(i.id), id);
    },
    'p2p.sgMessages': async (id: unknown) => {
      if (node) return node.savedGroupMessages(id);
      const i = await (await opts.identities()).get();
      const DHT = await load();
      const key = Buffer.from(DHT.keyPair(callKeySeed(i.keyPem)).publicKey).toString('hex');
      return typeof id === 'string' ? idleMessages(await groupsOf(i.id), id, key) : [];
    },
    'p2p.sgRead': (id: unknown) => { node?.readSavedGroup(id); },
    'p2p.sgTyping': (id: unknown, on: unknown) => node?.typingSavedGroup(id, on) ?? false,
    'p2p.groupDevice': (facts: unknown) => { node?.setGroupDevice(facts); },
    'p2p.groupLoad': () => node?.groupLoadKbps() ?? 0,
    // The bootstrap nodes of Settings, Advanced; a running node keeps its list, so true means it has to be started again
    'p2p.setBootstrap': (text: unknown) => {
      const next = parseBootstrap(typeof text === 'string' ? text : '').list;
      const changed = next.join(' ') !== bootstrap.join(' ');
      bootstrap = next;
      setNamedBootstrap(next);   // linked devices and pairing start from the same nodes
      return changed && !!dht;
    },
    // The network under the phone changed (Wi-Fi to mobile data, a new Wi-Fi, the phone woke up): the node announces itself again and friends
    // who are away are tried at once
    'p2p.networkChanged': () => { node?.networkChanged(); },
    // Setup messages of what is shared in the call; a message that does not fit is dropped (the call has no queue for them)
    'p2p.sendSignal': async (channel: unknown, packet: unknown) => (await node?.sendSignal(channel, fromB64(packet))) ?? false,
    'p2p.sendGroupSignal': async (to: unknown, channel: unknown, packet: unknown) => (await node?.sendGroupSignal(to, channel, fromB64(packet))) ?? false
  };

  const casts = {
    p2pMute: (muted: unknown, deafened: unknown) => { node?.setMute(!!muted, !!deafened); },
    p2pAudio: (frame: unknown, isLast: unknown, opus: unknown) => {
      if (typeof frame !== 'number' || typeof opus !== 'string') return;
      const bytes = fromB64(opus);
      if (bytes.length > 4000) return;
      node?.sendAudio(frame, !!isLast, bytes);
    },
    // The page's group call packets of one tick: [{ frame, last, level, b64 }]
    p2pGroupAudio: (batch: unknown) => {
      if (!Array.isArray(batch)) return;
      for (const p of batch.slice(0, 64)) {
        if (!p || typeof p.frame !== 'number' || typeof p.b64 !== 'string') continue;
        const bytes = fromB64(p.b64);
        if (bytes.length > 4000) continue;
        node?.sendGroupAudio(p.frame, !!p.last, p.level, bytes);
      }
    },
    // One packet of my music in the group call (sent whatever my mute and deafen are), and the name of the song ('' for none)
    p2pGroupMusic: (frame: unknown, isLast: unknown, opus: unknown) => {
      if (typeof frame !== 'number' || typeof opus !== 'string') return;
      const bytes = fromB64(opus);
      if (bytes.length > 4000) return;
      node?.sendGroupMusic(frame, !!isLast, bytes);
    },
    // One packet of a sound effect I play in the group call (a stream of its own, no name)
    p2pGroupFx: (frame: unknown, isLast: unknown, opus: unknown) => {
      if (typeof frame !== 'number' || typeof opus !== 'string') return;
      const bytes = fromB64(opus);
      if (bytes.length > 4000) return;
      node?.sendGroupFx(frame, !!isLast, bytes);
    },
    p2pGroupMusicName: (name: unknown) => { node?.setGroupMusic(typeof name === 'string' ? name : ''); }
  };

  // Settings > Developer: is the DHT up, and can other phones and computers reach this one directly (hole punching)
  const dhtInfo = () => {
    const d = dht as unknown as { bootstrapped?: boolean; host?: string | null; port?: number; firewalled?: boolean; randomized?: boolean; nodes?: { length: number } } | null;
    if (!d) return { running: false, bootstrapped: false, host: '', port: 0, firewalled: true, randomized: false, online: 0, friends: 0 };
    const s = node?.snapshot();
    return { running: true, bootstrapped: !!d.bootstrapped, host: d.host ?? '', port: d.port ?? 0, firewalled: d.firewalled !== false, randomized: !!d.randomized, nodes: d.nodes?.length,
      online: s?.friends.filter(f => f.online).length ?? 0, friends: s?.friends.length ?? 0 };
  };

  return { dhtInfo, calls: { ...calls, ...pairCalls }, casts, shutdown: async () => { await pairing.close(); await shutdown(); }, inCall: () => callOn };
}

export type MobileP2p = ReturnType<typeof createMobileP2p>;
