// Friends and calls over HyperDHT, from the page's side. The network lives in the main process (electron/p2p.ts);
// this keeps what the windows show, and connects a call to the voice engine.
import { groupFiles } from './group-files.svelte.ts';
import { p2pApi } from './native.ts';
import { onNetworkChange } from './netwatch.ts';
import { voice, type CallLink } from './audio/voice.svelte.ts';
import { sounds } from './audio/sounds.svelte.ts';
import { soundboard } from './soundboard.svelte.ts';
import { identities } from './identities.svelte.ts';
import { emptyP2pState, parseFriendCode, type P2pState, type ProfileSlot, type FriendProfileData } from '../core/p2p-wire.ts';
import { OWN } from './banner.svelte.ts';
import { store } from './settings.svelte.ts';
import { groupFacts, setGroupLoad } from './relay-eligibility.ts';
import { groupNotice } from './group-notice.ts';
import { endText } from './group-ui.ts';
import { groups } from './groups.svelte.ts';
import { SLOTS, dataMime, isVideoMime, type BannerView } from '../core/banner.ts';

const FLAG = 'libertad.p2p.on';
const readFlag = (): boolean => { try { return localStorage.getItem(FLAG) === '1'; } catch { return false; } };
const writeFlag = (on: boolean): void => { try { localStorage.setItem(FLAG, on ? '1' : '0'); } catch { /* storage unavailable */ } };

// Go online at every launch. Until chosen, it follows what was done last time, so nothing changes for existing users.
const STARTUP = 'libertad.p2p.startup';
const readStartup = (): boolean => { try { const v = localStorage.getItem(STARTUP); return v === null ? readFlag() : v === '1'; } catch { return false; } };
const writeStartup = (on: boolean): void => { try { localStorage.setItem(STARTUP, on ? '1' : '0'); } catch { /* storage unavailable */ } };

// My description, kept here as well as on the servers, so that friends get it without one. Once it has been set (or taken
// over from a server) it is only ever changed by me, so an older copy on another server cannot bring it back.
const DESC = 'libertad.description';
const DESC_SET = 'libertad.descriptionSet';
const readDescription = (): string => { try { return localStorage.getItem(DESC) ?? ''; } catch { return ''; } };
const readDescriptionSet = (): boolean => { try { return localStorage.getItem(DESC_SET) === '1'; } catch { return false; } };

// What a friend shows of themselves, as the page draws it (pictures are object URLs)
export interface FriendProfile {
  text: string;                  // their description, as HTML to be sanitized when shown
  avatar: string | null;         // a video carries #video, like session.avatar
  banner: BannerView | null;
  card: BannerView | null;
  profile: BannerView | null;
}

const END_TEXT = {
  hangup: 'Call ended', declined: 'Call declined', busy: 'Busy in another call',
  lost: 'Connection lost', unanswered: 'No answer', offline: 'Not online'
} as const;

class P2pStore {
  supported = !!p2pApi;
  state = $state<P2pState>(emptyP2pState());
  // Joined the network on purpose (kept between launches)
  enabled = $state(readFlag());
  // Go online by itself every time the app starts
  startup = $state(readStartup());
  open = $state(false);
  // My side of the current call
  muted = $state(false);
  deafened = $state(false);
  busy = $state(false);
  // Friends' profiles (by friend code), read from what the main process kept; they change when a friend's does
  profiles = $state<Record<string, FriendProfile>>({});
  description = $state(readDescription());
  // Whether I have ever written it myself (or taken it over from a server); only then does it overwrite what a server has
  descriptionSet = $state(readDescriptionSet());

  private urls = new Map<string, string[]>();
  private asked = new Set<string>();
  private pushRun = 0;
  private booted = false;
  private joined = false;
  private ring: ReturnType<typeof setInterval> | null = null;
  private lastCall = '';
  private identityId = '';

  readonly link: CallLink = {
    get muted() { return p2p.muted; },
    get deafened() { return p2p.deafened; },
    // In a group call my voice goes to the relay, with my level; otherwise to the one friend
    send: (opus, frame, last, level) => {
      if (p2p.state.group?.state === 'active') p2pApi?.groupAudio(frame, last, level, opus);
      else p2pApi?.sendAudio(frame, last, opus);
    }
  };
  private groupJoined = false;
  // The soundboard's music goes to a group call while one is active (a stream of its own: my mute and deafen are not part of it)
  private musicOn = false;
  private musicSent = '';

  // Called once at start-up
  boot(): void {
    if (!p2pApi || this.booted) return;
    this.booted = true;
    p2pApi.onState(s => this.apply(s));
    p2pApi.onAudio((_key, frame, last, opus) => voice.receiveCall(frame, last, opus));
    p2pApi.onGroupAudio((id, frame, last, opus, music, fx) => voice.receiveGroup(id, frame, last, opus, !!music, !!fx));
    p2pApi.onProfile(key => { void this.loadProfile(key); });
    // What I play as music is told to the call (under my name, for everyone): the song's name while it plays, nothing when it does not
    $effect.root(() => {
      $effect(() => {
        const g = this.state.group;
        const name = soundboard.playing && soundboard.current ? soundboard.current.name : '';
        const key = g?.state === 'active' && p2pApi?.setGroupMusic ? `${g.callId}|${name}` : '';
        if (key === this.musicSent) return;
        this.musicSent = key;
        if (key) p2pApi!.setGroupMusic!(name);
      });
    });
    groups.source = () => this.state.groups;
    p2pApi.onSgChat((id, m) => groups.receive(id, m));
    groupFiles.boot();
    p2pApi.onSgTyping?.((id, keys) => groups.typing(id, keys));
    p2pApi.state().then(s => this.apply(s)).catch(() => {});
    this.watchNetwork();
    if (this.startup) { this.enabled = true; writeFlag(true); }
    // The bootstrap nodes named in Settings are handed over before going online, since a node keeps the list it started with
    const go = () => { if (this.enabled) void this.start(); };
    p2pApi.setBootstrap(store.settings.dhtBootstrap ?? '').then(go, go);
    // The message history setting (Settings > Groups) is handed over at start and whenever it changes
    $effect.root(() => { $effect(() => { void p2pApi?.sgHistory(store.settings.groupHistory !== false, Number(store.settings.groupHistoryLimit) || 0)?.catch(() => {}); }); });
    // Share history with others (Settings > Groups) is handed over the same way
    $effect.root(() => { $effect(() => { void p2pApi?.sgShare(store.settings.groupShare !== false, store.settings.groupShareMessages !== false, store.settings.groupShareImages !== false)?.catch(() => {}); }); });
    // Friends' pictures follow the limit in Settings (Largest profile picture, banner or card to fetch): the main process fetches
    // and shows no picture above it, and looks again whenever it is changed. Mbit to bytes; 0 means never.
    $effect.root(() => {
      $effect(() => {
        const mbit = Number(store.settings.bannerMaxMbit) || 0;
        void p2pApi!.setPictureLimit(Math.max(0, mbit) * 1_000_000 / 8).catch(() => {});
      });
    });
    // My picture, banner, card backgrounds and description go to friends whenever one of them changes
    $effect.root(() => {
      $effect(() => {
        for (const s of SLOTS) void OWN[s].value;
        void this.description;
        const t = setTimeout(() => { void this.pushProfile(); }, 300);
        return () => clearTimeout(t);
      });
    });
    // Another default identity is another friend code and another friend list
    $effect.root(() => {
      $effect(() => {
        const id = identities.default?.id ?? '';
        if (!id || id === this.identityId) return;
        const first = !this.identityId;
        this.identityId = id;
        if (first) return;
        if (this.enabled) this.start(); else p2pApi!.state().then(s => this.apply(s)).catch(() => {});
      });
    });
  }

  get call() { return this.state.call; }
  get group() { return this.state.group; }
  get requests() { return this.state.requests; }
  get chat() { return this.state.chat; }
  sendChat = async (text: string): Promise<boolean> => (await p2pApi?.sendChat(text)) === true;

  nameOf(key: string): string {
    const f = this.state.friends.find(x => x.key === key) ?? this.state.requests.find(x => x.key === key);
    return f?.name || `${key.slice(0, 8)}…`;
  }

  get endNote(): string {
    const e = this.state.lastEnd;
    return e && !this.call ? `${this.nameOf(e.key)}: ${END_TEXT[e.reason]}` : '';
  }

  // Friends were added to an identity from outside (another device sent them): shows them now. The node is the one of the default identity,
  // so it is started again when that is a different one, and the pictures are read again, the new friends' ones included.
  async refresh(): Promise<void> {
    if (!p2pApi) return;
    this.asked.clear();
    if (this.enabled) { await this.start(); return; }
    try { this.apply(await p2pApi.state()); } catch { /* the next state shows them */ }
  }

  // ─── Network ────────────────────────────────────────────────────────────────

  // The network under the app changes (Wi-Fi drops and comes back, Wi-Fi to mobile data, the phone wakes up, the app comes back to the
  // front): the router's mapping for the node's UDP port is gone, so what the node told the DHT about itself is stale and friends over the
  // internet stop being reachable until it is told again. The backend announces itself again and tries the friends who are away at once.
  // A burst of events (they come in threes) is one nudge.
  private watching = false;
  private watchNetwork(): void {
    if (this.watching || typeof window === 'undefined') return;
    this.watching = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const nudge = () => {
      if (!this.enabled || !p2pApi) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; if (this.enabled) void p2pApi?.networkChanged().catch(() => {}); }, 1500);
    };
    window.addEventListener('online', nudge);
    (navigator as unknown as { connection?: EventTarget }).connection?.addEventListener?.('change', nudge);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') nudge(); });
    // Also the main process's view of it: a VPN turned on or off, or a new network, that the page's own events do not report
    onNetworkChange(nudge);
  }

  async start(): Promise<void> {
    if (!p2pApi) return;
    this.busy = true;
    try { this.apply(await p2pApi.start()); } catch (e) { this.state = { ...this.state, error: (e as Error).message }; } finally { this.busy = false; }
  }

  setStartup(on: boolean): void {
    this.startup = on;
    writeStartup(on);
  }

  // The DHT bootstrap nodes of Settings, Advanced. A node that is online keeps the list it started with, so it is started again, unless
  // a call is on (then the new list counts the next time it goes online).
  async setBootstrap(text: string): Promise<void> {
    if (!p2pApi) return;
    let restart = false;
    try { restart = await p2pApi.setBootstrap(text); } catch { return; }
    if (!restart || !this.enabled || this.call || this.state.group) return;
    try { this.apply(await p2pApi.stop()); } catch { /* already stopped */ }
    await this.start();
  }

  async enable(): Promise<void> {
    this.enabled = true;
    writeFlag(true);
    await this.start();
  }

  async disable(): Promise<void> {
    this.enabled = false;
    writeFlag(false);
    if (!p2pApi) return;
    this.busy = true;
    try { this.apply(await p2pApi.stop()); } catch { /* already stopped */ } finally { this.busy = false; }
  }

  // ─── Friends ────────────────────────────────────────────────────────────────

  // Returns what to tell the person, or '' when it worked
  async add(code: string, name: string): Promise<string> {
    if (!p2pApi) return '';
    if (!parseFriendCode(code)) return 'That is not a friend code. It is 64 letters and digits (0-9, a-f).';
    try {
      await p2pApi.addFriend(code, name);
      this.enabled = true;
      writeFlag(true);
      return '';
    } catch (e) {
      return (e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
    }
  }
  // Told to answer a request that came through a server: (their certificate hash, my friend code)
  onAccepted: ((hash: string, myKey: string) => void) | null = null;
  async accept(key: string): Promise<void> {
    if (!p2pApi) return;
    const r = this.state.requests.find(x => x.key === key);
    await p2pApi.acceptRequest(key);
    const mine = this.state.self?.key;
    if (r?.hash && mine) this.onAccepted?.(r.hash, mine);
  }
  decline = (key: string) => p2pApi?.declineRequest(key);
  remove = (key: string) => { this.forgetProfile(key); return p2pApi?.removeFriend(key); };
  // A friend that another device of mine removed: what was shown of them goes too (the list follows the main process)
  forget = (key: string): void => this.forgetProfile(key);
  rename = (key: string, name: string) => p2pApi?.renameFriend(key, name);
  acceptRequests = (on: boolean) => p2pApi?.setAcceptRequests(on);

  // ─── Requests through a Mumble server ─────────────────────────────────────

  isFriend = (hash: string): boolean => !!hash && this.state.friendHashes.includes(hash.toLowerCase());
  isRequested = (hash: string): boolean => !!hash && this.state.sentHashes.includes(hash.toLowerCase());
  // Each of these says whether the saved friend list changed (false: it was ignored)
  async markSent(hash: string, nonce: string): Promise<void> { try { await p2pApi?.serverSent(hash, nonce); } catch { /* nothing saved */ } }
  async receiveRequest(code: string, name: string, hash: string, nonce: string): Promise<boolean> {
    try { return !!p2pApi && (await p2pApi.serverRequest(code, name, hash, nonce)) !== 'none'; } catch { return false; }
  }
  async receiveAnswer(code: string, name: string, hash: string): Promise<boolean> {
    try { return !!p2pApi && (await p2pApi.serverAnswer(code, name, hash)) !== 'none'; } catch { return false; }
  }

  // ─── Profiles ───────────────────────────────────────────────────────────────

  profileOf = (key: string): FriendProfile | null => this.profiles[key] ?? null;
  avatarOf = (key: string): string | null => this.profiles[key]?.avatar ?? null;

  // The description lives here, on this device, whether or not a server is connected. Servers (session.pushDescription)
  // and friends (pushProfile) are given it from here; nothing a server holds is ever read back over it.
  setDescription(html: string): void {
    this.description = html;
    this.descriptionSet = true;
    try { localStorage.setItem(DESC, html); localStorage.setItem(DESC_SET, '1'); } catch { /* storage unavailable */ }
  }
  // A description that is already on a server is taken over once, for people who set it before friends could see it
  adoptDescription(html: string): void {
    if (!this.descriptionSet && html.trim()) this.setDescription(html);
  }

  // Hands my profile to the main process, which tells friends when it differs from what they were told last
  private engineGuard: ReturnType<typeof setInterval> | undefined;
  private pushAfterCall = false;
  private loadAfterCall = new Set<string>();
  private async pushProfile(): Promise<void> {
    if (!p2pApi) return;
    // Megabytes of pictures through the page and the main process are not sent while a call is on
    if (this.joined || this.groupJoined) {
      // The description is only text, so friends in the call get it now; the pictures wait for the call to end
      void p2pApi.setProfileText(this.description).catch(() => {});
      this.pushAfterCall = true;
      return;
    }
    const run = ++this.pushRun;
    try {
      await Promise.all(SLOTS.map(s => OWN[s].loaded));
      const slots: Record<string, unknown> = {};
      for (const s of SLOTS) {
        const v = OWN[s].value;
        if (!v) continue;
        if (v.kind === 'color') { if (s !== 'avatar') slots[s] = { kind: 'color', color: v.color, scope: v.scope }; continue; }
        const blob = v.kind === 'file' ? v.blob : await (await fetch(v.src)).blob();
        const mime = v.kind === 'file' ? v.mime : dataMime(v.src);
        slots[s] = { kind: 'file', mime, bytes: new Uint8Array(await blob.arrayBuffer()), scope: v.scope };
      }
      // A newer change started while the pictures were being read: that one sends
      if (run !== this.pushRun) return;
      await p2pApi.setProfile({ text: this.description, slots });
    } catch { /* the next change sends it again */ }
  }

  async loadProfile(key: string): Promise<void> {
    if (!p2pApi) return;
    if (this.joined || this.groupJoined) { this.loadAfterCall.add(key); return; }
    let data: FriendProfileData | null = null;
    try { data = await p2pApi.profile(key); } catch { return; }
    if (!data) return;
    const urls: string[] = [];
    const view = (slot: ProfileSlot): BannerView | null => {
      const it = data!.slots[slot];
      if (!it) return null;
      if (it.kind === 'color') return { kind: 'color', color: it.color, ...(it.scope && { scope: it.scope }) };
      const src = URL.createObjectURL(new Blob([it.bytes as BlobPart], { type: it.mime }));
      urls.push(src);
      return { kind: 'image', src, mime: it.mime, ...(it.scope && { scope: it.scope }) };
    };
    const pic = view('avatar');
    const next: FriendProfile = {
      text: data.text,
      avatar: pic?.kind === 'image' ? pic.src + (isVideoMime(pic.mime) ? '#video' : '') : null,
      banner: view('banner'), card: view('card'), profile: view('profile')
    };
    const old = this.urls.get(key);
    this.urls.set(key, urls);
    this.profiles = { ...this.profiles, [key]: next };
    // The old pictures are let go a moment later, so a card that is open never points at a freed address
    if (old) setTimeout(() => old.forEach(u => URL.revokeObjectURL(u)), 5000);
  }

  private forgetProfile(key: string): void {
    this.asked.delete(key);
    this.urls.get(key)?.forEach(u => URL.revokeObjectURL(u));
    this.urls.delete(key);
    const { [key]: _gone, ...rest } = this.profiles;
    this.profiles = rest;
  }

  // ─── Calls ──────────────────────────────────────────────────────────────────

  async callFriend(key: string): Promise<void> {
    if (!p2pApi || this.call) return;
    this.muted = this.deafened = false;
    await p2pApi.call(key);
  }
  // Set by the servers (session.svelte.ts, which this file can not import): leaves every server, since the microphone and the
  // speakers belong to one thing at a time
  beforeAnswer: (() => void) | null = null;
  private leaveServers(): void {
    try { this.beforeAnswer?.(); } catch (err) { console.warn('[call] could not leave the servers', err); }
  }
  async answer(): Promise<void> {
    // Before the call is accepted: the servers let go of the voice first, so they can not take it back from the call
    this.leaveServers();
    this.muted = this.deafened = false;
    await p2pApi?.accept();
  }
  async refuse(): Promise<void> { await p2pApi?.decline(); }
  async hangUp(): Promise<void> { await p2pApi?.hangUp(); }

  // ─── Group calls (every frame is end-to-end encrypted) ───────────────────

  // The note about IP addresses comes first, once. Who is invited are friends who are online (the main process checks that, and says
  // false when nobody could be invited). name: what the call is called ('' lets it be "<my name>'s call").
  async startGroup(friendKeys: string[], name = ''): Promise<boolean> {
    if (!p2pApi || this.call || this.state.group || !friendKeys.length) return false;
    if (!(await groupNotice())) return false;
    this.leaveServers();
    this.muted = this.deafened = false;
    return p2pApi.groupStart(friendKeys, name);
  }
  async acceptGroup(): Promise<void> {
    if (!p2pApi) return;
    if (!(await groupNotice())) { await p2pApi.groupDecline(); return; }
    this.leaveServers();
    this.muted = this.deafened = false;
    await p2pApi.groupAccept();
  }
  async declineGroup(): Promise<void> { await p2pApi?.groupDecline(); }
  async leaveGroup(): Promise<void> { await p2pApi?.groupLeave(); }
  async endGroup(): Promise<boolean> { return (await p2pApi?.groupEnd()) === true; }
  async kick(id: number): Promise<boolean> { return (await p2pApi?.groupKick(id)) === true; }
  // More friends into the call I started: how many were invited
  async inviteGroup(friendKeys: string[]): Promise<number> { return friendKeys.length ? (await p2pApi?.groupInvite(friendKeys)) ?? 0 : 0; }

  // ─── Saved groups (kept like servers; see P2pApi.sgCreate) ───────────────

  // Makes a group and, with friends, rings them in a call; the new group's id, or '' when it could not be made
  // Why the last group could not be made
  groupError = $state('');
  async createGroup(name: string, friendKeys: string[]): Promise<string> {
    if (!p2pApi) return '';
    if (friendKeys.length && !(await groupNotice())) return '';
    if (friendKeys.length) this.leaveServers();
    this.groupError = '';
    try { return await p2pApi.sgCreate(String(name), [...friendKeys].map(String)); } catch (e) {
      this.groupError = String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
      return '';
    }
  }
  async forgetGroup(id: string): Promise<void> { groups.forget(id); await p2pApi?.sgForget(id); }
  async renameGroup(id: string, name: string): Promise<void> { await p2pApi?.sgRename(id, name); }
  // Starts a call in the group (rings those who are online, or nobody with ring false) or joins the one that is on
  // ch: the voice channel to start the call in ('' or nothing: the group's own Call)
  async callGroup(id: string, ring = true, ch = ''): Promise<boolean> {
    if (!p2pApi || this.call || this.state.group) return false;
    if (!(await groupNotice())) return false;
    this.leaveServers();
    // Mute and deafen chosen before the call (in the group's bar) stay: the call starts the way they are set
    this.pushMute();
    await this.useChannel(id, 'voice', ch);
    return p2pApi.sgCall(id, ring);
  }
  async joinGroupCall(id: string, ch = ''): Promise<boolean> {
    if (!p2pApi || this.call || this.state.group) return false;
    if (!(await groupNotice())) return false;
    this.leaveServers();
    this.pushMute();
    await this.useChannel(id, 'voice', ch);
    return p2pApi.sgJoin(id);
  }
  // Rings members (call keys) and friends (friend codes) into the group's call; how many were rung
  async inviteToGroup(id: string, who: { members?: string[]; friends?: string[] }): Promise<number> {
    if (!p2pApi || !(who.members?.length || who.friends?.length)) return 0;
    if (!this.state.group && !(await groupNotice())) return 0;
    if (!this.state.group) this.leaveServers();
    try { return await p2pApi.sgInvite(id, { members: [...(who.members ?? [])].map(String), friends: [...(who.friends ?? [])].map(String) }); } catch { return 0; }
  }
  // Add friend, for a member of a group who is not a friend. Returns what to tell the person, '' when it was sent. The member's friend code is never
  // asked for or shown: only my own goes to them, and theirs reaches this computer when they accept.
  async requestGroupFriend(id: string, callKey: string): Promise<string> {
    if (!p2pApi?.sgFriendRequest) return 'Friend requests from a group are not available in this build.';
    try { return await p2pApi.sgFriendRequest(id, callKey); } catch (e) { return (e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, ''); }
  }
  // Roles: a change (see GroupHub.rolesAct) and a command for a person in the call; each answers what to tell the person, '' when done
  async groupRoles(id: string, act: Record<string, unknown>): Promise<string> {
    if (!p2pApi?.sgRoles) return 'Roles are not available in this build.';
    // Plain data only: the window's own objects are reactive proxies, which can not be sent to the main process
    try { return await p2pApi.sgRoles(id, $state.snapshot(act)); } catch (e) { return (e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, ''); }
  }
  async groupMod(id: string, member: string, op: 'mute' | 'unmute' | 'deafen' | 'undeafen' | 'kickCall'): Promise<string> {
    if (!p2pApi?.sgMod) return 'Roles are not available in this build.';
    try { return await p2pApi.sgMod(id, member, op); } catch (e) { return (e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, ''); }
  }
  isGroupRequested = (callKey: string): boolean => (this.state.sentCallKeys ?? []).includes(callKey);
  // A request that came from this member (their call key), waiting for me
  requestFromMember = (callKey: string) => this.state.requests.find(r => r.callKey === callKey);
  // Tells the main process which channel of the group I am in (chat: where messages go; voice: where the call is). It is said again before each
  // message and call, so it is right after the network was left and joined again too.
  useChannel = async (id: string, kind: 'text' | 'voice', ch: string): Promise<void> => { try { await p2pApi?.sgChannel?.(id, kind, ch); } catch { /* the group's own channel */ } };
  sendGroupMessage = async (id: string, text: string, re?: string): Promise<boolean> => {
    try {
      await this.useChannel(id, 'text', groups.textChannel(id));
      const sent = (await p2pApi?.sgSend(id, text, re)) === true;
      if (sent) void sounds.play('groupMessageSent');
      return sent;
    } catch { return false; }
  };
  // A poll in the chat on screen: end is the moment voting stops (UTC ms), or nothing
  sendGroupPoll = async (id: string, question: string, opts: string[], multi: boolean, hide: boolean, end?: number): Promise<boolean> => {
    try {
      await this.useChannel(id, 'text', groups.textChannel(id));
      const sent = (await p2pApi?.sgPoll(id, question, opts, multi, hide, end)) === true;
      if (sent) void sounds.play('groupMessageSent');
      return sent;
    } catch { return false; }
  };
  // My vote in a poll: the indexes of the answers picked (none takes it back)
  voteGroup = async (id: string, pollId: string, picks: number[]): Promise<boolean> => { try { return (await p2pApi?.sgVote(id, pollId, picks)) === true; } catch { return false; } };
  sendGroupImage = async (id: string, bytes: Uint8Array, text = '', re?: string): Promise<boolean> => { try { await this.useChannel(id, 'text', groups.textChannel(id)); return (await p2pApi?.sgSendImage(id, bytes, text, re)) === true; } catch { return false; } };
  groupImage = async (id: string, h: string): Promise<Uint8Array | null> => { try { return (await p2pApi?.sgImage(id, h)) ?? null; } catch { return null; } };
  editGroupMessage = async (id: string, msgId: string, text: string): Promise<boolean> => { try { return (await p2pApi?.sgEdit(id, msgId, text)) === true; } catch { return false; } };
  clearGroupMessages = async (id: string): Promise<boolean> => { try { return (await p2pApi?.sgClear(id)) === true; } catch { return false; } };
  deleteGroupMessage = async (id: string, msgId: string): Promise<boolean> => { try { return (await p2pApi?.sgDelete(id, msgId)) === true; } catch { return false; } };
  groupMessages = async (id: string) => { try { return (await p2pApi?.sgMessages(id)) ?? []; } catch { return []; } };
  // I am writing in this group (or stopped); only when the setting allows it
  groupTyping = (id: string, on: boolean): void => { if (store.settings.groupTyping === false && on) return; void p2pApi?.sgTyping?.(id, on)?.catch(() => {}); };
  readGroup = (id: string): void => { void p2pApi?.sgRead(id)?.catch(() => {}); };

  // Why the last group call ended, for a line in the window (gone when another call starts)
  get groupEndNote(): string {
    const e = this.state.groupEnd;
    return e && !this.state.group && !this.call ? endText(e.reason, e.name) : '';
  }

  // Muted or deafened by someone the group's roles allow to: the buttons show it, and nothing here can undo it
  get forcedMute(): boolean { const f = this.state.group?.forced; return !!f && (f.muted || f.deafened); }
  get forcedDeaf(): boolean { return !!this.state.group?.forced?.deafened; }

  setMuted(on: boolean): void {
    if (!on && this.forcedMute) return;
    this.muted = on;
    if (!on) this.deafened = false;
    this.pushMute();
  }
  setDeafened(on: boolean): void {
    if (!on && this.forcedDeaf) return;
    this.deafened = on;
    if (on) this.muted = true;
    this.pushMute();
  }
  private pushMute(): void {
    p2pApi?.setMute(this.muted, this.deafened);
    voice.refresh();
  }

  // ─── From the main process ─────────────────────────────────────────────────

  // What this device is as a relay (settings, metered, battery) goes to the main process, and what it spends on carrying the call for others
  // comes back: the swarm takes that off its own budget (relay-eligibility.ts)
  private async pushGroupDevice(): Promise<void> {
    try {
      await p2pApi?.groupDevice(groupFacts());
      setGroupLoad((await p2pApi?.groupLoad()) ?? 0);
    } catch { /* the node is gone: the call is over anyway */ }
  }

  // A group call: the microphone and speakers join it once it is active (the roster is verified), as for a one-to-one call
  private applyGroup(g: P2pState['group']): void {
    const live = g?.state === 'active' && !!p2pApi?.groupMusic;
    if (live !== this.musicOn) {
      this.musicOn = live;
      soundboard.setSend(live ? (frame, last, opus) => p2pApi?.groupMusic?.(frame, last, opus) : null);
      soundboard.setFxSend(live && !!p2pApi?.groupFx ? (frame, last, opus) => p2pApi?.groupFx?.(frame, last, opus) : null);
    }
    if (g?.state === 'active') voice.setGroupMembers(g.members.map(m => ({ id: m.id, key: m.key })));
    if (g?.state === 'active' && !this.groupJoined) {
      this.groupJoined = true;
      void this.pushGroupDevice();
      this.leaveServers();
      voice.joinCall(this.link).then(() => this.pushMute());
      clearInterval(this.engineGuard);
      let beats = 0;
      this.engineGuard = setInterval(() => {
        if (!this.groupJoined) return;
        if (++beats % 5 === 0) void this.pushGroupDevice();
        if (!voice.running && !voice.starting) {
          console.warn('[voice] the audio engine was not running during a group call: starting it again');
          void voice.joinCall(this.link).then(() => this.pushMute());
        }
      }, 2000);
      sounds.play('groupCallConnected');
      this.open = false;
    } else if (g?.state !== 'active' && this.groupJoined) {
      this.groupJoined = false;
      clearInterval(this.engineGuard);
      if (this.pushAfterCall) { this.pushAfterCall = false; void this.pushProfile(); }
      for (const k of [...this.loadAfterCall]) { this.loadAfterCall.delete(k); void this.loadProfile(k); }
      voice.leaveCall();
      setGroupLoad(0);
      this.muted = this.deafened = false;
      sounds.play('groupCallDisconnected');
    }
  }

  // People of saved groups coming online and going offline (the first state only records who is there, so opening the app is silent)
  private groupOnline: Set<string> | null = null;
  private watchGroupMembers(groups: P2pState['groups']): void {
    const now = new Set<string>();
    for (const g of groups ?? []) for (const m of g.members) if (m.online && !m.self) now.add(`${g.id}:${m.key}`);
    const before = this.groupOnline;
    this.groupOnline = now;
    if (!before) return;
    let came = false, went = false;
    for (const k of now) if (!before.has(k)) came = true;
    for (const k of before) if (!now.has(k)) went = true;
    if (came) sounds.play('groupConnected');
    else if (went) sounds.play('groupDisconnected');
  }

  // The group call I am in and its voice channel, as last seen (what the chat in the middle follows, see groups.followCall)
  private lastGroupCall = '';
  private apply(s: P2pState): void {
    this.state = s;
    const gc = s.group && s.group.groupId && s.group.state !== 'ringing' ? s.group : null;
    const gkey = gc ? `${gc.groupId}/${gc.channel ?? ''}` : '';
    if (gkey !== this.lastGroupCall) {
      const [was] = this.lastGroupCall.split('/');
      this.lastGroupCall = gkey;
      if (gc) groups.followCall(gc.groupId!, gc.channel ?? '');
      else if (was) groups.followCall(was, null);
    }
    // What was kept of each friend, once for each, and again whenever the main process says it changed
    for (const f of s.friends) if (f.status === 'friend' && !this.asked.has(f.key)) { this.asked.add(f.key); void this.loadProfile(f.key); }
    const c = s.call;
    const key = c ? `${c.key}:${c.dir}:${c.state}` : '';
    const changed = key !== this.lastCall;
    this.lastCall = key;

    // The microphone and speakers join the call while it is active, and leave when it ends
    if (c?.state === 'active' && !this.joined) {
      this.joined = true;
      // The call is on, whoever answered it and from wherever (this side or theirs): both leave every server first, so a server
      // can not hold the microphone and speakers the call needs
      this.leaveServers();
      voice.joinCall(this.link).then(() => this.pushMute());
      // The call is active but the audio engine is not running (it was stopped by something, or never came up): it starts again.
      // Nothing else would: the call looks fine and is silent.
      clearInterval(this.engineGuard);
      this.engineGuard = setInterval(() => {
        if (!this.joined) return;
        if (!voice.running && !voice.starting) {
          console.warn('[voice] the audio engine was not running during a call: starting it again');
          void voice.joinCall(this.link).then(() => this.pushMute());
        }
      }, 2000);
      if (changed) sounds.play('callConnected');
      // The call is on: the Friends window has done its job
      this.open = false;
    } else if (c?.state !== 'active' && this.joined) {
      this.joined = false;
      clearInterval(this.engineGuard);
      if (this.pushAfterCall) { this.pushAfterCall = false; void this.pushProfile(); }
      for (const k of [...this.loadAfterCall]) { this.loadAfterCall.delete(k); void this.loadProfile(k); }
      voice.leaveCall();
      this.muted = this.deafened = false;
      sounds.play('callDisconnected');
    }

    this.applyGroup(s.group);
    this.watchGroupMembers(s.groups);
    // Muted or deafened for me by a member the roles allow: my own buttons follow, so the microphone stops here too
    const f = s.group?.forced;
    if (f && ((f.muted || f.deafened) && !this.muted || f.deafened && !this.deafened)) { this.muted = true; if (f.deafened) this.deafened = true; voice.refresh(); }

    // A ringing call, or an invitation to a group call, rings until it is answered or gone
    const friendRing = c?.dir === 'in' && c.state === 'ringing';
    const ringing = friendRing || (s.group?.role === 'member' && s.group.state === 'ringing');
    if (ringing && !this.ring) {
      // The kind is read at every ring: a friend's call and a group invitation have their own sounds
      const ringKind = () => (this.state.call?.dir === 'in' && this.state.call.state === 'ringing' ? 'ringFriend' : 'ringGroup') as 'ringFriend' | 'ringGroup';
      sounds.play(ringKind());
      this.ring = setInterval(() => sounds.play(ringKind()), 2200);
    } else if (!ringing && this.ring) {
      clearInterval(this.ring);
      this.ring = null;
    }
  }
}

export const p2p = new P2pStore();
