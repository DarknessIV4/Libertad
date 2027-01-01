import { drawRoom } from './draw-room.svelte.ts';
import { defaultRooms } from './default-room.svelte.ts';
import { createCodec } from '../core/proto.ts';
import { MumbleClient, describeDenial, type Channel, type User, type TextMessage } from '../core/client.ts';
import { native, openTransport } from './native.ts';
import { share, type ShareKind } from './share.svelte.ts';
import { thumbs } from './thumbs.svelte.ts';
import { watchTogether, type WatchMode } from './watch-together.svelte.ts';
import { textChannels } from './text-channels.ts';
import { MAX_HTML, TEXT, MSG_ID, newId, type TextMsg } from '../core/text-signal.ts';
import type { ServerCertInfo } from '../core/transport.ts';
import { store, type SavedServer } from './settings.svelte.ts';
import { renderIncoming, textToHtml, escapeHtml, formatBytes, type Embed } from './html.ts';
import { makeInlineImage, originalImage, videoPoster } from './images.ts';
import { OWN, cardSource, type CardFrom, type OwnBannerInput } from './banner.svelte.ts';
import { profileCache, type CachedSlot, type CachedProfile } from './profile-cache.ts';
import { parseBanner, withBanners, stripBanner, dataMime, bannerSignature, SLOTS, isVideoMime, type Banner, type BannerView, type Slot } from '../core/banner.ts';
import type { FileMeta } from '../core/file-transfer.ts';
import { files, fileKind } from './files.svelte.ts';
import { stills } from './still.svelte.ts';
import { ui } from './ui.svelte.ts';
import { announce, isPiece } from '../core/file-transfer.ts';
import { voice } from './audio/voice.svelte.ts';
import { sounds } from './audio/sounds.svelte.ts';
import { mentions } from './mentions.ts';
import { p2p } from './p2p.svelte.ts';
import { onNetworkChange } from './netwatch.ts';
import type { SessionKind } from '../core/seats.ts';
import { friendTag, parseFriendTag } from '../core/p2p-wire.ts';

const codec = createCodec();

// A chat view is a channel ("ch:<id>") or a direct conversation with a user ("dm:<session>").
export type ViewKey = `ch:${number}` | `dm:${number}`;

export interface ChatEntry {
  id: number;
  kind: 'text' | 'system';
  author: string;
  authorSession: number | null;
  self: boolean;
  html: string;
  embeds: Embed[];
  time: number;
  // Someone else's message that mentions us (@name or @all)
  mention?: boolean;
  // Text channel messages: which one, so it can be edited or removed
  msgId?: string;
  channel?: number;
  // The chat it is in
  key?: string;
  // The author's account name, and the message this one answers
  account?: string;
  re?: ReplyRef;
  // A poll (the message's words are then its question)
  poll?: ServerPoll;
}

// A file being read before it is announced
export interface FileJob {
  id: number;
  key: string;
  name: string;
  progress: number;
}

export interface CertPrompt {
  server: SavedServer;
  hostPort: string;
  fingerprint: string;
  previous: string;
}

// Right-hand panel: member list, a channel (description preview or its side chat), or a user profile
export type Panel =
  | { kind: 'members' }
  | { kind: 'channel'; id: number; tab: 'info' | 'chat' }
  | { kind: 'user'; session: number };

let nextId = 1;
// A chat keeps its newest messages. Without a limit the log, and the page that draws every entry of it, grow for as long as
// the app stays connected (it is made to sit in the tray for days).
const MAX_LOG = 1000;
// After a connection is lost: how long to wait before each new try (the last one repeats until it works or the person disconnects)
const RETRY_MS = [300, 1000, 2000, 4000, 8000, 15000];
// Mumble's reject types that go away by themselves: the name is still held by the dead connection (UsernameInUse) and the server is full
const RETRY_REJECTS = new Set([5, 6]);
import { serverBoard } from './server-board.svelte.ts';
import { splitReply, wrapReply, type ReplyRef } from '../core/reply.ts';
import { splitPoll, wrapPoll, cleanQuestion, mergeVote, MAX_VOTED_POLLS, type ServerPoll, type ServerVote } from '../core/server-poll.ts';
import { replies, snippetOf } from './server-reply.svelte.ts';
import { notifications } from './notifications.svelte.ts';

export class Session {
  status = $state<'idle' | 'connecting' | 'connected'>('idle');
  error = $state('');
  server = $state<SavedServer | null>(null);
  // Bumped on every client state change; views read it to re-derive from the client's maps
  tick = $state(0);
  view = $state<ViewKey>('ch:0');
  panel = $state<Panel>({ kind: 'members' });
  logs = $state<Record<string, ChatEntry[]>>({});
  unread = $state<Record<string, number>>({});
  // Votes held, by the message id of the poll
  votes = $state<Record<string, ServerVote[]>>({});
  preparing = $state<FileJob[]>([]);
  certPrompt = $state<CertPrompt | null>(null);
  rtt = $state(0);
  // Who in our channel is sharing their screen, by session (Libertad clients only)
  sharing = $state<Record<number, ShareKind>>({});
  // A small frame of what someone hosts (see thumbs.svelte.ts), as an object URL, by session
  frames = $state<Record<number, string>>({});
  // Who in our channel is hosting a watch together session, by session
  watchTogether = $state<Record<number, { mode: WatchMode; title: string }>>({});
  // Why the last connection ended, shown with a Reconnect button (null after a normal disconnect)
  disconnectInfo = $state<{ kind: 'kicked' | 'banned' | 'lost' | 'rejected'; by: string; reason: string } | null>(null);
  private removedBy: { kind: 'kicked' | 'banned'; by: string; reason: string } | null = null;
  // Last known channel per user, to tell joins from leaves of our channel for sounds
  private lastChannel = new Map<number, number>();
  // TLS details of the current server, for the certificate viewer and the trusted badge
  serverCert = $state<ServerCertInfo | null>(null);
  // Channel tree expansion the user chose; channels not in here follow the default
  expanded = $state<Record<number, boolean>>({});
  // Channel highlighted by a single click in the tree (a double click joins)
  selectedChannel = $state<number | null>(null);

  client: MumbleClient | null = null;
  // 'server' for a Mumble server; 'call' for the stand-in session of a friend call (call-media.svelte.ts). The sharing code reads
  // this instead of testing for the call's client class: a call has one other person, so no swarm, one seat.
  kind: SessionKind = 'server';
  // Incremented per connect so a slow, superseded attempt can tell it is stale
  private attempt = 0;
  // Blob hashes already requested, so a preview does not ask the server repeatedly
  private requested = new Set<string>();
  // Last file announcement with a preview picture, resent without it if the server refuses it
  private lastImageSend: { key: string; fallback: string; at: number } | null = null;
  // Channel we asked to move to; the chat view switches when the server confirms it
  private pendingJoin: number | null = null;
  // A channel to enter as soon as the login is done (connect on start); the name guards against ids that changed
  autoJoin: { id: number; name: string } | null = null;
  // The connection was lost and a new one is being made by itself (see scheduleRetry)
  reconnecting = $state(false);
  private retry: { n: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  private rejectType = 0;
  // Mute and deafen the app set by itself (your choice from before connecting, or restored when
  // voice comes back here); the server's confirmation of exactly that plays no sound
  private applied: { mute: boolean; deaf: boolean } | null = null;
  // Your mute and deafen as last seen, so sounds follow real changes: the server repeats fields that
  // did not change (unmuting also sends "not deafened")
  private own: { mute: boolean; deaf: boolean } | null = null;

  // ─── Derived helpers ────────────────────────────────────────────────────────
  // The client mutates its objects in place. These return shallow copies and read `tick`,
  // so every state change hands Svelte new objects and dependent views update.

  get self(): User | null {
    void this.tick;
    const u = this.client?.self;
    return u ? { ...u } : null;
  }

  channel(id: number): Channel | undefined {
    void this.tick;
    const c = this.client?.channels.get(id);
    return c && { ...c };
  }

  user(session: number): User | undefined {
    void this.tick;
    const u = this.client?.users.get(session);
    return u && { ...u };
  }

  childrenOf(parent: number | null): Channel[] {
    void this.tick;
    if (!this.client) return [];
    return [...this.client.channels.values()]
      .filter(c => (parent === null ? c.id === 0 : c.parent === parent && c.id !== 0))
      .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
      .map(c => ({ ...c }));
  }

  usersIn(channelId: number): User[] {
    void this.tick;
    if (!this.client) return [];
    return [...this.client.users.values()]
      .filter(u => u.channelId === channelId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(u => ({ ...u }));
  }

  allUsers(): User[] {
    void this.tick;
    return this.client ? [...this.client.users.values()].sort((a, b) => a.name.localeCompare(b.name)).map(u => ({ ...u })) : [];
  }

  // Users in a channel and all of its subchannels
  subtreeUserCount(id: number): number {
    void this.tick;
    const client = this.client;
    if (!client) return 0;
    const ids = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of client.channels.values()) {
        if (c.parent != null && ids.has(c.parent) && !ids.has(c.id)) { ids.add(c.id); grew = true; }
      }
    }
    let n = 0;
    for (const u of client.users.values()) if (ids.has(u.channelId)) n++;
    return n;
  }

  // Collapsed by default; channels with people in them open up, like the desktop client
  isExpanded(id: number): boolean {
    if (id === 0) return true;
    return this.expanded[id] ?? this.subtreeUserCount(id) > 0;
  }

  toggleExpanded(id: number): void {
    this.expanded[id] = !this.isExpanded(id);
  }

  // Collapsing goes back to the default: channels with people in them stay open
  setAllExpanded(open: boolean): void {
    const all: Record<number, boolean> = {};
    if (open) for (const id of this.client?.channels.keys() ?? []) all[id] = true;
    this.expanded = all;
  }

  // What the server told us about itself, for the server information dialog
  get serverInfo() {
    void this.tick;
    const c = this.client;
    if (!c) return null;
    return { version: c.serverVersion, maxBandwidth: c.maxBandwidth, config: { ...c.config }, users: c.users.size, channels: c.channels.size };
  }

  // How voice travels right now
  get voiceTransport(): { udp: boolean; rtt: number } {
    void this.tick;
    const c = this.client;
    // The setting (reactive) rather than the client's copy, so toggling it updates the view
    return { udp: !!c && c.udpOk && !voice.settings.forceTcp, rtt: c?.udpRtt ?? 0 };
  }

  // true / false when known, null when the server has not told us yet
  can(channelId: number, bit: number): boolean | null {
    void this.tick;
    return this.client?.can(channelId, bit) ?? null;
  }

  // Whether a channel lies somewhere below another (a channel cannot move into its own subtree)
  // A channel that is read and written without joining it (Libertad clients only)
  isText(channelId: number): boolean {
    void this.tick;
    return textChannels.isText(this, channelId);
  }

  isInside(channelId: number, ancestor: number): boolean {
    let c = this.client?.channels.get(channelId);
    while (c && c.parent != null) {
      if (c.parent === ancestor) return true;
      c = this.client?.channels.get(c.parent);
    }
    return false;
  }

  viewTitle(key: string = this.view): string {
    const [kind, id] = key.split(':');
    if (kind === 'ch') return this.channel(Number(id))?.name || 'Root';
    return this.user(Number(id))?.name ?? 'Offline user';
  }

  // Keys whose chat is on screen right now (main view and an open side chat)
  private visibleKeys(): string[] {
    const keys: string[] = [this.view];
    if (this.panel.kind === 'channel' && this.panel.tab === 'chat') keys.push(`ch:${this.panel.id}`);
    return keys;
  }

  // ─── Connection ─────────────────────────────────────────────────────────────

  // auto: made by the app after a lost connection, so what was open stays (chat, the share we make) and only the connection is new
  async connect(server: SavedServer, auto = false): Promise<void> {
    // The voice is for one thing at a time: entering a server ends the call with a friend
    if (p2p.call?.state === 'active') void p2p.hangUp();
    if (p2p.group && p2p.group.state !== 'ringing') void p2p.leaveGroup();
    if (auto) this.teardown(true); else this.disconnect();
    const attempt = ++this.attempt;
    this.server = server;
    this.error = '';
    this.rejectType = 0;
    if (!auto) { this.logs = {}; this.unread = {}; this.votes = {}; }
    this.expanded = {};
    this.selectedChannel = null;
    this.panel = { kind: 'members' };
    this.requested.clear();
    this.applied = null;
    this.own = null;
    this.serverCert = null;
    if (!auto) this.disconnectInfo = null;
    this.removedBy = null;
    this.status = 'connecting';

    if (!native) {
      this.fail('Connecting needs the desktop app.');
      return;
    }

    let transport;
    let info;
    try {
      transport = (await openTransport(server.host, server.port, server.identityId))!;
      // Superseded while the identity was being prepared
      if (attempt !== this.attempt) return transport.close();
      info = await transport.secure;
    } catch (e) {
      if (attempt === this.attempt) this.fail((e as Error).message);
      return;
    }
    if (attempt !== this.attempt) return transport.close();
    this.serverCert = info;

    // Trust on first use: pin the certificate, and stop before sending credentials if it changed
    const hostPort = `${server.host.toLowerCase()}:${server.port}`;
    const pinned = store.pins[hostPort];
    if (!pinned) {
      store.pin(hostPort, info.fingerprint);
    } else if (pinned !== info.fingerprint && !info.authorized) {
      transport.close();
      this.certPrompt = { server, hostPort, fingerprint: info.fingerprint, previous: pinned };
      this.fail('The server certificate changed.');
      return;
    }

    const client = new MumbleClient(codec);
    client.forceTcp = voice.settings.forceTcp;
    this.client = client;
    this.wire(client);
    // TLS is up but the server may still never finish the login
    setTimeout(() => { if (this.client === client && !client.synced) client.disconnect('Login timed out'); }, 20000);
    const platform = await native.platformInfo();
    if (attempt !== this.attempt) return transport.close();
    client.connect(transport, {
      username: server.username,
      password: server.password,
      os: platform.os,
      osVersion: platform.osVersion
    });
  }

  reconnect(): void {
    if (this.server) this.connect($state.snapshot(this.server) as SavedServer);
  }

  acceptCertificate(): void {
    const p = this.certPrompt;
    if (!p) return;
    store.pin(p.hostPort, p.fingerprint);
    this.certPrompt = null;
    this.connect(p.server);
  }

  disconnect(): void {
    this.cancelRetry();
    this.autoJoin = null;
    this.teardown(false);
  }

  // keepShare: a lost connection that is being made again: the screen we share goes on (it is announced again once we are back)
  private teardown(keepShare: boolean): void {
    this.attempt++;
    const client = this.client;
    this.client = null;
    client?.disconnect();
    if (!keepShare) share.closed(this);
    thumbs.closed(this);
    textChannels.closed(this);
    files.closed(this);
    watchTogether.closed(this);
    drawRoom.closed(this);
    this.dropFrames();
    this.sharing = {};
    this.ownManifest = null;
    this.bannerFiles = {};
    this.dropProfiles();
    sessions.onClosed(this);
    this.status = 'idle';
    this.tick++;
  }

  private fail(msg: string): void {
    this.status = 'idle';
    this.error = msg;
    // A try that could not even connect (still no network, a VPN that is not up yet): the next one comes by itself
    if (this.retry && !this.certPrompt) this.scheduleRetry();
  }

  // ─── A lost connection is made again by itself ───
  // Quickly at first, then every 15 s, for as long as it takes; a network change tries at once (networkChanged). Only for a connection
  // that was up (or is already being retried): a wrong address or password on a first try is shown, not repeated.
  private scheduleRetry(): void {
    const r = this.retry ?? (this.retry = { n: 0, timer: null });
    this.reconnecting = true;
    if (r.timer) clearTimeout(r.timer);
    const wait = RETRY_MS[Math.min(r.n, RETRY_MS.length - 1)]!;
    r.n++;
    r.timer = setTimeout(() => { r.timer = null; this.tryAgain(); }, wait);
  }
  private tryAgain(): void {
    if (!this.retry || !this.server) return;
    if (this.retry.timer) { clearTimeout(this.retry.timer); this.retry.timer = null; }
    void this.connect($state.snapshot(this.server) as SavedServer, true);
  }
  private cancelRetry(): void {
    if (this.retry?.timer) clearTimeout(this.retry.timer);
    this.retry = null;
    this.reconnecting = false;
  }

  // The network under the app changed (src/lib/netwatch.ts)
  networkChanged(): void {
    if (this.retry) { this.tryAgain(); return; }   // being retried: no waiting for the next turn, and a try that hangs on the old network is replaced
    if (this.status === 'connected') this.client?.checkAlive();
    share.networkChanged(this);
  }

  private wire(client: MumbleClient): void {
    const live = () => this.client === client;
    const bump = () => { if (live()) this.tick++; };

    client.on('synced', () => {
      if (!live()) return;
      const restored = this.reconnecting;
      this.cancelRetry();
      this.disconnectInfo = null;
      this.status = 'connected';
      this.view = `ch:${client.self?.channelId ?? 0}`;
      sessions.onSynced(this);
      sounds.play('connected');
      for (const u of client.users.values()) this.lastChannel.set(u.session, u.channelId);
      // What we may do per channel, for menus (not rate limited by the server)
      for (const id of client.channels.keys()) client.requestPermissions(id);
      // Connect on start: go back to the channel you were last in, if it is still there
      if (!this.autoJoin && this.server && client.self) store.rememberChannel(this.server.id, client.self.channelId, client.channels.get(client.self.channelId)?.name ?? '');
      const back = this.autoJoin;
      this.autoJoin = null;
      // The server's default room, or the question which room to go to (default-room.svelte.ts)
      const placed = defaultRooms.connected(this, !!back);
      if (back && !placed) {
        const ch = client.channels.get(back.id);
        if (ch && (ch.name || 'Root') === (back.name || 'Root') && client.self?.channelId !== back.id) this.joinChannel(back.id);
      }
      if (restored) this.system(this.view, 'Connection restored');
      if (client.welcomeText) this.system(this.view, client.welcomeText, true);
      // Your picture, kept on this device (servers drop it when you leave unless you are registered)
      // Your banner, cards and avatar are announced in your description, and fetched from this computer
      Promise.all(SLOTS.map(s => OWN[s].loaded)).then(() => { if (live()) this.syncBanner(); });
      // The description is kept on this device. One that was only ever on a server is taken over once (before friends could
      // see it); after that this device's description is what the server gets when you join, whatever it had before.
      p2p.adoptDescription(stripBanner(client.self?.comment ?? ''));
      this.pushDescription();
      share.entered(this);
      thumbs.entered(this);
      textChannels.entered(this);
      watchTogether.entered(this);
      bump();
    });
    client.on('pluginData', (sender, dataId, data) => {
      if (!live()) return;
      share.receive(this, sender, dataId, data);
      serverBoard.receive(this, sender, dataId, data);
      thumbs.receive(this, sender, dataId, data);
      textChannels.receive(this, sender, dataId, data);
      files.receive(this, sender, dataId, data);
      watchTogether.receive(this, sender, dataId, data);
      drawRoom.receive(this, sender, dataId, data);
    });
    client.on('channel', ch => {
      if (live() && client.synced && !client.permissions.has(ch.id)) client.requestPermissions(ch.id);
      if (live() && client.synced) textChannels.channelChanged(this, ch.id);
      bump();
    });
    client.on('permissions', () => {
      if (!live()) return;
      // A flush means permissions changed somewhere (e.g. an ACL edit); ask again
      if (!client.permissions.size) for (const id of client.channels.keys()) client.requestPermissions(id);
      bump();
    });
    client.on('channelRemove', id => {
      if (!live()) return;
      if (this.panel.kind === 'channel' && this.panel.id === id) this.panel = { kind: 'members' };
      textChannels.channelRemoved(this, id);
      // The chat on screen is gone: back to the channel we are in
      if (this.view === `ch:${id}`) this.view = `ch:${client.self?.channelId ?? 0}`;
      delete this.logs[`ch:${id}`];
      delete this.unread[`ch:${id}`];
      bump();
    });
    client.on('ping', rtt => { if (live()) this.rtt = rtt; });
    client.on('udp', bump);
    client.on('version', bump);

    client.on('user', (user, changed, actor, isNew) => {
      if (!live()) return;
      const self = client.self;
      const before = this.lastChannel.get(user.session);
      this.lastChannel.set(user.session, user.channelId);
      if (client.synced && self && (isNew || changed.includes('channelId'))) {
        if (user.session === self.session) {
          share.moved(this); watchTogether.selfMoved(this); watchTogether.entered(this, true);
          // Not while a channel is still being entered on start: that would overwrite where we are going
          if (this.server && !this.autoJoin) store.rememberChannel(this.server.id, user.channelId, client.channels.get(user.channelId)?.name ?? '');
        }
        else { share.userMoved(this, user); thumbs.userMoved(this, user); watchTogether.userMoved(this, user); }
      }
      let flips = { mute: false, deaf: false };
      if (self && user.session === self.session) {
        const was = this.own;
        this.own = { mute: user.selfMute, deaf: user.selfDeaf };
        if (was) flips = { mute: was.mute !== user.selfMute, deaf: was.deaf !== user.selfDeaf };
        if (this.applied && (changed.includes('selfMute') || changed.includes('selfDeaf'))) {
          if (user.selfMute === this.applied.mute && user.selfDeaf === this.applied.deaf) flips = { mute: false, deaf: false };
          this.applied = null;
        }
      }
      if (client.synced && self && this.isVoice()) this.userSound(user.session === self.session, user, changed, actor, isNew, before, self.channelId, flips);
      if (client.synced && self) {
        if (isNew) {
          if (user.channelId === self.channelId) this.system(`ch:${self.channelId}`, `${escapeHtml(user.name)} connected`);
        } else if (changed.includes('userId') && user.userId != null) {
          const who = user.session === self.session ? 'You are' : `${escapeHtml(user.name)} is`;
          this.system(this.view, `${who} now registered on this server`);
        } else if (changed.includes('channelId')) {
          if (user.session === self.session) {
            // Follow our own channel moves in the chat view (also from a DM when we asked to join)
            if (this.view.startsWith('ch:') || this.pendingJoin === user.channelId) this.selectView(`ch:${user.channelId}`);
            this.pendingJoin = null;
            this.system(`ch:${user.channelId}`, `You joined ${escapeHtml(this.channel(user.channelId)?.name || 'Root')}`);
          } else if (user.channelId === self.channelId) {
            this.system(`ch:${self.channelId}`, `${escapeHtml(user.name)} joined the channel`);
          }
        }
      }
      // Profiles are asked for when a tile or card is drawn; a hidden window draws none. So keep the direct channels
      // to the people in our channel open meanwhile, which is how their new avatar, banner or card reaches us.
      if (ui.hidden && client.synced && (isNew || changed.includes('channelId'))) this.warmProfiles();
      bump();
    });

    client.on('userRemove', (user, actor, reason, ban) => {
      if (!live()) return;
      // We were kicked or banned; the server closes the connection right after
      if (user.session === client.session) {
        const by = actor != null ? client.users.get(actor)?.name ?? '' : '';
        this.removedBy = { kind: ban ? 'banned' : 'kicked', by, reason };
      }
      const self = client.self;
      share.userMoved(this, user, true);
      textChannels.userLeft(this, user.session);
      files.userLeft(this, user.session);
      watchTogether.userMoved(this, user, true);
      if (self && user.session !== self.session && this.isVoice() && user.channelId === self.channelId) {
        const byOther = actor != null && actor !== user.session;
        sounds.play(ban ? 'userBanned' : byOther ? 'userKicked' : 'userDisconnected');
      }
      this.lastChannel.delete(user.session);
      if (self && user.channelId === self.channelId) {
        const by = actor != null && actor !== user.session ? client.users.get(actor)?.name : null;
        const what = by ? `${ban ? 'was banned' : 'was kicked'} by ${escapeHtml(by)}` : 'disconnected';
        this.system(`ch:${self.channelId}`, `${escapeHtml(user.name)} ${what}${reason ? `: ${escapeHtml(reason)}` : ''}`);
      }
      if (this.panel.kind === 'user' && this.panel.session === user.session) this.panel = { kind: 'members' };
      this.manifests.delete(user.session);
      this.dropFrame(user.session);
      this.dropProfile(user.session);
      bump();
    });

    client.on('text', msg => {
      if (!live()) return;
      // Pieces of a file we asked for: never shown
      if (isPiece(msg.html)) {
        if (msg.actor != null) files.piece(this, msg.actor, msg.html);
        return;
      }
      this.receive(client, msg);
      if (msg.actor != null && msg.actor !== client.session) {
        sounds.play(this.callsMe(msg.html) ? 'mention' : msg.channels.length || msg.trees.length ? 'message' : 'privateMessage');
      }
    });

    client.on('permissionDenied', d => {
      if (!live()) return;
      // A preview picture can exceed what the server accepts; the file alone still gets through
      const img = this.lastImageSend;
      if (d.type === 4 && img && Date.now() - img.at < 5000) {
        this.lastImageSend = null;
        this.system(img.key, 'The server refused the preview picture, sent the file without it');
        client.sendText(this.target(img.key), img.fallback);
        return;
      }
      if (d.channelId != null && d.channelId === this.pendingJoin) this.pendingJoin = null;
      sounds.play('denied');
      const ch = d.channelId != null ? client.channels.get(d.channelId)?.name : undefined;
      this.system(this.view, escapeHtml(describeDenial(d, ch)));
    });

    client.on('reject', (type, reason) => {
      if (!live()) return;
      this.rejectType = type;
      this.removedBy = null;
      this.disconnectInfo = { kind: 'rejected', by: '', reason };
    });

    client.on('close', reason => {
      if (this.client !== client) return;
      const wasSynced = client.synced;
      const where = client.self ? { id: client.self.channelId, name: client.channels.get(client.self.channelId)?.name ?? '' } : null;
      // Streams we watched end (the sharers' sessions are over), and are watched again when they are back; our own share goes on
      share.lost(this);
      if (this.removedBy) this.disconnectInfo = this.removedBy;
      else if (!this.disconnectInfo && reason !== 'Disconnected') this.disconnectInfo = { kind: 'lost', by: '', reason };
      const kind = this.disconnectInfo?.kind;
      sounds.play(kind === 'kicked' ? 'kicked' : kind === 'banned' ? 'banned' : kind === 'lost' ? 'connectionLost' : kind === 'rejected' ? 'error' : 'disconnected');
      this.client = null;
      textChannels.closed(this);
      files.closed(this);
      watchTogether.closed(this);
    drawRoom.closed(this);
      sessions.onClosed(this);
      this.status = 'idle';
      this.error = reason === 'Disconnected' ? '' : reason;
      this.tick++;
      // Lost (not kicked, banned or refused, and not ended by the person): a new connection is made by itself, into the same room
      const info = this.disconnectInfo?.kind;
      if ((info === 'lost' && (wasSynced || this.retry)) || (this.retry && info === 'rejected' && RETRY_REJECTS.has(this.rejectType))) {
        if (where && wasSynced) this.autoJoin = where;
        this.scheduleRetry();
      } else this.cancelRetry();
    });
  }

  // Presence sounds only come from the server where voice runs; others would be noise
  private isVoice(): boolean {
    return sessions.voiceId === this.server?.id;
  }

  // flips: which of your own mute and deafen really changed (and not by the app itself)
  private userSound(isSelf: boolean, user: User, changed: string[], actor: number | null, isNew: boolean, before: number | undefined, mine: number, flips: { mute: boolean; deaf: boolean }): void {
    if (isSelf) {
      const byOther = actor != null && actor !== user.session;
      if (changed.includes('channelId')) sounds.play(byOther ? 'moved' : 'switchedChannel');
      if (!byOther && flips.deaf) sounds.play(user.selfDeaf ? 'deafen' : 'undeafen');
      else if (!byOther && flips.mute) sounds.play(user.selfMute ? 'mute' : 'unmute');
      return;
    }
    const self = actor == null || actor === user.session;
    if (isNew) {
      if (user.channelId === mine) sounds.play('userConnected');
    } else if (changed.includes('channelId')) {
      if (user.channelId === mine) sounds.play(self ? 'userJoined' : 'userMovedIn');
      else if (before === mine) sounds.play(self ? 'userLeft' : 'userMovedOut');
    }
  }

  // ─── Panels, descriptions, comments ─────────────────────────────────────────

  showChannel(id: number, tab: 'info' | 'chat' = 'info'): void {
    this.panel = { kind: 'channel', id, tab };
    if (tab === 'chat') delete this.unread[`ch:${id}`];
    this.loadDescription(id);
  }

  showUser(session: number): void {
    this.panel = { kind: 'user', session };
    this.loadComment(session);
  }

  closePanel(): void {
    this.panel = { kind: 'members' };
  }

  // Long descriptions and comments are only announced by hash; fetch the text on demand
  loadDescription(id: number): void {
    const c = this.client?.channels.get(id);
    if (!c?.descriptionHash || c.description) return;
    const tag = `d:${id}:${[...c.descriptionHash].join(',')}`;
    if (this.requested.has(tag)) return;
    this.requested.add(tag);
    this.client!.requestBlob({ descriptions: [id] });
  }

  loadComment(session: number): void {
    const u = this.client?.users.get(session);
    if (!u?.commentHash || u.comment) return;
    const tag = `c:${session}:${[...u.commentHash].join(',')}`;
    if (this.requested.has(tag)) return;
    this.requested.add(tag);
    this.client!.requestBlob({ comments: [session] });
  }

  // Object URL of someone's avatar (a picture, GIF or video), or null for the letter instead. It comes from
  // their computer over WebRTC, like their banner and cards (see ensureProfile).
  avatar(session: number | null | undefined): string | null {
    void this.tick;
    const client = this.client;
    if (!client || session == null) return null;
    // A video avatar carries #video so the picture can tell it from an image
    const media = (v: BannerView | null) => (v?.kind === 'image' ? v.src + (isVideoMime(v.mime) ? '#video' : '') : null);
    if (session === client.session) return media(OWN.avatar.view());
    const u = client.users.get(session);
    if (!u) return null;
    // Until their profile has arrived, it is asked for (once the render is done)
    if (!this.manifests.has(session)) queueMicrotask(() => this.ensureProfile(u));
    return media(this.profiles[session]?.avatar ?? null);
  }

  // Opens the profile channel to everybody in our channel (what drawing their tiles would do), for the hidden window
  private warmProfiles(): void {
    const client = this.client, self = client?.self;
    if (!client || !self) return;
    for (const u of client.users.values()) if (u.session !== self.session && u.channelId === self.channelId) this.ensureProfile(u);
  }

  // The frame of what someone hosts, for their tile
  frame(session: number): string | null {
    return this.frames[session] ?? null;
  }
  setFrame(session: number, bytes: Uint8Array): void {
    const old = this.frames[session];
    this.frames[session] = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
    if (old) URL.revokeObjectURL(old);
  }
  dropFrame(session: number): void {
    const old = this.frames[session];
    if (!old) return;
    URL.revokeObjectURL(old);
    delete this.frames[session];
  }
  private dropFrames(): void {
    for (const url of Object.values(this.frames)) URL.revokeObjectURL(url);
    this.frames = {};
  }

  register(session: number): void {
    this.client?.register(session);
  }

  // Mumble has no rename while connected: reconnect under the new name (saved for this server)
  changeName(name: string): void {
    const server = this.server;
    if (!server || !name.trim()) return;
    const updated = { ...$state.snapshot(server), username: name.trim() };
    store.upsertServer(updated);
    this.connect(updated);
  }

  // html comes from the rich editor, already sanitized XHTML. Only the text goes to a server: pictures never do.
  // It is saved on this device first and then goes to every server you are on, friends, calls and groups (see Sessions.setDescription).
  setComment(html: string): void {
    sessions.setDescription(html);
  }

  // Gives this server the description kept on this device, unless it already has exactly that
  pushDescription(): void {
    const client = this.client;
    if (!client || this.status !== 'connected' || !client.self || !p2p.descriptionSet) return;
    let want = p2p.description;
    // The description kept here may be longer than this server takes (pictures count against its image limit): the server then
    // gets it without the pictures, and with none at all when even the text is too long. Friends and groups always get all of it.
    const { messageLength, imageMessageLength } = client.config;
    const fits = (h: string) => { const max = /<img\b/i.test(h) ? imageMessageLength : messageLength; return !max || h.length <= max; };
    if (!fits(want)) {
      want = want.replace(/<img\b[^>]*>/gi, '');
      if (!fits(want)) return;
    }
    // A long description is only announced by its hash: it cannot be compared, so it is sent again
    if (!client.self.commentHash && stripBanner(client.self.comment ?? '') === want) return;
    client.setComment(want);
  }

  // ─── Other people's banners and card backgrounds ────────────────────────────

  // What each person in view has, as it can be drawn (see ensureProfile)
  profiles = $state<Record<number, Record<Slot, BannerView | null>>>({});
  private profileKey = new Map<number, string>();
  private profileUrls = new Map<number, string[]>();
  // The files (see files.svelte.ts) whose bytes a person's profile shows, held while it does
  private profileFileIds = new Map<number, string[]>();

  // Someone's banner (or card background) as the card draws it; null: none, not here yet, or too large to fetch
  banner(session: number | null | undefined, slot: Slot = 'banner'): BannerView | null {
    void this.tick;
    const client = this.client;
    if (!client || session == null) return null;
    if (session === client.session) return OWN[slot].view() ?? (slot === 'card' ? cardSource.view() : null);
    return this.profiles[session]?.[slot] ?? null;
  }

  // What a tile shows behind someone: their card background, else their banner
  cardBackground(session: number | null | undefined): BannerView | null {
    return this.banner(session, 'card') ?? this.banner(session, 'banner');
  }

  // What each person has sent us of their profile: the text that says which picture, GIF or video is their avatar,
  // banner and cards (see core/banner.ts). It comes over the direct WebRTC channel to them, never through the server.
  private manifests = new Map<number, string>();
  onManifest(from: number, text: string): void {
    const user = this.client?.users.get(from);
    if (!user) return;
    this.manifests.set(from, text);
    this.ensureProfile(user);
  }
  // A direct channel to someone opened: they get our profile at once
  onLinkOpen(peer: number): void {
    if (this.ownManifest !== null) files.sendProfile(this, peer, this.ownManifest);
  }

  // Gets someone's profile ready: opens the direct channel to them when there is none, shows what this computer
  // kept of them while they have not sent it, and when they have: the same text as last time is the same profile
  // (the copy kept here is used), else each picture is fetched from them over WebRTC, within the limit in Settings,
  // unless the copy kept here has the same hash.
  ensureProfile(user: { session: number; name: string }): void {
    const client = this.client;
    if (!client || user.session === client.session) return;
    files.profileLink(this, user.session);
    const text = this.manifests.get(user.session);
    const key = `${user.name}:${text === undefined ? 'none' : bannerSignature(text)}`;
    if (this.profileKey.get(user.session) === key) return;
    this.profileKey.set(user.session, key);
    void this.buildProfile(user.session, user.name, text, key).catch(() => {});
  }

  private setProfile(session: number, key: string, slot: Slot, view: BannerView | null): void {
    if (this.profileKey.get(session) !== key) return;
    this.profiles = { ...this.profiles, [session]: { ...(this.profiles[session] ?? { banner: null, card: null, profile: null, avatar: null }), [slot]: view } };
  }

  private async buildProfile(session: number, name: string, text: string | undefined, key: string): Promise<void> {
    const stale = () => this.profileKey.get(session) !== key || !this.client;
    const cached = await profileCache.read(name);
    if (stale()) return;
    const sig = text === undefined ? '' : bannerSignature(text);
    const urls: string[] = [];
    const ids: string[] = [];
    if (text === undefined || (cached && cached.commentHash === sig)) {
      if (!cached) return;
      for (const slot of SLOTS) {
        const c = cached[slot];
        const view = c ? await this.cachedView(name, slot, c, urls) : null;
        if (stale()) return this.discard(urls, ids);
        this.setProfile(session, key, slot, view);
      }
      this.keepUrls(session, urls, ids);
      return;
    }
    let results: Awaited<ReturnType<Session['resolveSlot']>>[];
    try {
      results = await Promise.all(SLOTS.map(async slot => {
        const r = await this.resolveSlot(session, name, slot, parseBanner(text, slot), cached, urls, ids);
        this.setProfile(session, key, slot, r.view);
        return r;
      }));
    } catch (e) {
      this.discard(urls, ids);
      throw e;
    }
    if (stale()) return this.discard(urls, ids);
    this.keepUrls(session, urls, ids);
    const meta: CachedProfile = { v: 1, commentHash: sig, banner: results[0].saved, card: results[1].saved, profile: results[2].saved, avatar: results[3].saved };
    await profileCache.write(name, meta, { banner: results[0].blob, card: results[1].blob, profile: results[2].blob, avatar: results[3].blob });
  }

  // A profile that was built but is no longer wanted lets go of what it made
  private discard(urls: string[], ids: string[]): void {
    for (const u of urls) { URL.revokeObjectURL(u); stills.forget(u); }
    for (const id of ids) files.release(id);
  }

  // The profile of this person is now `urls` and `ids`; what the one before it held is let go of (after the new one took its
  // hold, so a picture that is in both is never dropped in between)
  private keepUrls(session: number, urls: string[], ids: string[] = []): void {
    for (const u of this.profileUrls.get(session) ?? []) { URL.revokeObjectURL(u); stills.forget(u); }
    if (urls.length) this.profileUrls.set(session, urls); else this.profileUrls.delete(session);
    for (const id of this.profileFileIds.get(session) ?? []) files.release(id);
    if (ids.length) this.profileFileIds.set(session, ids); else this.profileFileIds.delete(session);
  }

  private async cachedView(name: string, slot: Slot, c: CachedSlot, urls: string[]): Promise<BannerView | null> {
    if (c.kind === 'color' && c.color) return { kind: 'color', color: c.color, ...(c.scope && { scope: c.scope }) };
    if (!c.mime) return null;
    const blob = await profileCache.readBlob(name, slot, c.mime);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    urls.push(url);
    return { kind: 'image', src: url, mime: c.mime, ...(c.scope && { scope: c.scope }) };
  }

  private async resolveSlot(session: number, name: string, slot: Slot, wire: Banner | null, cached: CachedProfile | null,
    urls: string[], ids: string[]): Promise<{ view: BannerView | null; saved: CachedSlot | null; blob: Blob | null }> {
    const none = { view: null, saved: null, blob: null };
    if (!wire) return none;
    if (wire.kind === 'color') return { view: wire, saved: { kind: 'color', color: wire.color, ...(wire.scope && { scope: wire.scope }) }, blob: null };
    if (wire.kind === 'image') {
      const mime = dataMime(wire.src);
      const bytes = Uint8Array.from(atob(wire.src.slice(wire.src.indexOf(',') + 1)), c => c.charCodeAt(0));
      return { view: { kind: 'image', src: wire.src, mime, ...(wire.scope && { scope: wire.scope }) }, saved: { kind: 'image', mime, ...(wire.scope && { scope: wire.scope }) }, blob: new Blob([bytes], { type: mime }) };
    }
    const meta = wire.meta;
    // The copy kept here, when it is the same picture
    const c = cached?.[slot];
    if (c?.kind === 'file' && c.hash === meta.h && c.mime) {
      const view = await this.cachedView(name, slot, c, urls);
      // The same picture, perhaps with another scope now
      if (view?.kind === 'image') return { view: { ...view, scope: wire.scope }, saved: { ...c, scope: wire.scope }, blob: await profileCache.readBlob(name, slot, c.mime) };
    }
    // Fetched from them, if the limit in Settings allows it
    const limit = store.settings.bannerMaxMbit * 1_000_000 / 8;
    if (!(limit > 0) || meta.s > limit || !files.supported(this)) return none;
    await files.check(meta);
    const t = files.transfers[meta.i];
    files.p2pOnly.add(meta.i);
    // Held from here on: when this profile goes (the person left, or changed it) the bytes go with it
    files.hold(meta.i);
    ids.push(meta.i);
    if (!t || t.state === 'idle' || t.state === 'failed') files.download(this, meta, session);
    const url = await this.waitReady(meta.i);
    const blob = url ? await files.blobOf(meta.i) : null;
    if (!url || !blob) return none;
    return { view: { kind: 'image', src: url, mime: meta.m, ...(wire.scope && { scope: wire.scope }) }, saved: { kind: 'file', hash: meta.h, mime: meta.m, ...(wire.scope && { scope: wire.scope }) }, blob };
  }

  // The address of a file once it has arrived; null when the transfer fails or takes too long
  private waitReady(id: string): Promise<string | null> {
    return new Promise(resolve => {
      let stop: (() => void) | undefined;
      let done = false;
      const finish = (v: string | null) => { if (done) return; done = true; clearTimeout(timer); queueMicrotask(() => stop?.()); resolve(v); };
      const timer = setTimeout(() => finish(null), 120000);
      stop = $effect.root(() => {
        $effect(() => {
          const t = files.transfers[id];
          if (t?.state === 'ready' && t.url) finish(t.url);
          else if (t?.state === 'failed') finish(null);
        });
      });
    });
  }

  private dropProfile(session: number): void {
    this.profileKey.delete(session);
    this.keepUrls(session, []);
    if (this.profiles[session]) {
      const { [session]: _, ...rest } = this.profiles;
      this.profiles = rest;
    }
  }
  private dropProfiles(): void {
    for (const urls of this.profileUrls.values()) for (const u of urls) { URL.revokeObjectURL(u); stills.forget(u); }
    this.profileUrls.clear();
    for (const ids of this.profileFileIds.values()) for (const id of ids) files.release(id);
    this.profileFileIds.clear();
    this.profileKey.clear();
    this.manifests.clear();
    this.profiles = {};
  }

  // ─── Our own banner and card background ─────────────────────────────────────

  // As other people read them on this server. A file one is shared first, under an id from its
  // content, so it stays the same from connect to connect.
  private bannerFiles: Partial<Record<Slot, { blob: Blob; meta: FileMeta }>> = {};
  private async wireBanner(slot: Slot): Promise<Banner | null> {
    const own = OWN[slot].value ?? (slot === 'card' ? cardSource.value() : null);
    if (!own) return null;
    if (own.kind !== 'file') return own;
    const have = this.bannerFiles[slot];
    if (have?.blob === own.blob) return { kind: 'file', meta: have.meta, ...(own.scope && { scope: own.scope }) };
    if (!files.supported(this)) return null;
    const meta = await files.share(this, new File([own.blob], slot, { type: own.mime }), () => {}, true);
    if (typeof meta === 'string') return null;
    this.bannerFiles[slot] = { blob: own.blob, meta };
    return { kind: 'file', meta, ...(own.scope && { scope: own.scope }) };
  }
  // Our own profile as others read it: which file is each of our avatar, banner and cards. Every file is shared
  // first (under an id from its content), and the text is sent to whoever has a direct channel to us, now and
  // whenever one opens. Nothing of it goes into our Mumble description.
  private ownManifest: string | null = null;
  syncBanner(): void {
    void this.runBannerSync();
  }
  // Each change starts a run; a run that is no longer the latest drops its result, so a slow earlier one
  // (a file still being read) can never send an old profile after a newer one (a background removed)
  private bannerRun = 0;
  private async runBannerSync(): Promise<void> {
    const client = this.client;
    if (!client || this.status !== 'connected') return;
    const run = ++this.bannerRun;
    const made = await Promise.all(SLOTS.map(x => this.wireBanner(x).catch(() => null)));
    if (this.client !== client || this.status !== 'connected' || run !== this.bannerRun) return;
    this.ownManifest = withBanners('', Object.fromEntries(SLOTS.map((x, i) => [x, made[i]])) as Record<Slot, Banner | null>);
    const open = new Set(files.openPeers(this));
    for (const peer of open) files.sendProfile(this, peer, this.ownManifest);
    // Everybody else on the server: open the direct channel again, which sends them the profile as it opens
    // (a removed background must reach people whose channel to us had dropped, not only the ones open now)
    for (const u of client.users.values()) if (u.session !== client.session && !open.has(u.session)) files.profileLink(this, u.session);
  }

  // Largest description or image message the server accepts (0: no limit)
  get htmlLimit(): number {
    void this.tick;
    return this.client?.config.imageMessageLength ?? 131072;
  }

  // ─── Chat ───────────────────────────────────────────────────────────────────

  // time: for messages from earlier, which go where they belong in the log. quiet: not counted as unread.
  private push(key: string, entry: Omit<ChatEntry, 'id' | 'time'>, opts: { time?: number; quiet?: boolean } = {}): void {
    // Assign first, then push through the stored proxy; pushing onto the raw array would not be reactive
    if (!this.logs[key]) this.logs[key] = [];
    const log = this.logs[key];
    const time = opts.time ?? Date.now();
    let at = log.length;
    while (at > 0 && log[at - 1].time > time) at--;
    log.splice(at, 0, { ...entry, id: nextId++, time, key });
    if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
    if (!opts.quiet && (sessions.active !== this || !this.visibleKeys().includes(key))) this.unread[key] = (this.unread[key] ?? 0) + 1;
    // Files announced just now; ones from earlier wait for a click
    if (!opts.quiet && !entry.self) for (const e of entry.embeds) if (e.file) files.offered(this, e.file, entry.authorSession);
  }

  // Empties the chat on screen, for this person only: nothing is sent to anybody
  clearChat(): void {
    for (const k of this.visibleKeys()) { this.logs[k] = []; delete this.unread[k]; }
  }

  // Does this message name us (@name) or everybody (@all)?
  mentionsMe(html: string): boolean {
    const me = this.client?.self;
    return !!me && mentions(html, [me.name]);
  }

  // Named in it, or it answers me
  callsMe(html: string): boolean {
    const { re, rest } = splitReply(html);
    return this.mentionsMe(rest) || (!!re && re.n === this.client?.self?.name);
  }

  // A reply to me goes into the bell. from: who wrote it
  noteReply(key: string, html: string, from: string, msgId?: string): void {
    const { re, rest } = splitReply(html);
    const server = this.server;
    if (!server || !re || re.n !== this.client?.self?.name) return;
    const room = key.startsWith('ch:') ? `#${this.client.channels.get(Number(key.slice(3)))?.name || 'Root'}` : 'Direct message';
    const text = new DOMParser().parseFromString(rest, 'text/html').body.textContent?.trim() || 'Attachment';
    const id = msgId ?? `${Date.now()}-${nextId++}`;
    notifications.addMention({ groupId: `server:${server.id}`, group: `${server.label} ${room}`, msgId: id, from, text, at: Date.now(), server: { id: server.id, key, ref: { n: this.client.self.name, s: re.s, i: re.i }, from: msgId } },
      sessions.active === this && this.visibleKeys().includes(key) && document.hasFocus());
  }

  // What a message shows: the message it answers, and either a poll or its words and embeds. A poll needs an id to be voted on.
  private content(html: string, msgId: string | undefined): Pick<ChatEntry, 're' | 'html' | 'embeds' | 'poll'> {
    const { re, rest } = splitReply(html);
    const poll = msgId ? splitPoll(rest) : null;
    return poll ? { re, poll, html: escapeHtml(poll.question), embeds: [] } : { re, ...renderIncoming(rest, store.trustedHosts) };
  }

  // Somebody's vote (mine too). False when it changes nothing.
  setVote(pollId: string, vote: ServerVote): boolean {
    const have = this.votes[pollId];
    if (!have && Object.keys(this.votes).length >= MAX_VOTED_POLLS) delete this.votes[Object.keys(this.votes)[0]];
    const end = Object.values(this.logs).flat().find(e => e.msgId === pollId && e.poll)?.poll?.end;
    const next = mergeVote(have ?? [], vote, end);
    if (next) this.votes[pollId] = next;
    return !!next;
  }

  // Polls need the plugin data of a 1.4 server for their votes, and a normal chat needs the server to keep the hidden mark
  canPoll(key: string = this.view): boolean {
    if (this.status !== 'connected' || !textChannels.supported(this)) return false;
    return (key.startsWith('ch:') && this.isText(Number(key.slice(3)))) || this.client?.config.allowHtml !== false;
  }

  sendPoll(p: ServerPoll, key: string = this.view): boolean {
    const question = cleanQuestion(p.question);
    return !!question && this.canPoll(key) && this.sendHtml(wrapPoll({ ...p, question }), key, false);
  }

  vote(e: ChatEntry, picks: number[]): Promise<boolean> {
    return e.msgId && e.key ? textChannels.vote(this, e.key, e.msgId, picks) : Promise.resolve(false);
  }

  // A text channel message: live, kept from earlier, or handed over by another client
  addText(m: TextMsg, self: boolean, quiet: boolean, sender: number | null = null): void {
    const client = this.client;
    if (!client) return;
    const online = sender != null ? client.users.get(sender) : self ? client.self : m.k ? [...client.users.values()].find(u => u.hash === m.k) : undefined;
    this.push(`ch:${m.c}`, {
      kind: 'text', author: online ? store.displayName(online) : m.n, authorSession: online?.session ?? null, self,
      mention: !self && this.callsMe(m.h), msgId: m.i, channel: m.c, account: m.n,
      ...this.content(m.h, m.i)
    }, { time: m.t, quiet });
  }

  // Your own messages can be edited and removed, for everybody who runs Libertad
  ownMessage(e: ChatEntry): boolean {
    if (e.kind !== 'text' || !e.self || !e.msgId) return false;
    return e.channel !== undefined ? textChannels.canModify(this, e.channel, e.msgId) : !!e.key;
  }

  // The text of a message that holds nothing but text, for the edit box; null when it holds a picture, GIF, video, audio or a file
  editableText(e: ChatEntry): string | null {
    if (e.poll) return null;
    let html = e.channel !== undefined && e.msgId ? textChannels.html(this, e.channel, e.msgId) : e.html;
    if (html !== null) html = splitReply(html).rest;
    if (html === null || /<img/i.test(html) || e.embeds.some(x => x.kind === 'file' || x.kind === 'image' || x.kind === 'video' || x.kind === 'audio')) return null;
    const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>/gi, '\n'), 'text/html');
    return (doc.body.textContent ?? '').trim();
  }

  editMessage(e: ChatEntry, text: string): void {
    const t = text.trim();
    if (!t || !e.msgId) return;
    const html = e.re ? wrapReply(e.re, textToHtml(t)) : textToHtml(t);
    if (e.channel === undefined) {
      if (!e.key) return;
      Object.assign(e, renderIncoming(splitReply(html).rest, store.trustedHosts));
      textChannels.notify(this, e.key, TEXT.edit, e.msgId, html);
      return;
    }
    textChannels.edit(this, e.channel, e.msgId, html).then(problem => { if (problem) this.system(`ch:${e.channel}`, escapeHtml(problem)); });
  }

  deleteMessage(e: ChatEntry): void {
    if (!e.msgId) return;
    if (e.channel !== undefined) { void textChannels.remove(this, e.channel, e.msgId); return; }
    if (!e.key) return;
    textChannels.notify(this, e.key, TEXT.del, e.msgId);
    this.logs[e.key] = (this.logs[e.key] ?? []).filter(x => x.msgId !== e.msgId);
  }

  // Somebody changed or removed one of their normal channel or direct messages (html null: removed)
  remoteChange(sender: number, key: string, msgId: string, html: string | null): void {
    const log = this.logs[key];
    const e = log?.find(x => x.msgId === msgId);
    // Only the one who wrote it
    if (!e || e.self || e.authorSession !== sender || (html !== null && e.poll)) return;
    if (html === null) this.logs[key] = log.filter(x => x !== e);
    else Object.assign(e, renderIncoming(splitReply(html).rest, store.trustedHosts));
  }

  // A text channel message was edited or removed (by its author; textChannels has checked that)
  updateText(channel: number, msgId: string, html: string): void {
    const e = this.logs[`ch:${channel}`]?.find(x => x.msgId === msgId);
    if (e && !e.poll) Object.assign(e, renderIncoming(splitReply(html).rest, store.trustedHosts));
  }

  removeText(channel: number, msgId: string): void {
    const key = `ch:${channel}`;
    if (this.logs[key]) this.logs[key] = this.logs[key].filter(x => x.msgId !== msgId);
  }

  system(key: string, html: string, trusted = false): void {
    const rendered = trusted ? renderIncoming(html, store.trustedHosts) : { html, embeds: [] };
    this.push(key, { kind: 'system', author: '', authorSession: null, self: false, ...rendered });
  }

  private receive(client: MumbleClient, msg: TextMessage): void {
    const self = client.self;
    const sender = msg.actor != null ? client.users.get(msg.actor) : undefined;
    let key: string;
    if (msg.actor == null) key = this.view;
    else if (msg.channels.length || msg.trees.length) key = `ch:${msg.channels[0] ?? self?.channelId ?? 0}`;
    else key = `dm:${msg.actor}`;

    // A friend request, or the answer to mine: not a chat message
    if (sender && !msg.channels.length && !msg.trees.length && this.friendMessage(sender, msg.html)) return;

    const sentId = MSG_ID.exec(msg.html)?.[1];
    const content = this.content(msg.html.replace(MSG_ID, ''), sentId);
    if (msg.actor == null) {
      this.push(key, { kind: 'system', author: '', authorSession: null, self: false, ...content });
    } else {
      this.push(key, { kind: 'text', author: sender ? store.displayName(sender) : `#${msg.actor}`, authorSession: msg.actor, self: false, mention: msg.actor !== client.session && this.callsMe(msg.html), msgId: sentId, account: sender?.name, ...content });
      if (msg.actor !== client.session) this.noteReply(key, msg.html, sender ? store.displayName(sender) : `#${msg.actor}`, sentId);
    }
  }

  // Friend requests go as a private message with the sender's friend code hidden in it (see core/p2p-wire.ts): no
  // address and no connection, and nothing happens on the other side until they accept. The server vouches for
  // who sent it by their certificate hash, which is also how a card knows whether someone is already a friend.
  private friendMessage(sender: User, html: string): boolean {
    const tag = parseFriendTag(html);
    if (!tag) return false;
    if (!sender.hash) return true;
    if (tag.kind === 'req') {
      p2p.receiveRequest(tag.key, sender.name, sender.hash, tag.nonce).then(added => {
        if (added) this.system(`dm:${sender.session}`, `${escapeHtml(store.displayName(sender))} sent you a friend request. Answer it in Friends, under Add a Friend.`);
      });
    } else {
      p2p.receiveAnswer(tag.key, sender.name, sender.hash).then(added => {
        if (added) this.system(`dm:${sender.session}`, `${escapeHtml(store.displayName(sender))} accepted your friend request.`);
      });
    }
    return true;
  }

  // Returns what to tell the person, or '' when it was sent
  async sendFriendRequest(userSession: number): Promise<string> {
    const client = this.client;
    const user = client?.users.get(userSession);
    const mine = p2p.state.self?.key;
    if (!client || !user || this.status !== 'connected') return 'Not connected to this server.';
    if (!p2p.supported) return 'Friends are not available here.';
    if (!user.hash) return 'This person has no certificate, so a request cannot be tied to them.';
    if (!mine) return 'Your friend code is not ready yet.';
    if (client.config.allowHtml === false) return 'This server does not pass on the hidden part of a message, so a request cannot go through it.';
    // The secret that only this person gets to see, to tell their answer apart if it comes later by another way
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    client.sendText({ users: [user.session] }, `${friendTag('req', mine, nonce)}${escapeHtml(client.self?.name ?? '')} would like to add you as a friend (Libertad).`);
    await p2p.markSent(user.hash, nonce);
    return '';
  }

  // I accepted a request that came from this person: tell them my friend code, so both sides can connect
  answerFriend(hash: string, myKey: string): void {
    const client = this.client;
    if (!client || this.status !== 'connected') return;
    const user = [...client.users.values()].find(u => u.hash === hash);
    if (!user || user.session === client.session) return;
    client.sendText({ users: [user.session] }, `${friendTag('ok', myKey)}${escapeHtml(client.self?.name ?? '')} accepted your friend request (Libertad).`);
  }

  // Opening a server marks what is on screen as read
  markVisibleRead(): void {
    for (const k of this.visibleKeys()) delete this.unread[k];
  }

  selectView(key: ViewKey): void {
    this.view = key;
    delete this.unread[key];
    if (this.server) notifications.readChat(this.server.id, key);
  }

  // The view follows once the server confirms the move (see the 'user' handler). Murmur
  // silently drops own state changes sent too quickly (leaky bucket, about one per second),
  // so an unconfirmed join is sent once more before giving up.
  joinChannel(id: number): void {
    const client = this.client;
    if (!client) return;
    // Joining a channel is where you want to talk: voice moves to this server
    sessions.setVoice(this);
    if (this.self?.channelId === id) {
      this.selectView(`ch:${id}`);
      return;
    }
    this.pendingJoin = id;
    client.joinChannel(id);
    const moved = () => this.client !== client || this.pendingJoin !== id || client.self?.channelId === id;
    setTimeout(() => {
      if (moved()) return;
      client.joinChannel(id);
      setTimeout(() => {
        if (moved()) return;
        this.pendingJoin = null;
        this.system(this.view, `The server did not move you to ${escapeHtml(client.channels.get(id)?.name || 'Root')}. Try again in a moment.`);
      }, 1500);
    }, 1200);
  }

  private target(key: string): { channels?: number[]; users?: number[] } {
    const [kind, id] = key.split(':');
    return kind === 'ch' ? { channels: [Number(id)] } : { users: [Number(id)] };
  }

  // Send HTML to a view and echo it locally (the server does not echo our messages).
  // answer: false for a poll, which is never a reply (the box keeps what it is answering)
  sendHtml(html: string, key: string = this.view, answer = true): boolean {
    const client = this.client;
    if (!client || this.status !== 'connected') return false;
    if (key.startsWith('ch:') && this.isText(Number(key.slice(3)))) {
      if (html.length > MAX_HTML) {
        this.system(key, `Message too long for a text channel (${html.length} / ${MAX_HTML} characters)`);
        return false;
      }
      // Shown in the log by the text channel code once it is on its way
      const to = answer ? replies.get(this, key) : undefined;
      if (answer) replies.set(this, key);
      textChannels.post(this, Number(key.slice(3)), to ? wrapReply(to, html) : html).then(problem => { if (problem) this.system(key, escapeHtml(problem)); });
      sounds.play('messageSent');
      return true;
    }
    const re = answer ? replies.get(this, key) : undefined;
    const wire = re ? wrapReply(re, html) : html;
    const limit = /<img/i.test(html) ? client.config.imageMessageLength : client.config.messageLength;
    if (limit && wire.length > limit) {
      this.system(key, `Message too long for this server (${wire.length} / ${limit} characters)`);
      return false;
    }
    // Libertad users can then edit or remove it later (needs the plugin data of a 1.4 server)
    const msgId = textChannels.supported(this) ? newId() : undefined;
    client.sendText(this.target(key), msgId ? `${wire}<!--libertad:id=${msgId}-->` : wire);
    if (answer) replies.set(this, key);
    sounds.play('messageSent');
    this.push(key, { kind: 'text', author: client.self?.name ?? '', authorSession: client.session, self: true, msgId, account: client.self?.name, ...this.content(wire, msgId) });
    return true;
  }

  sendText(text: string, key: string = this.view): boolean {
    const trimmed = text.trim();
    return trimmed ? this.sendHtml(textToHtml(trimmed), key) : false;
  }

  // Pictures that fit as they are go inline, like a pasted picture in the desktop client, and
  // everyone sees them. Everything else is announced in the chat and sent to Libertad users who
  // ask for it, through the server (see files.svelte.ts); other clients get a preview picture.
  async sendFiles(list: File[], key: string = this.view): Promise<boolean> {
    const client = this.client;
    if (!client) return false;
    // False when anything on the list did not go (the chat says why)
    let all = true;
    const textKey = key.startsWith('ch:') && this.isText(Number(key.slice(3)));
    const cfg = client.config;
    // 0 means no limit; stay reasonable anyway
    const limit = textKey ? MAX_HTML : cfg.imageMessageLength || 1024 * 1024;
    for (const file of list) {
      if (!textKey && cfg.allowHtml === false) {
        this.system(key, 'This server does not allow pictures or files in messages. Text channels can still carry files.');
        return false;
      }
      if (file.type.startsWith('image/')) {
        const uri = await originalImage(file, limit - 64);
        if (uri) { all = this.sendHtml(`<img src="${uri}"/>`, key) && all; continue; }
      }
      if (!files.supported(this)) {
        // Old servers: no requests between clients, so pictures go scaled and other files not at all
        const uri = file.type.startsWith('image/') ? await makeInlineImage(file, limit - 64) : null;
        if (uri) all = this.sendHtml(`<img src="${uri}"/>`, key) && all;
        else all = false;
        if (!uri) this.system(key, `${escapeHtml(file.name)}: sending files needs a server running Mumble 1.4 or newer`);
        continue;
      }
      const job: FileJob = { id: nextId++, key, name: file.name, progress: 0 };
      this.preparing.push(job);
      const meta = await files.share(this, file, p => {
        const live = this.preparing.find(j => j.id === job.id);
        if (live) live.progress = p;
      });
      this.preparing = this.preparing.filter(j => j.id !== job.id);
      if (typeof meta === 'string') {
        this.system(key, escapeHtml(meta));
        sounds.play('uploadFailed');
        all = false;
        continue;
      }
      // What other clients show; Libertad shows its own card instead
      const visible = `<b>${escapeHtml(meta.n)}</b> (${formatBytes(meta.s)}, file shared with Libertad)`;
      const plain = announce(meta, visible);
      let preview: string | null = null;
      if (store.settings.sendThumbnails) {
        const budget = Math.min(limit, 100000) - plain.length - 64;
        const kind = fileKind(meta);
        preview = kind === 'image' ? await makeInlineImage(file, budget) : kind === 'video' ? await videoPoster(file, budget) : null;
      }
      const html = preview ? announce(meta, `${visible}<br/><img src="${preview}"/>`) : plain;
      if (preview) this.lastImageSend = { key, fallback: plain, at: Date.now() };
      all = this.sendHtml(html, key) && all;
    }
    return all;
  }

  // ─── Voice state and moderation ─────────────────────────────────────────────

  setSharing(session: number, kind: ShareKind | false): void {
    if (kind) this.sharing[session] = kind;
    else { delete this.sharing[session]; if (!this.watchTogether[session]) this.dropFrame(session); }
  }
  // Moving rooms: the previews of the old room go with its indicators (a new one makes its own)
  clearSharing(): void {
    const old = Object.keys(this.sharing).map(Number);
    this.sharing = {};
    for (const id of old) if (!this.watchTogether[id]) this.dropFrame(id);
  }

  setWatchTogether(session: number, info: { mode: WatchMode; title: string } | false): void {
    if (info) {
      this.watchTogether = { ...this.watchTogether, [session]: info };
      // A file streamed from the host is a picture like a share, so it replaces it: an icon left from a share that was
      // switched to it without its end reaching us goes. YouTube and torrent sessions run beside a share.
      if (info.mode === 2 && this.sharing[session]) delete this.sharing[session];
    } else {
      const { [session]: _, ...rest } = this.watchTogether;
      this.watchTogether = rest;
      if (!this.sharing[session]) this.dropFrame(session);
    }
  }
  clearWatchTogether(): void {
    const old = Object.keys(this.watchTogether).map(Number);
    this.watchTogether = {};
    for (const id of old) if (!this.sharing[id]) this.dropFrame(id);
  }

  // The choice is remembered, so it also works while disconnected and carries to the next connect
  setSelfMute(v: boolean) {
    sessions.mute = v;
    if (!v) sessions.deaf = false;
    this.client?.setSelfMute(v);
  }
  setSelfDeaf(v: boolean) {
    sessions.deaf = v;
    if (v) sessions.mute = true;
    this.client?.setSelfDeaf(v);
  }

  // Mute and deafen set by the app rather than by a click, confirmed without a sound
  applyOwnState(mute: boolean, deaf: boolean): void {
    if (!this.client) return;
    const mark = { mute, deaf };
    this.applied = mark;
    this.client.send('UserState', { self_mute: mute, self_deaf: deaf });
    // No confirmation comes when nothing changed; a later click must not be silenced by this
    setTimeout(() => { if (this.applied === mark) this.applied = null; }, 3000);
  }

  kick(session: number, reason: string, ban = false) { this.client?.kick(session, reason, ban); }
  setServerMute(session: number, v: boolean) { this.client?.setUserState(session, { mute: v }); }
  setServerDeaf(session: number, v: boolean) { this.client?.setUserState(session, { deaf: v }); }
  setPrioritySpeaker(session: number, v: boolean) { this.client?.setUserState(session, { priority_speaker: v }); }
  moveUser(session: number, channelId: number) { this.client?.setUserState(session, { channel_id: channelId }); }
}

// ─── Several servers at once ───────────────────────────────────────────────────
// Every server has its own Session. Text works on all of them; voice runs on one (like
// Discord): the server where you last joined a channel. On the others you are shown as
// deafened, so nobody expects you to hear them, and your state is restored when voice returns.

class Sessions {
  list = $state<Session[]>([]);
  activeId = $state<string | null>(null);
  voiceId = $state<string | null>(null);
  private idle = new Session();
  // Self mute/deaf as the user last chose it, like the desktop client: shown and toggled
  // while disconnected and applied to servers when they connect
  mute = $state(false);
  deaf = $state(false);
  // Self mute/deaf before we deafened a background server, to restore later
  private saved = new Map<Session, { mute: boolean; deaf: boolean }>();

  get active(): Session {
    return this.list.find(s => s.server?.id === this.activeId) ?? this.idle;
  }

  byServer(id: string): Session | undefined {
    return this.list.find(s => s.server?.id === id);
  }

  // Your description for everywhere: saved on this device (friends, calls and groups get it from there), and written to every
  // server you are on. Servers you join later get it as you join. Works with no server at all.
  setDescription(html: string): void {
    p2p.setDescription(stripBanner(html));
    for (const s of this.list) s.pushDescription();
  }

  // Your picture for every server: saved here and sent to the ones you are on (null removes it)
  // Your banner for every server: saved here and written into your description on the ones you are on
  async setBanner(slot: Slot, b: OwnBannerInput | null): Promise<void> {
    // A card background over the whole card would hide a new banner: it gives way
    if (slot === 'banner' && b && OWN.profile.value && OWN.profile.value.scope === 'whole') await OWN.profile.set(null);
    // A background of its own for the tile replaces "same as ..."
    if (slot === 'card' && b) cardSource.set('banner');
    await OWN[slot].set(b);
    for (const s of this.list) if (s.status === 'connected') s.syncBanner();
  }

  // Removes the whole profile card (the card picture or color and the banner picture or color) in one step:
  // everybody gets one update with all of it gone, never one that still has the banner color
  async clearProfileCard(): Promise<void> {
    await OWN.profile.set(null);
    await OWN.banner.set(null);
    for (const s of this.list) if (s.status === 'connected') s.syncBanner();
  }

  // The tile follows your banner, or the picture of your profile card (lower half or whole card); it has none of its own then
  async setCardFrom(from: CardFrom): Promise<void> {
    cardSource.set(from);
    await OWN.card.set(null);
    for (const s of this.list) if (s.status === 'connected') s.syncBanner();
  }

  // At app start: reconnect to the server and channel you were last in
  restoreLast(): void {
    const l = store.lastChannel;
    const server = l.serverId ? store.servers.find(x => x.id === l.serverId) : undefined;
    if (!server || this.byServer(server.id)) return;
    this.open(server);
    const s = this.byServer(server.id);
    if (s) s.autoJoin = { id: l.channelId, name: l.name };
  }

  // Show a server, connecting if needed
  open(server: SavedServer): void {
    let s = this.byServer(server.id);
    this.activeId = server.id;
    s?.markVisibleRead();
    if (!s) {
      s = new Session();
      this.list.push(s);
      s = this.list[this.list.length - 1];
    }
    if (s.status === 'idle') s.connect(server);
  }

  select(id: string): void {
    this.activeId = id;
    this.active.markVisibleRead();
  }

  close(id: string): void {
    const s = this.byServer(id);
    if (!s) return;
    s.disconnect();
    this.list = this.list.filter(x => x !== s);
    if (this.activeId === id) this.activeId = this.list.find(x => x.status !== 'idle')?.server?.id ?? null;
  }

  get voiceSession(): Session | undefined {
    return this.list.find(s => s.server?.id === this.voiceId);
  }

  onSynced(s: Session): void {
    const want = { mute: this.mute, deaf: this.deaf };
    if (!this.voiceId || !this.voiceSession?.client) {
      this.setVoice(s, true);
      if (want.mute) s.applyOwnState(true, want.deaf);
    } else {
      this.toBackground(s);
      // A fresh login is unmuted; restore the user's choice when voice comes here
      if (this.saved.has(s)) this.saved.set(s, want);
    }
  }

  onClosed(s: Session): void {
    this.saved.delete(s);
    if (this.voiceId !== s.server?.id) return;
    voice.detach();
    // Hand voice to another connected server, if any
    const next = this.list.find(x => x !== s && x.client && x.status === 'connected');
    this.voiceId = null;
    if (next) this.setVoice(next);
  }

  setVoice(s: Session, first = false): void {
    const id = s.server?.id ?? null;
    if (!id || (this.voiceId === id && !first)) return;
    const prev = this.voiceSession;
    if (prev && prev !== s) {
      voice.detach();
      this.toBackground(prev);
    }
    this.voiceId = id;
    this.fromBackground(s);
    if (s.client) voice.attach(s.client);
  }

  private toBackground(s: Session): void {
    const self = s.client?.self;
    if (!s.client || !self || this.saved.has(s)) return;
    this.saved.set(s, { mute: self.selfMute, deaf: self.selfDeaf });
    if (!self.selfDeaf) s.client.setSelfDeaf(true);
  }

  private fromBackground(s: Session): void {
    const prev = this.saved.get(s);
    this.saved.delete(s);
    if (!prev || !s.client || prev.deaf) return;
    s.applyOwnState(prev.mute, false);
  }
}

export const sessions = new Sessions();
// A network change: every connection is checked at once (a dead one is made again), and the streams on it with it
onNetworkChange(() => { for (const s of sessions.list) s.networkChanged(); });
// A call with a friend that is on (answered here, or by the friend) leaves every server, connected or still connecting
p2p.beforeAnswer = () => {
  // One that fails to let go must not keep the others
  for (const s of [...sessions.list]) {
    if (s.status === 'idle' && !s.client) continue;
    try { s.disconnect(); } catch (err) { console.warn('[call] could not leave a server', err); }
  }
};

// An accepted request is answered on every server where the person is
p2p.onAccepted = (hash, myKey) => { for (const s of sessions.list) s.answerFriend(hash, myKey); };

// The session of the server on screen. Forwards to the active Session so components keep
// using `session.x`; methods are bound to the real instance so async work stays with its server.
export const session = new Proxy({} as Session, {
  get(_t, prop) {
    const a = sessions.active;
    const v = Reflect.get(a, prop, a);
    return typeof v === 'function' ? v.bind(a) : v;
  },
  set(_t, prop, value) {
    return Reflect.set(sessions.active, prop, value, sessions.active);
  }
});
