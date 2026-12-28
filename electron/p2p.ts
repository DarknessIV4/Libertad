// Friends and calls over HyperDHT: the Electron side. The logic is in p2p-core.ts.
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { IdentityStore } from './identity-store.ts';
import { GroupStore, setGroupHistory, setGroupShare, flushGroupStores } from './group-store.ts';
import { idleGroups, idleMessages, idleDelete, idleClear } from './group-hub.ts';
import { P2p, FriendStore, ProfileStore, keySeed, callKeySeed, mlsSignSeed, noteSent, applyRequest, applyAnswer, friendHashes, sentHashes, sentCallKeys, type Dht, type Saved, type ServerResult } from './p2p-core.ts';
import { createPairing, exportBundleText, importBundleText } from './pair-core.ts';
import { exportGroupsText, importGroupsText } from './group-sync.ts';
import { emptyP2pState, parseFriendCode, type P2pState, type FriendProfileData } from '../src/core/p2p-wire.ts';
import { parseBootstrap } from '../src/core/bootstrap.ts';
import { nodeOptions, setNamedBootstrap, warmUp, withRelay } from '../src/core/dht-net.ts';
import { startDirect } from './dht-direct.ts';
import { withTunnels } from './dht-tunnel.ts';
import { withTcp } from './dht-tcp.ts';
import { chooseUdpPort, claimPort, offerFirewall, setDirectWanted } from './firewall.ts';
import { portReader, reportPort } from './port-state.ts';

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
export function registerP2p(identities: () => IdentityStore, onCallChange?: () => void, onLog?: (line: string) => void): { inCall: () => boolean } {
  let node: P2p | null = null;
  let callOn = false;
  let dht: Dht | null = null;
  let identityId = '';
  let stopDirect: (() => Promise<void>) | null = null;
  let loading: Promise<DhtModule> | null = null;
  // One saved friend list per identity, shared by the node and by what arrives while offline
  // The load is kept, not the finished store: two callers at start-up (the idle state and the node) must get the same one, not each their own
  // copy of the same file, of which the last to be written would undo the other
  const books = new Map<string, Promise<FriendStore>>();
  function book(id: string): Promise<FriendStore> {
    let b = books.get(id);
    if (!b) {
      const made = new FriendStore(path.join(app.getPath('userData'), 'friends', `${id}.json`));
      b = made.load().then(() => made);
      books.set(id, b);
      b.catch(() => books.delete(id));
    }
    return b;
  }

  // The saved groups of each identity, loaded once and kept while offline too
  const gstores = new Map<string, Promise<GroupStore>>();
  function groupsOf(id: string): Promise<GroupStore> {
    let g = gstores.get(id);
    if (!g) {
      const made = new GroupStore(path.join(app.getPath('userData'), 'groups', id));
      g = made.load().then(() => made);
      gstores.set(id, g);
      g.catch(() => gstores.delete(id));
    }
    return g;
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
  // DHT bootstrap nodes named in Settings, Advanced; none means the public ones HyperDHT starts from
  let bootstrap: string[] = [];

  // Not bundled: it and its native parts are loaded from node_modules, the way webtorrent is
  const load = () => (loading ??= (async () => { const spec = 'hyperdht'; return (await import(spec)).default as DhtModule; })());

  const broadcast = (channel: string, ...args: unknown[]) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, ...args);
  };

  // Handing an identity's friends and pictures to another device (see pair-core.ts): the meeting point for the WebRTC setup, and the bundle
  const pairing = createPairing({ load, emit: line => broadcast('identities:pairLine', line), onLan: port => reportPort('pair', port) });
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

  // The saved groups of an identity, for another of the person's devices (electron/group-sync.ts)
  ipcMain.handle('identities:exportGroups', async (_e, id: unknown, withRemoved: unknown) => {
    const i = await known(id);
    return exportGroupsText(await groupsOf(i.id), !!withRemoved);
  });
  ipcMain.handle('identities:importGroups', async (_e, id: unknown, text: unknown) => {
    const i = await known(id);
    const store = await groupsOf(i.id);
    const live = node && identityId === i.id ? node : null;
    const r = await importGroupsText(store, String(text ?? ''), live ? gid => live.forgetSavedGroup(gid) : undefined);
    if (live) await live.adoptSavedGroups();
    else broadcast('p2p:state', await idle());
    return { added: r.added, removed: r.removed };
  });

  // Going offline must always finish: stopping waits for the network in several places, and a bad network never answers.
  // Whatever is still waiting after these limits is let go (force: the sockets close without telling the network).
  const within = (ms: number, p: Promise<unknown> | undefined) => Promise.race([p?.catch(() => {}), new Promise<void>(r => setTimeout(r, ms))]);
  // Raised by every shutdown: a node that was being made when the person went offline must not come online afterwards
  let generation = 0;
  async function shutdown(): Promise<void> {
    const n = node, d = dht;
    generation++;
    node = null; dht = null; identityId = '';
    const direct = stopDirect;
    stopDirect = null;
    await within(3000, direct?.());
    if (callOn) { callOn = false; try { onCallChange?.(); } catch { /* not ready */ } }
    await within(6000, n?.stop());
    await within(3000, (d as unknown as { destroy(o?: { force?: boolean }): Promise<void> } | null)?.destroy({ force: true }));
  }

  // The node for the identity that is the default now; a different default replaces it
  // One at a time: two callers (the page starting, a group being made) must not each make a node
  let ensuring: Promise<P2p> | null = null;
  const ensure = (): Promise<P2p> => (ensuring ??= ensureNow().finally(() => { ensuring = null; }));
  const STOPPED = 'Stopped';
  async function ensureNow(): Promise<P2p> {
    const id = await identities().get();
    if (node && identityId === id.id) return node;
    await shutdown();
    const gen = generation;
    const DHT = await load();
    const keyPair = DHT.keyPair(keySeed(id.keyPem));
    const store = await book(id.id);
    const groupsHere = await groupsOf(id.id);
    if (gen !== generation) throw new Error(STOPPED);
    // A stable UDP port (electron/firewall.ts), so one firewall rule keeps working; 0 = the system chooses
    const port = await chooseUdpPort();
    if (gen !== generation) throw new Error(STOPPED);
    // [port, port + 1] is the range HyperDHT tries to bind: a single number would let it settle on one of the next five ports when the
    // first is taken, which the firewall rule is not for (the Developer tab then showed a port other than the one that was set)
    dht = withTunnels(withTcp(withRelay(new DHT(nodeOptions(port ? { port: [port, port + 1] } : undefined))), {
      keyPair, make: udx => withRelay(new DHT({ ...nodeOptions(), udx, ephemeral: true }))
    }));
    const mine = dht;
    // Friends saved, joined, nobody online and the node firewalled: offer once to open the firewall for this app
    setTimeout(() => {
      if (dht !== mine) return;
      const f = (mine as unknown as { firewalled?: boolean }).firewalled !== false;
      const sn = node?.snapshot();
      if (f && sn && sn.friends.length > 0 && !sn.friends.some(x => x.online)) void offerFirewall(BrowserWindow.getAllWindows()[0] ?? null).catch(() => {});
    }, 30_000);
    // A dropped connection reports itself here; nobody needs to hear about it
    (dht as unknown as { on?: (ev: string, fn: () => void) => void }).on?.('error', () => {});
    identityId = id.id;
    node = new P2p({
      dht, keyPair, store, name: id.name, hash: id.fingerprint,
      warm: () => warmUp(mine),
      callKeyPair: DHT.keyPair(callKeySeed(id.keyPem)),
      mlsSeed: mlsSignSeed(id.keyPem),
      profiles: profilesOf(id.id),
      groupStore: groupsHere,
      onGroupChat: (gid, m) => broadcast('p2p:sgChat', gid, m),
      onGroupTyping: (gid, keys) => broadcast('p2p:sgTyping', gid, keys),
      onGroupFile: e => broadcast('p2p:sgFile', e),
      onProfile: key => broadcast('p2p:profile', key),
      onState: s => {
        // A call with a friend, or a group call, that is active: the page holds the microphone and speakers
        const on = s.call?.state === 'active' || s.group?.state === 'active';
        broadcast('p2p:state', s);
        if (on !== callOn) { callOn = on; try { onCallChange?.(); } catch { /* not ready */ } }
      },
      onAudio: (key, frame, isLast, opus) => broadcast('p2p:audio', key, frame, isLast, opus),
      onGroupAudio: (id, frame, isLast, opus, music, fx) => broadcast('p2p:groupAudio', id, frame, isLast, opus, !!music, !!fx),
      onSignal: (key, channel, packet) => broadcast('p2p:signal', key, channel, packet),
      onGroupSignal: (id, channel, packet) => broadcast('p2p:groupSignal', id, channel, packet),
      onLog
    });
    const made = node;
    stopDirect = startDirect({
      self: [keyPair.publicKey, DHT.keyPair(callKeySeed(id.keyPem)).publicKey], friends: () => store.data.friends,
      found: () => made.networkChanged(), log: onLog,
      port: () => claimPort('direct'), listening: p => reportPort('direct', p)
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

  // Settings > Developer > Network Ports: the port the friend node really took, and whether it is reachable
  portReader('friends', () => {
    const d = dht as unknown as { localAddress?: () => { port: number } | null; firewalled?: boolean; bootstrapped?: boolean } | null;
    // The port the node's own UDP socket is bound to. (dht.port is the port the OTHER nodes see, which a router may have changed and which
    // is 0 until they have been asked: it made the Developer tab say "using a different port" when the right one was open.)
    let local = 0;
    try { local = d?.localAddress?.()?.port ?? 0; } catch { local = 0; }
    // Firewalled is what HyperDHT says until it has joined and tested itself: not an answer before that
    return d ? { bound: local, reachable: d.bootstrapped ? d.firewalled === false : undefined, starting: !d.bootstrapped } : { bound: 0 };
  });
  // Settings > Developer: is the DHT up, and can other computers reach this one directly (hole punching)
  ipcMain.handle('p2p:dhtInfo', () => {
    const d = dht as unknown as { bootstrapped?: boolean; host?: string | null; port?: number; firewalled?: boolean; randomized?: boolean } | null;
    if (!d) return { running: false, bootstrapped: false, host: '', port: 0, firewalled: true, randomized: false, online: 0, friends: 0 };
    const s = node?.snapshot();
    return { running: true, bootstrapped: !!d.bootstrapped, host: d.host ?? '', port: d.port ?? 0, firewalled: d.firewalled !== false, randomized: !!d.randomized,
      online: s?.friends.filter(f => f.online).length ?? 0, friends: s?.friends.length ?? 0 };
  });
  ipcMain.handle('p2p:linkStats', () => node?.groupLinkStats() ?? []);
  ipcMain.handle('p2p:state', async () => (node ? node.snapshot() : idle()));
  ipcMain.handle('p2p:start', async () => {
    try { const n = await ensure(); await n.start(); return n.snapshot(); }
    catch (e) { if ((e as Error).message === STOPPED) return idle(); throw e; }
  });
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
  // Just the description (used while a call is on, when pictures are held back)
  ipcMain.handle('p2p:setProfileText', (_e, text: unknown) => {
    ownProfile = { ...((ownProfile as object | null) ?? { slots: {} }), text: typeof text === 'string' ? text : '' };
    node?.setProfileText(text);
  });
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
  // Group calls (electron/group-core.ts): one relay, run by whoever started the call, for as long as no one else is elected
  ipcMain.handle('p2p:groupStart', (_e, friendKeys: unknown, name: unknown) => node?.startGroup(friendKeys, typeof name === 'string' ? name : '') ?? false);
  ipcMain.handle('p2p:groupInvite', (_e, friendKeys: unknown) => node?.inviteGroup(friendKeys) ?? 0);
  ipcMain.handle('p2p:groupAccept', () => node?.acceptGroup() ?? false);
  ipcMain.handle('p2p:groupDecline', () => { node?.declineGroup(); });
  ipcMain.handle('p2p:groupLeave', () => { node?.leaveGroup(); });
  ipcMain.handle('p2p:groupEnd', () => node?.endGroup() ?? false);
  // Saved groups (electron/group-hub.ts): a group is kept by everyone who was called into it, like a server
  ipcMain.handle('p2p:sgCreate', async (_e, name: unknown, friendKeys: unknown) => { const n = await ensure(); await n.start(); return n.createSavedGroup(name, friendKeys); });
  ipcMain.handle('p2p:sgForget', async (_e, id: unknown) => {
    if (node) return node.forgetSavedGroup(id);
    const i = await identities().get();
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return false;
    await (await groupsOf(i.id)).remove(id);
    broadcast('p2p:state', await idle());
    return true;
  });
  ipcMain.handle('p2p:sgHistory', (_e, keep: unknown, limit: unknown) => { setGroupHistory(keep, limit); });
  // Share history with others (Settings > Groups): whether, and which kinds; the ones linked are told what is held now
  ipcMain.handle('p2p:sgShare', (_e, on: unknown, messages: unknown, images: unknown) => { setGroupShare(on, messages, images); node?.savedGroupShareChanged(); });
  ipcMain.handle('p2p:sgPoll', (_e, id: unknown, question: unknown, opts: unknown, multi: unknown, hide: unknown, end: unknown) => node?.sendSavedGroupPoll(id, question, opts, multi, hide, end) ?? false);
  ipcMain.handle('p2p:sgVote', (_e, id: unknown, pollId: unknown, picks: unknown) => node?.voteSavedGroup(id, pollId, picks) ?? false);
  ipcMain.handle('p2p:sgSendImage', (_e, id: unknown, bytes: unknown, text: unknown, re: unknown) => node?.sendSavedGroupImage(id, bytes, text, re) ?? false);
  // Files of any kind in a group: the page hands a file over in pieces, asks for one, and saves it where the person picks (paths never come from the page)
  ipcMain.handle('p2p:sgFileBegin', (_e, id: unknown, name: unknown, size: unknown, mime: unknown) => node?.beginGroupFile(id, name, size, mime) ?? null);
  ipcMain.handle('p2p:sgFilePiece', (_e, up: unknown, offset: unknown, bytes: unknown) => node?.groupFilePiece(up, offset, bytes) ?? false);
  ipcMain.handle('p2p:sgFileLoad', (_e, up: unknown, file: unknown) => node?.loadGroupFile(up, file) ?? false);
  ipcMain.handle('p2p:sgFileProgress', (_e, up: unknown) => node?.groupFileProgress(up) ?? -1);
  ipcMain.handle('p2p:sgFileEnd', (_e, up: unknown, text: unknown, re: unknown) => node?.endGroupFile(up, text, re) ?? false);
  ipcMain.handle('p2p:sgFileAbort', (_e, up: unknown) => { node?.abortGroupFile(up); });
  ipcMain.handle('p2p:sgFileGet', (_e, id: unknown, h: unknown) => node?.getGroupFile(id, h) ?? false);
  ipcMain.handle('p2p:sgFileCancel', (_e, id: unknown, h: unknown) => node?.cancelGroupFile(id, h) ?? false);
  ipcMain.handle('p2p:sgFileRead', (_e, id: unknown, h: unknown, off: unknown, len: unknown) => node?.readGroupFile(id, h, off, len) ?? null);
  ipcMain.handle('p2p:sgFileSave', async (e, id: unknown, h: unknown) => {
    const info = node?.groupFileInfo(id, h);
    if (!info) return null;
    const name = info.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'file';
    const win = BrowserWindow.fromWebContents(e.sender);
    const opts = { defaultPath: path.join(app.getPath('downloads'), name) };
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    await fsp.copyFile(info.path, r.filePath);
    return r.filePath;
  });
  ipcMain.handle('p2p:sgFileReveal', (_e, id: unknown, h: unknown) => { const info = node?.groupFileInfo(id, h); if (info) shell.showItemInFolder(info.path); return !!info; });
  ipcMain.handle('p2p:sgImage', (_e, id: unknown, h: unknown) => node?.savedGroupImage(id, h) ?? null);
  ipcMain.handle('p2p:sgRename', (_e, id: unknown, name: unknown) => node?.renameSavedGroup(id, name) ?? false);
  ipcMain.handle('p2p:sgCall', (_e, id: unknown, ring: unknown) => node?.callSavedGroup(id, ring) ?? false);
  ipcMain.handle('p2p:sgJoin', (_e, id: unknown) => node?.joinSavedGroup(id) ?? false);
  ipcMain.handle('p2p:sgInvite', (_e, id: unknown, who: unknown) => node?.inviteSavedGroup(id, who) ?? 0);
  ipcMain.handle('p2p:sgChannel', (_e, id: unknown, kind: unknown, ch: unknown) => node?.useGroupChannel(id, kind, ch) ?? false);
  ipcMain.handle('p2p:sgRoles', (_e, id: unknown, act: unknown) => node?.groupRoles(id, act) ?? 'You are offline. Go online in Friends.');
  ipcMain.handle('p2p:sgMod', (_e, id: unknown, member: unknown, op: unknown) => node?.groupMod(id, member, op) ?? 'You are offline. Go online in Friends.');
  ipcMain.handle('p2p:sgFriendRequest', (_e, id: unknown, callKey: unknown) => node?.requestGroupFriend(id, callKey) ?? 'You are offline. Go online in Friends.');
  ipcMain.handle('p2p:sgSend', (_e, id: unknown, text: unknown, re: unknown) => node?.sendSavedGroup(id, text, re) ?? false);
  ipcMain.handle('p2p:sgEdit', (_e, id: unknown, msgId: unknown, text: unknown) => node?.editSavedGroupMessage(id, msgId, text) ?? false);
  ipcMain.handle('p2p:sgDelete', async (_e, id: unknown, msgId: unknown) => {
    if (node) return node.deleteSavedGroupMessage(id, msgId);
    // Offline: the messages are on disk and a deletion can be made there (an edit needs the network, it is signed and sent)
    if (typeof id !== 'string' || typeof msgId !== 'string') return false;
    const i = await identities().get();
    const DHT = await load();
    const key = Buffer.from(DHT.keyPair(callKeySeed(i.keyPem)).publicKey).toString('hex');
    return idleDelete(await groupsOf(i.id), id, msgId, key);
  });
  ipcMain.handle('p2p:sgClear', async (_e, id: unknown) => {
    if (node) return node.clearSavedGroupMessages(id);
    if (typeof id !== 'string') return false;
    const i = await identities().get();
    return idleClear(await groupsOf(i.id), id);
  });
  ipcMain.handle('p2p:sgMessages', async (_e, id: unknown) => {
    if (node) return node.savedGroupMessages(id);
    const i = await identities().get();
    const DHT = await load();
    const key = Buffer.from(DHT.keyPair(callKeySeed(i.keyPem)).publicKey).toString('hex');
    return typeof id === 'string' ? idleMessages(await groupsOf(i.id), id, key) : [];
  });
  ipcMain.handle('p2p:sgTyping', (_e, id: unknown, on: unknown) => node?.typingSavedGroup(id, on) ?? false);
  ipcMain.handle('p2p:sgRead', (_e, id: unknown) => { node?.readSavedGroup(id); });
  ipcMain.handle('p2p:groupKick', (_e, id: unknown) => node?.kickGroup(id) ?? false);
  ipcMain.handle('p2p:groupDevice', (_e, facts: unknown) => { node?.setGroupDevice(facts); });
  ipcMain.handle('p2p:groupLoad', () => node?.groupLoadKbps() ?? 0);
  // The bootstrap nodes of Settings, Advanced (a text; entries that are not host:port are left out). A node that is running keeps the
  // list it started with, so the answer says whether it has to be started again for this to count: true when the list changed.
  ipcMain.handle('p2p:setBootstrap', (_e, text: unknown) => {
    const next = parseBootstrap(typeof text === 'string' ? text : '').list;
    const changed = next.join(' ') !== bootstrap.join(' ');
    bootstrap = next;
    setNamedBootstrap(next);
    void setDirectWanted(next.some(e => e.startsWith('direct:'))).catch(() => {});   // linked devices and pairing start from the same nodes (src/core/dht-net.ts)
    return changed && !!dht;
  });
  // The network under the app changed (the page saw it go offline and online, or switch networks): the node announces itself again and
  // friends who are away are tried at once
  ipcMain.handle('p2p:networkChanged', () => { node?.networkChanged(); });
  ipcMain.on('p2p:mute', (_e, muted: unknown, deafened: unknown) => node?.setMute(!!muted, !!deafened));
  // Setup messages of what is shared in the call; a message that does not fit is dropped (the call has no queue for them)
  ipcMain.handle('p2p:signal', (_e, channel: unknown, packet: unknown) => node?.sendSignal(channel, packet) ?? false);
  // The same in a group call, to one member (by their number in the call's roster)
  ipcMain.handle('p2p:groupSignal', (_e, to: unknown, channel: unknown, packet: unknown) => node?.sendGroupSignal(to, channel, packet) ?? false);
  ipcMain.on('p2p:audio', (_e, frame: unknown, isLast: unknown, opus: unknown) => {
    if (!(opus instanceof Uint8Array) || opus.length > 4000 || typeof frame !== 'number') return;
    node?.sendAudio(frame, !!isLast, opus);
  });

  // My voice in a group call; level is my input level in dBFS
  ipcMain.on('p2p:groupAudio', (_e, frame: unknown, isLast: unknown, level: unknown, opus: unknown) => {
    if (!(opus instanceof Uint8Array) || opus.length > 4000 || typeof frame !== 'number') return;
    node?.sendGroupAudio(frame, !!isLast, level, opus);
  });

  // My music in a group call, and the name of the song
  ipcMain.on('p2p:groupMusic', (_e, frame: unknown, isLast: unknown, opus: unknown) => {
    if (!(opus instanceof Uint8Array) || opus.length > 4000 || typeof frame !== 'number') return;
    node?.sendGroupMusic(frame, !!isLast, opus);
  });
  // A sound effect I play in a group call (no name)
  ipcMain.on('p2p:groupFx', (_e, frame: unknown, isLast: unknown, opus: unknown) => {
    if (!(opus instanceof Uint8Array) || opus.length > 4000 || typeof frame !== 'number') return;
    node?.sendGroupFx(frame, !!isLast, opus);
  });
  ipcMain.on('p2p:groupMusicName', (_e, name: unknown) => node?.setGroupMusic(name));

  app.on('will-quit', () => { flushGroupStores(); void shutdown(); void pairing.close(); });
  process.on('exit', flushGroupStores);
  return { inCall: () => callOn };
}
