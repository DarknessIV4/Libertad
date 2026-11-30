// Friends and calls over HyperDHT: the Electron side. The logic is in p2p-core.ts.
import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import type { IdentityStore } from './identity-store.ts';
import { P2p, FriendStore, ProfileStore, keySeed, noteSent, applyRequest, applyAnswer, friendHashes, sentHashes, type Dht, type Saved, type ServerResult } from './p2p-core.ts';
import { createPairing, exportBundleText, importBundleText } from './pair-core.ts';
import { emptyP2pState, parseFriendCode, type P2pState, type FriendProfileData } from '../src/core/p2p-wire.ts';

interface DhtModule {
  new (opts?: object): Dht;
  keyPair(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
}

const okKey = (v: unknown): string => {
  const key = typeof v === 'string' ? parseFriendCode(v) : null;
  if (!key) throw new Error('That is not a friend code. It is 64 letters and digits (0-9, a-f).');
  return key;
};

// inCall(): a call with a friend is active. The main process must know: a friend call has no Mumble connection, yet the page holds its
// microphone, speakers and Opus codec, so the page may not be hidden, throttled or put to sleep while one is on.
export function registerP2p(identities: () => IdentityStore, onCallChange?: () => void): { inCall: () => boolean } {
  let node: P2p | null = null;
  let callOn = false;
  let dht: Dht | null = null;
  let identityId = '';
  let loading: Promise<DhtModule> | null = null;
  // One saved friend list per identity, shared by the node and by what arrives while offline
  const books = new Map<string, FriendStore>();
  async function book(id: string): Promise<FriendStore> {
    let b = books.get(id);
    if (!b) {
      b = new FriendStore(path.join(app.getPath('userData'), 'friends', `${id}.json`));
      await b.load();
      books.set(id, b);
    }
    return b;
  }

  // What was kept of each friend's profile, per identity: shown even while offline
  const kept = new Map<string, ProfileStore>();
  const profilesOf = (id: string): ProfileStore => {
    let k = kept.get(id);
    if (!k) { k = new ProfileStore(path.join(app.getPath('userData'), 'friend-profiles', id)); kept.set(id, k); }
    return k;
  };
  // My own profile as the page last gave it: handed to every node that is made, so it is not lost when the identity changes
  let ownProfile: unknown = null;
  // The largest picture of a friend that is shown and fetched, in bytes (Settings: 64 Mbit until the page says)
  let pictureLimit = 8_000_000;

  // Not bundled: it and its native parts are loaded from node_modules, the way webtorrent is
  const load = () => (loading ??= (async () => { const spec = 'hyperdht'; return (await import(spec)).default as DhtModule; })());

  const broadcast = (channel: string, ...args: unknown[]) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, ...args);
  };

  // Handing an identity's friends and pictures to another device (see pair-core.ts): the meeting point for the WebRTC setup, and the bundle
  const pairing = createPairing({ load, emit: line => broadcast('identities:pairLine', line) });
  const known = async (id: unknown) => {
    const sid = String(id ?? '');
    if (!(await identities().list()).identities.some(i => i.id === sid)) throw new Error('Identity not found.');
    return identities().get(sid);
  };
  ipcMain.handle('identities:pairOpen', () => pairing.open());
  ipcMain.handle('identities:pairJoin', (_e, code: unknown) => pairing.join(String(code ?? '')));
  ipcMain.handle('identities:pairSend', (_e, line: unknown) => { pairing.send(String(line ?? '')); });
  ipcMain.handle('identities:pairClose', () => pairing.close());
  ipcMain.handle('identities:exportBundle', async (_e, id: unknown, withCards: unknown, withRemoved: unknown) => {
    const i = await known(id);
    return exportBundleText(await book(i.id), profilesOf(i.id), !!withCards, !!withRemoved);
  });
  ipcMain.handle('identities:importBundle', async (_e, id: unknown, text: unknown) => {
    const i = await known(id);
    const DHT = await load();
    const self = Buffer.from(DHT.keyPair(keySeed(i.keyPem)).publicKey).toString('hex');
    const r = await importBundleText(await book(i.id), profilesOf(i.id), String(text ?? ''), self);
    // Friends the other device had removed: their connections end too, and the list on screen follows
    for (const k of r.removedKeys) node?.dropConnection(k);
    return r;
  });

  async function shutdown(): Promise<void> {
    const n = node, d = dht;
    node = null; dht = null; identityId = '';
    if (callOn) { callOn = false; try { onCallChange?.(); } catch { /* not ready */ } }
    await n?.stop();
    await d?.destroy().catch(() => {});
  }

  // The node for the identity that is the default now; a different default replaces it
  async function ensure(): Promise<P2p> {
    const id = await identities().get();
    if (node && identityId === id.id) return node;
    await shutdown();
    const DHT = await load();
    const keyPair = DHT.keyPair(keySeed(id.keyPem));
    const store = await book(id.id);
    dht = new DHT();
    // A dropped connection reports itself here; nobody needs to hear about it
    (dht as unknown as { on?: (ev: string, fn: () => void) => void }).on?.('error', () => {});
    identityId = id.id;
    node = new P2p({
      dht, keyPair, store, name: id.name, hash: id.fingerprint,
      profiles: profilesOf(id.id),
      onProfile: key => broadcast('p2p:profile', key),
      onState: s => {
        const on = s.call?.state === 'active';
        broadcast('p2p:state', s);
        if (on !== callOn) { callOn = on; try { onCallChange?.(); } catch { /* not ready */ } }
      },
      onAudio: (key, frame, isLast, opus) => broadcast('p2p:audio', key, frame, isLast, opus),
      onSignal: (key, channel, packet) => broadcast('p2p:signal', key, channel, packet)
    });
    if (ownProfile) node.setProfile(ownProfile);
    node.setPictureLimit(pictureLimit);
    return node;
  }

  // Before the network is joined: just who I am, so the friend code can be shown and copied
  async function idle(): Promise<P2pState> {
    const id = await identities().get();
    const DHT = await load();
    const key = Buffer.from(DHT.keyPair(keySeed(id.keyPem)).publicKey).toString('hex');
    const d = (await book(id.id)).data;
    return { ...emptyP2pState(), self: { key, name: id.name }, friendHashes: friendHashes(d), sentHashes: sentHashes(d) };
  }

  // A friend request, or the answer to one, that came through a Mumble server. It only changes the saved list: the
  // network is not joined for it, and nobody is contacted before both sides agreed.
  async function viaServer(run: (d: Saved, self: string) => ServerResult, key = ''): Promise<ServerResult> {
    if (node) return node.viaServer(run, key);
    const id = await identities().get();
    const DHT = await load();
    const self = Buffer.from(DHT.keyPair(keySeed(id.keyPem)).publicKey).toString('hex');
    const store = await book(id.id);
    const result = run(store.data, self);
    if (result !== 'none') {
      await store.save();
      broadcast('p2p:state', await idle());
    }
    return result;
  }

  // Settings > Developer: is the DHT up, and can other computers reach this one directly (hole punching)
  ipcMain.handle('p2p:dhtInfo', () => {
    const d = dht as unknown as { bootstrapped?: boolean; host?: string | null; port?: number; firewalled?: boolean; randomized?: boolean } | null;
    if (!d) return { running: false, bootstrapped: false, host: '', port: 0, firewalled: true, randomized: false, online: 0, friends: 0 };
    const s = node?.snapshot();
    return { running: true, bootstrapped: !!d.bootstrapped, host: d.host ?? '', port: d.port ?? 0, firewalled: d.firewalled !== false, randomized: !!d.randomized,
      online: s?.friends.filter(f => f.online).length ?? 0, friends: s?.friends.length ?? 0 };
  });
  ipcMain.handle('p2p:state', async () => (node ? node.snapshot() : idle()));
  ipcMain.handle('p2p:start', async () => { const n = await ensure(); await n.start(); return n.snapshot(); });
  ipcMain.handle('p2p:stop', async () => { await shutdown(); return idle(); });

  ipcMain.handle('p2p:addFriend', async (_e, code: unknown, name: unknown) => {
    const n = await ensure();
    await n.start();
    await n.addFriend(okKey(code), typeof name === 'string' ? name : '');
  });
  ipcMain.handle('p2p:serverSent', (_e, hash: unknown, nonce: unknown) => viaServer(d => noteSent(d, String(hash ?? ''), String(nonce ?? '')) ? 'changed' : 'none'));
  ipcMain.handle('p2p:serverRequest', (_e, code: unknown, name: unknown, hash: unknown, nonce: unknown) => {
    const key = okKey(code);
    return viaServer((d, self) => applyRequest(d, self, key, String(name ?? ''), String(hash ?? ''), String(nonce ?? '')), key);
  });
  ipcMain.handle('p2p:serverAnswer', (_e, code: unknown, name: unknown, hash: unknown) => {
    const key = okKey(code);
    return viaServer((d, self) => applyAnswer(d, self, key, String(name ?? ''), String(hash ?? '')), key);
  });
  ipcMain.handle('p2p:acceptRequest', async (_e, key: unknown) => { await node?.acceptRequest(okKey(key)); });
  ipcMain.handle('p2p:declineRequest', async (_e, key: unknown) => { await node?.declineRequest(okKey(key)); });
  ipcMain.handle('p2p:removeFriend', async (_e, key: unknown) => { await node?.removeFriend(okKey(key)); });
  ipcMain.handle('p2p:renameFriend', async (_e, key: unknown, name: unknown) => { await node?.renameFriend(okKey(key), String(name ?? '')); });
  ipcMain.handle('p2p:acceptRequests', async (_e, on: unknown) => { await node?.setAcceptRequests(!!on); });

  // My profile, for friends: text, colors and the bytes of pictures. Sent to them when it differs from the last one.
  ipcMain.handle('p2p:setPictureLimit', (_e, bytes: unknown) => { const n = Number(bytes); pictureLimit = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; node?.setPictureLimit(pictureLimit); });
  ipcMain.handle('p2p:setProfile', (_e, input: unknown) => { ownProfile = input; node?.setProfile(input); });
  // A friend's profile as kept on this computer (nothing needs the network for this)
  ipcMain.handle('p2p:profile', async (_e, key: unknown): Promise<FriendProfileData | null> => {
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return null;
    const id = await identities().get();
    return profilesOf(id.id).read(key, pictureLimit);
  });

  ipcMain.handle('p2p:call', (_e, key: unknown) => node?.callFriend(okKey(key)) ?? false);
  ipcMain.handle('p2p:accept', () => node?.acceptCall() ?? false);
  ipcMain.handle('p2p:decline', () => { node?.declineCall(); });
  ipcMain.handle('p2p:hangup', () => { node?.hangUp(); });
  ipcMain.handle('p2p:chat', (_e, text: unknown) => node?.sendChat(text) ?? false);
  ipcMain.on('p2p:mute', (_e, muted: unknown, deafened: unknown) => node?.setMute(!!muted, !!deafened));
  // Setup messages of what is shared in the call; a message that does not fit is dropped (the call has no queue for them)
  ipcMain.handle('p2p:signal', (_e, channel: unknown, packet: unknown) => node?.sendSignal(channel, packet) ?? false);
  ipcMain.on('p2p:audio', (_e, frame: unknown, isLast: unknown, opus: unknown) => {
    if (!(opus instanceof Uint8Array) || opus.length > 4000 || typeof frame !== 'number') return;
    node?.sendAudio(frame, !!isLast, opus);
  });

  app.on('will-quit', () => { void shutdown(); void pairing.close(); });
  return { inCall: () => callOn };
}
