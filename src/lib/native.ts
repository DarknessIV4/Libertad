import type { Transport, ServerCertInfo, CertDetails, UdpChannel } from '../core/transport.ts';
import type { MediaInfo } from '../core/transcode.ts';
import type { TorrentInfo, TorrentPlay, TorrentStats } from '../core/torrent-meta.ts';
import type { FoundEpisodes } from '../core/episodes.ts';
import type { FoundTorrent, TitleResult } from '../core/search.ts';
import type { YoutubeResult } from '../core/youtube-search.ts';
import type { EmbeddedBatch, EmbeddedTrack } from '../core/mkv.ts';
import type { Cue, SubtitleOption } from '../core/subtitles.ts';
import type { P2pState, FriendProfileData, BundleResult, GroupsResult, P2pGroupMessage, P2pGroupFileEvent } from '../core/p2p-wire.ts';
import type { DevicesState, DeviceView, DeviceInfo } from '../core/devices-wire.ts';
import { androidPlatform, androidTorrent, androidTransport, androidP2p, androidDeveloper } from './native-android.ts';

// What an IPC call to the desktop app's main process rejects with: "Error invoking remote method 'x': Error: the sentence"
export const torrentError = (e: unknown): string =>
  String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']*': (Error: )?/, '') || 'Something went wrong';

export type YoutubeAccountState = { signedIn: boolean; noHistory: boolean };
export type OpensubtitlesState = { signedIn: boolean; username: string };

export interface PlatformApi {
  platformInfo(): Promise<{ os: string; osVersion: string }>;
  // Android only: this device's own network addresses, for streams on the local network
  localAddresses?(): Promise<string[]>;
  // Android only: YouTube search (the desktop app has it as youtube.search)
  youtubeSearch?(query: string): Promise<YoutubeResult[]>;
  describeCerts(ders: Uint8Array[]): Promise<CertDetails[]>;
  // People on a server without connecting (UDP ping)
  pingServer(host: string, port: number): Promise<PingResult | null>;
  publicServers(url: string): Promise<PublicServer[]>;
  // Linked devices (Settings > Devices): your other devices, linked by scanning a QR code, kept connected over HyperDHT while both run.
  // The sync itself is done by the pages over WebRTC (lib/devices.svelte.ts); this carries the list, who is online, and the setup lines.
  devices: {
    state(): Promise<DevicesState>;
    // Joins the network when there is a linked device (does nothing without one)
    start(): Promise<DevicesState>;
    // Links the other device (from a QR pairing); the identity it was linked for is given by its certificate fingerprint
    add(info: DeviceInfo, fingerprint: string): Promise<DeviceView>;
    // Unlinks; the other device is told, and unlinks this one too when it is on
    remove(key: string): Promise<void>;
    // This device's own name
    rename(name: string): Promise<void>;
    // A line of JSON for the page of a linked device; false when it is not connected
    send(key: string, line: string): Promise<boolean>;
    onState(fn: (state: DevicesState) => void): () => void;
    onLine(fn: (key: string, line: string) => void): () => void;
  };
  identities: {
    list(): Promise<{ identities: IdentitySummary[]; setupDone: boolean }>;
    create(name: string, email: string): Promise<IdentitySummary>;
    importP12(bytes: Uint8Array, password: string, name: string): Promise<IdentitySummary>;
    findMumble(): Promise<{ name: string } | null>;
    importMumble(name: string): Promise<IdentitySummary>;
    // Where the backup was saved, or null when cancelled
    exportP12(id: string, password: string): Promise<string | null>;
    // The text of the QR code that hands an identity (certificate and private key) to another device, and its other end
    exportShare(id: string): Promise<string>;
    importShare(text: string): Promise<IdentitySummary>;
    setDefault(id: string): Promise<void>;
    rename(id: string, name: string): Promise<void>;
    remove(id: string): Promise<void>;
    finishSetup(): Promise<void>;
    // Handing friends and pictures to another device over WebRTC (ui/IdentityQr, ui/IdentityWizard). The DHT carries only the setup
    // messages (lines of JSON) between the two devices; the data goes over WebRTC. pairOpen gives the text of code 5 (desktop),
    // pairJoin reads it (phone). A line of null means the link closed.
    pairOpen(): Promise<string>;
    pairJoin(code: string): Promise<void>;
    pairSend(line: string): Promise<void>;
    pairClose(): Promise<void>;
    onPairLine(fn: (line: string | null) => void): () => void;
    // The friends of an identity (and, with withCards, their avatars and profile cards) as text; and adding such text to an identity.
    // importBundle answers with what it did: friends added, pictures saved, and the pictures it could not use (with the reason).
    // withRemoved: also say which friends were removed (a sync between the person's own devices passes removals on)
    exportBundle(id: string, withCards: boolean, withRemoved?: boolean): Promise<string>;
    importBundle(id: string, bundle: string): Promise<BundleResult>;
    // The saved groups of the identity (name, secret, people, roles; no messages) for another of the person's devices, and what came from one.
    // withRemoved: also say which groups were removed (a sync passes removals on)
    exportGroups(id: string, withRemoved?: boolean): Promise<string>;
    importGroups(id: string, text: string): Promise<GroupsResult>;
  };
}

// resumed: a download that was stopped earlier is carried on into the same file; these pieces are on disk and checked, with their digests (32 bytes each, same order)
export type FileBegin = { ok: true; resumed?: { have: number[]; digests: Uint8Array } } | { ok: false; reason: 'canceled' | 'space' | 'toolarge' | 'error'; free?: number };
export type FileExport = { ok: true; path: string } | { ok: false; reason: 'canceled' | 'space' | 'toolarge' | 'error'; free?: number };

// Friends and calls over HyperDHT, with no Mumble server. The key pair comes from the default identity. The desktop app has it from
// the main process, the Android app from the Node backend (mobile/nodejs/src/p2p.ts); the page can not tell them apart.
export interface P2pApi {
  // Who I am (the friend code to share) without joining the network
  state(): Promise<P2pState>;
  // Joins the network: friends see me online and can call me
  start(): Promise<P2pState>;
  stop(): Promise<P2pState>;
  // Rejects with a sentence when the code is not a friend code
  addFriend(code: string, name: string): Promise<void>;
  acceptRequest(key: string): Promise<void>;
  // Also blocks that key
  declineRequest(key: string): Promise<void>;
  removeFriend(key: string): Promise<void>;
  renameFriend(key: string, name: string): Promise<void>;
  setAcceptRequests(on: boolean): Promise<void>;
  // Friend requests through a Mumble server (see core/p2p-wire.ts): a request of mine was sent, one arrived, or the
  // answer to mine arrived. The person is told by certificate hash; a result of 'none' means it was ignored.
  serverSent(hash: string, nonce: string): Promise<string>;
  serverRequest(code: string, name: string, hash: string, nonce: string): Promise<string>;
  serverAnswer(code: string, name: string, hash: string): Promise<string>;
  call(key: string): Promise<boolean>;
  accept(): Promise<boolean>;
  decline(): Promise<void>;
  hangUp(): Promise<void>;
  // A message in the call in progress (kept only until the call ends); false when it could not be sent
  sendChat(text: string): Promise<boolean>;
  // Group calls (electron/group-core.ts). Their state is P2pState.group. groupStart: invites these friends, who have to be online
  // (false when nobody could be invited or a call is on); groupInvite: more friends into the call I started (how many were invited);
  // groupLeave: a member leaves, and for the admin it ends the call; groupKick: the admin removes a member by their number.
  groupStart(friendKeys: string[], name?: string): Promise<boolean>;
  groupInvite(friendKeys: string[]): Promise<number>;
  groupAccept(): Promise<boolean>;
  groupDecline(): Promise<void>;
  groupLeave(): Promise<void>;
  groupEnd(): Promise<boolean>;
  groupKick(id: number): Promise<boolean>;
  // Saved groups (electron/group-hub.ts; P2pState.groups). A group is kept like a Mumble server: its secret is held by everyone in it, and
  // any of them can start a call in it, join one that is on late, or ring another member who is not their friend.
  //   sgCreate: makes a group and, when friends are given, starts a call in it that rings them; answers its id ('' when it could not be made)
  //   sgForget: leaves the group on this computer (the others keep it); sgRename: renames it here
  //   sgCall: starts a call in the group and rings the members who are online, or joins the call that is on; sgJoin: joins the call that is on
  //   sgInvite: rings these members (call keys) and friends (friend codes) into the group's call, starting it when none is on; how many were rung
  //   sgSend / sgMessages / sgRead: the group's messages (kept here; sgRead marks them seen)
  sgCreate(name: string, friendKeys: string[]): Promise<string>;
  sgForget(id: string): Promise<void>;
  // Message history (Settings > Groups): kept on disk up to a number per group (0 = no limit), or, off, for this session only
  sgHistory(keep: boolean, limit: number): Promise<void>;
  // Share history with others (Settings > Groups): on or off, and whether messages and pictures are compared, sent and taken
  sgShare(on: boolean, messages: boolean, images: boolean): Promise<void>;
  // A picture with a few words (a message of its own); and the bytes of a picture of a message, null when they are not here yet
  sgSendImage(id: string, bytes: Uint8Array, text: string, re?: string): Promise<boolean>;
  // A poll in a group (the question, 2 to 12 answers, more than one may be picked, who picked what is hidden, and when voting ends in UTC ms, or nothing),
  // and my vote in one (the indexes of the answers picked; none takes the vote back; a new vote replaces the old)
  sgPoll(id: string, question: string, opts: string[], multi: boolean, hide: boolean, end?: number): Promise<boolean>;
  sgVote(id: string, pollId: string, picks: number[]): Promise<boolean>;
  sgImage(id: string, h: string): Promise<Uint8Array | null>;
  // Files of any kind in a group (electron/group-hub.ts). A file is handed over in pieces: sgFileBegin, sgFilePiece (in order), sgFileEnd sends it as a
  // message (with a few words and a reply, as a picture is). sgFileGet asks the others for a file a message names (it goes on from what is here);
  // onSgFile tells how it is coming. sgFileSave asks where to put it and copies it there (desktop; null when not saved), sgFileRead gives a piece
  // of it (what the phone saves from, and what a small picture is shown from).
  sgFileBegin(id: string, name: string, size: number, mime: string): Promise<string | null>;
  sgFilePiece(up: string, offset: number, bytes: Uint8Array): Promise<boolean>;
  // Desktop only: the main process reads the picked file itself (null: this File has no path, send it in pieces); sgFileProgress: bytes in so far
  sgFileLoad?(up: string, file: File): Promise<boolean | null>;
  sgFileProgress?(up: string): Promise<number>;
  sgFileEnd(up: string, text: string, re?: string): Promise<boolean>;
  sgFileAbort(up: string): Promise<void>;
  sgFileGet(id: string, h: string): Promise<boolean>;
  sgFileCancel(id: string, h: string): Promise<boolean>;
  sgFileRead(id: string, h: string, off: number, len: number): Promise<Uint8Array | null>;
  sgFileSave(id: string, h: string): Promise<string | null>;
  sgFileReveal(id: string, h: string): Promise<boolean>;
  onSgFile(fn: (e: P2pGroupFileEvent) => void): () => void;
  sgRename(id: string, name: string): Promise<void>;
  // ring: false starts the call with only me in it and rings nobody (default true)
  sgCall(id: string, ring?: boolean): Promise<boolean>;
  sgJoin(id: string): Promise<boolean>;
  sgInvite(id: string, who: { members?: string[]; friends?: string[] }): Promise<number>;
  // Add friend, from a member of the group who is not a friend (their call key): my friend code goes to them over the group's link, and theirs is
  // not learned until they accept. Both online. Answers what to tell the person, '' when it was sent.
  sgFriendRequest(id: string, callKey: string): Promise<string>;
  // Roles of a group (src/core/group-roles.ts): sgRoles makes a change to them ({ t: 'owner' | 'role' | 'delRole' | 'assign' | 'kick' | 'ban' | 'unban' | 'channelRules', ... }, see
  // GroupHub.rolesAct); sgMod sends a command to a person in the call ('mute' | 'unmute' | 'deafen' | 'undeafen' | 'kickCall'). Both answer what to tell the person, '' when done.
  // The channel the page is in: a chat channel ('text': where my messages go) or a voice channel ('voice': where the call I start or join is); '' is the group's own Chat or Call
  sgChannel(id: string, kind: 'text' | 'voice', ch: string): Promise<boolean>;
  sgRoles(id: string, act: Record<string, unknown>): Promise<string>;
  sgMod(id: string, member: string, op: string): Promise<string>;
  // re: the id of the message this one answers (a reply)
  sgSend(id: string, text: string, re?: string): Promise<boolean>;
  // Edits a message of mine (the new text goes to the others) / deletes one on this computer only (a deletion tag stays so it is not shared back); true when done
  sgEdit(id: string, msgId: string, text: string): Promise<boolean>;
  sgDelete(id: string, msgId: string): Promise<boolean>;
  // Clears the chat of a group on this computer (every message, whoever wrote it; nothing is sent to the others); true when done
  sgClear(id: string): Promise<boolean>;
  sgMessages(id: string): Promise<P2pGroupMessage[]>;
  sgRead(id: string): Promise<void>;
  // I am writing in this group (true) or stopped (false); the members linked with me are told. onSgTyping: who is writing now (call keys, in the order they started)
  sgTyping(id: string, on: boolean): Promise<boolean>;
  onSgTyping(fn: (id: string, keys: string[]) => void): () => void;
  onSgChat(fn: (id: string, m: P2pGroupMessage) => void): () => void;
  // What this device is and allows as a relay for the call (relayForOthers, relayMaxUploadKbps, metered, batteryPct, charging); sent when a
  // call starts and every 10 s while it runs, so the election always has current facts
  groupDevice(facts: { relayForOthers: boolean; relayMaxUploadKbps: number; metered: boolean; batteryPct: number; charging: boolean }): Promise<void>;
  // What this device spends on carrying a group call for others now, kbit/s (0 when it relays nothing); the swarm budgets the rest
  groupLoad(): Promise<number>;
  // The DHT bootstrap nodes of Settings, Advanced, as typed (host:port, any separator); empty means the public ones. A node that is
  // running keeps its list: true means it was running and has to be started again for the new list to count
  setBootstrap(text: string): Promise<boolean>;
  // The network under the app changed (went offline and back, or switched): the node announces itself again and friends who are away are tried at once
  networkChanged(): Promise<void>;
  // My profile for friends (text, colors, and pictures as bytes with their type); a friend's profile as kept here;
  // and a ping that one of them changed (the key of the friend)
  setProfile(profile: { text: string; slots: Record<string, unknown> }): Promise<void>;
  // Only my description, sent to friends at once even during a call
  setProfileText(text: string): Promise<void>;
  // The largest picture of a friend that is fetched and shown, in bytes (the limit in Settings); 0: none
  setPictureLimit(bytes: number): Promise<void>;
  profile(key: string): Promise<FriendProfileData | null>;
  onProfile(fn: (key: string) => void): () => void;
  setMute(muted: boolean, deafened: boolean): void;
  sendAudio(frame: number, last: boolean, opus: Uint8Array): void;
  // Group calls: one Opus packet of my voice (level: my input level in dBFS), and one of a member's (by their number in the roster)
  groupAudio(frame: number, last: boolean, level: number, opus: Uint8Array): void;
  // music: the packet is the member's music (the soundboard), a stream of its own beside their voice
  // fx: the packet is a sound effect the member plays (the soundboard's Effects), a stream of its own beside their voice and their music
  onGroupAudio(fn: (id: number, frame: number, last: boolean, opus: Uint8Array, music?: boolean, fx?: boolean) => void): () => void;
  // My music in a group call, sent whatever my mute and deafen are, and the name of the song ('' for none). Desktop only.
  groupMusic?(frame: number, last: boolean, opus: Uint8Array): void;
  // A sound effect I play in a group call: a stream of its own, no name of it is told to the call
  groupFx?(frame: number, last: boolean, opus: Uint8Array): void;
  setGroupMusic?(name: string): void;
  // Setup messages for what is shared in the call (core/p2p-wire.ts SIGNAL_CHANNEL); false when no call is active
  sendSignal(channel: number, packet: Uint8Array): Promise<boolean>;
  onSignal(fn: (key: string, channel: number, packet: Uint8Array) => void): () => void;
  // The same in a group call: to one member, and from one, by their number in the call's roster
  sendGroupSignal(to: number, channel: number, packet: Uint8Array): Promise<boolean>;
  onGroupSignal(fn: (id: number, channel: number, packet: Uint8Array) => void): () => void;
  onState(fn: (state: P2pState) => void): () => void;
  onAudio(fn: (key: string, frame: number, last: boolean, opus: Uint8Array) => void): () => void;
}

export interface DeveloperLive {
  processes: { type: string; name: string; pid: number; cpu: number; memMB: number }[];
  main: { rss: number; heapUsed: number; heapTotal: number };
  memTotal: number; memFree: number; uptime: number; appUptime: number; load: number[];
}
// What the computer is doing while a screen sharing or video test runs (electron/dev-sampler.ts)
export interface BenchGpu {
  name: string; vendor: 'nvidia' | 'amd' | 'other';
  util: number | null; enc: number | null; dec: number | null;
  vramUsedMB: number | null; vramTotalMB: number | null; powerW: number | null; tempC: number | null;
}
export interface BenchSample {
  sysCpu: number; cores: number;
  procs: { type: string; name: string; pid: number; cpu: number; memMB: number }[];
  gpus: BenchGpu[];
  note: string;
}
export interface DeveloperActivity {
  torrents: { started: boolean; port: number; torrents: { name: string; peers: number; down: number; up: number; ready: boolean }[]; transcodeJobs: number } | null;
  audioRestarts: number; uncaught: number; verbose: boolean; windows: number;
}
export interface DeveloperEnvironment {
  permissions: Record<string, string>;
  autostart: { enabled: boolean; path: string };
  session: { type: string; waylandDisplay: string; display: string; ozone: string; portals: string[]; portalRunning: boolean };
  pipewire: { available: boolean; virtualMic: boolean } | null;
  windowsAudio: { build: number; perAppCapture: boolean } | null;
  env: { libva: string; xdg: (readonly [string, string])[]; proxy: (readonly [string, string])[]; resolvedProxy: string };
  appImage: { file: string; mountedAt: string; extractAndRun: boolean; fuseDevice: boolean; fusermount: boolean } | null;
}
export interface DeveloperReport {
  app: { name: string; version: string; electron: string; chrome: string; node: string; v8: string; packaged: boolean; appImage: string; locale: string; execPath: string; userData: string; logFile: string; logBytes: number };
  device: { hostname: string; model: string; os: string; kernel: string; arch: string; cpu: string; cores: number; cpuMhz: number; session: string; desktop: string };
  displays: { label: string; width: number; height: number; scale: number; hz: number; depth: number; primary: boolean; internal: boolean }[];
  graphics: {
    hardwareAcceleration: boolean; hardwareAccelerationSaved: boolean; gpuSetting: string; gpuReverted: string;
    gpus: { id: string; label: string; kind: string }[];
    devices: { active: boolean; vendor: string; device: string; driver: string }[];
    features: Record<string, string>;
    vaapi: { installed: boolean; driver: string; profiles: { profile: string; decode: boolean; encode: boolean }[]; error?: string } | null;
    libvaDriver: string; ozone: string;
  };
  system: Record<string, unknown>;
  live: DeveloperLive;
}

// The desktop app's preload API
interface NativeApi extends PlatformApi {
  p2p: P2pApi;
  // Other people's profile backgrounds and pictures in the app's data folder (user-profiles/<name>/<file>); bytes null deletes
  profiles: {
    read(name: string, file: 'meta.json' | 'banner' | 'card' | 'profile' | 'avatar'): Promise<Uint8Array | null>;
    write(name: string, file: 'meta.json' | 'banner' | 'card' | 'profile' | 'avatar', bytes: Uint8Array | null): Promise<boolean>;
  };
  files: {
    // Asks where to save (a Save dialog) and creates the file there; nothing is fetched before this says ok
    // pieceBytes turns on the journal: what is safely on disk is kept, and begin() picks it up again after a restart
    begin(id: string, name: string, size: number, hash: string, pieceBytes?: number): Promise<FileBegin>;
    // These pieces have been written in full (digests: 32 bytes each, same order): sync the file, then record them
    checkpoint(id: string, pieces: number[], digests: Uint8Array): Promise<boolean>;
    // Stops writing but keeps the partial file and its journal, so the download can be picked up again
    suspend(id: string): Promise<boolean>;
    // Reads the pieces found on disk after a restart once more; the ones that are no longer as recorded (to be fetched again)
    verify(id: string): Promise<number[]>;
    write(id: string, offset: number, bytes: Uint8Array): Promise<boolean>;
    // Puts the finished file in place and returns its path
    finish(id: string): Promise<string>;
    // Drops an unfinished download and any cached copy; never a file the person saved
    remove(id: string): Promise<boolean>;
    where(id: string, hash: string): Promise<{ kind: 'saved'; path: string } | { kind: 'cache' } | null>;
    reveal(id: string): Promise<boolean>;
    // Moves a file an older version cached out to a place the person picks
    export(id: string, name: string, hash: string): Promise<FileExport>;
    // Asks where to save a picture and writes it; the path, or null when cancelled
    saveFrame(name: string, bytes: Uint8Array): Promise<string | null>;
  };
  // The soundboard's playlist: music on this computer (desktop only; see electron/soundboard.ts)
  soundboard: SoundboardApi;
  // The soundboard's effects, kept in the app's own data (desktop; see electron/soundboard.ts)
  effects: EffectsApi;
  // Torrent Together (desktop only). Errors come back as rejections with a sentence a person can read, see torrentError.
  torrent: {
    // A magnet link, a bare info hash or the address of a .torrent file; resolves once the file list is known
    inspect(input: string): Promise<TorrentInfo>;
    // Asks for a .torrent file on this computer; null when cancelled
    openFile(): Promise<TorrentInfo | null>;
    // Starts downloading the file and returns the local address to play it from
    play(meta: { magnet: string; fileIdx: number; fileName?: string; size?: number }): Promise<TorrentPlay>;
    // What the file holds, and where its converted form (H.264 + AAC, HLS) is served from. `info` is null when ffmpeg is
    // missing or the file can not be read; `hls` ends with a slash: add "<voice>/index.m3u8".
    probe(infoHash: string, fileIdx: number): Promise<{ info: MediaInfo | null; hls: string | null }>;
    stats(infoHash: string, fileIdx: number): Promise<TorrentStats>;
    // Stops downloading and forgets the files
    stop(infoHash: string): Promise<void>;
    // `query`: a title or an IMDb id typed by the person, when the file's own name finds nothing
    subtitles(infoHash: string, fileIdx: number, query?: string): Promise<SubtitleOption[]>;
    subtitleFile(url: string, lang: string): Promise<Cue[]>;
    // The `count` episodes after the one the file is, looked up online in the same release (group and resolution) when possible
    findEpisodes(filename: string, count: number, providers: string[]): Promise<FoundEpisodes>;
    // The straight-through number of the episode a file is (52 for "Black Clover S02E01"); null when it cannot be told
    absoluteEpisode(filename: string): Promise<number | null>;
    // Films, series and anime matching a title typed by the person
    searchTitles(query: string): Promise<TitleResult[]>;
    // The torrents the given torrent providers (Settings > Add-Ons) have for a film, or for one episode of a series (season and episode are ignored for a film)
    searchTorrents(title: Pick<TitleResult, 'source' | 'id' | 'type'>, season: number, episode: number, providers: string[]): Promise<FoundTorrent[]>;
    // The text subtitle tracks inside the video file (a Matroska file; none for any other kind)
    embeddedTracks(infoHash: string, fileIdx: number): Promise<EmbeddedTrack[]>;
    // Reads the file for the cues of those tracks, starting at `startMs`; they arrive through onEmbeddedCues
    embeddedScan(infoHash: string, fileIdx: number, startMs: number): Promise<void>;
    embeddedStop(infoHash: string, fileIdx: number): Promise<void>;
    onEmbeddedCues(fn: (batch: EmbeddedBatch) => void): () => void;
  };
  updateTray(state: { icon: string; tooltip: string; connected: boolean; server: string; muted: boolean; deafened: boolean; mode: string }): void;
  onTrayAction(fn: (action: string) => void): void;
  // The window is hidden or minimized (true) or back (false); the page then draws and fetches nothing but what the connection needs
  setBusy(busy: boolean): void;
  onHidden(fn: (hidden: boolean) => void): () => void;
  reportHidden(hidden: boolean, stats?: Record<string, number>): void;
  // Chromium's audio service died and came back: the audio streams of the page have to be built again
  onAudioServiceGone?(fn: () => void): () => void;
  // Settings Chromium reads at start-up; changes apply after a restart
  system: {
    get(): Promise<{ hardwareAcceleration: boolean; gpu: string; gpuReverted?: string; gpus: { id: string; label: string; kind: 'integrated' | 'discrete' }[]; autoUpdate: boolean; throttleWhenHidden: boolean; launchOnStartup: boolean; platform: string; displayServer: { choice: 'x11' | 'wayland'; running: 'x11' | 'wayland' } | null }>;
    setAutoUpdate(on: boolean): Promise<void>;
    // Takes effect at once, no restart
    setThrottleWhenHidden(on: boolean): Promise<void>;
    // Linux on a Wayland desktop: run as an X11 window (through XWayland) or a native Wayland one; applies after a restart
    setDisplayServer(which: 'x11' | 'wayland'): Promise<void>;
    setHardwareAcceleration(on: boolean): Promise<void>;
    // Which graphics chip does the work when the computer has two ('auto' leaves it to Chromium); applies after a restart
    setGpu(id: string): Promise<void>;
    // Starts Libertad when you sign in to the computer (takes effect at once, no restart)
    setLaunchOnStartup(on: boolean): Promise<void>;
    relaunch(): Promise<void>;
    // Closes the app for good (not just to the tray)
    quit(): Promise<void>;
  };
  // Settings > Developer (see electron/developer.ts)
  developer: {
    report(): Promise<DeveloperReport>;
    // Only the numbers that move (processes, memory), cheap enough to ask for every couple of seconds
    live(): Promise<DeveloperLive>;
    // Asks where to save the app's log files as one text file; the path, or null when cancelled
    saveLogs(): Promise<string | null>;
    openLogFolder(): Promise<void>;
    openDataFolder(): Promise<void>;
    openDevTools(): Promise<void>;
    reload(): Promise<void>;
    storage(): Promise<{ dir: string; total: number; buckets: Record<string, number>; free: number; disk: number }>;
    environment(): Promise<DeveloperEnvironment>;
    ffmpeg(): Promise<{ ffmpeg: string; ffprobe: string; version: string; hardware: string }[]>;
    activity(): Promise<DeveloperActivity>;
    crashes(): Promise<{ list: { line: string; gpu: boolean }[]; gpuRestarts: number }>;
    logTail(lines: number): Promise<string[]>;
    setVerbose(on: boolean): Promise<boolean>;
    saveText(name: string, text: string): Promise<string | null>;
    test(kind: 'notification' | 'errorDialog' | 'gpuFailure' | 'gc'): Promise<string>;
    fileTest(file: File, limit: number): Promise<FileBenchResult | null>;
    fileTestStage(): Promise<string>;
    // System CPU, this app's processes and the graphics chips right now (screen sharing and video tests)
    benchSample(): Promise<BenchSample>;
    linkStats(): Promise<GroupLinkStat[]>;
    dhtInfo(): Promise<{ running: boolean; bootstrapped: boolean; host: string; port: number; firewalled: boolean; randomized: boolean; online: number; friends: number; nodes?: number }>;
  };
  // The firewall for the friend network's UDP port (electron/firewall.ts)
  net: {
    firewallInfo(): Promise<{ supported: boolean; platform: string; port: number; done: boolean }>;
    firewallFix(): Promise<'ok' | 'cancelled' | 'failed' | 'unsupported'>;
    // Every port the app uses, with whether it works (electron/firewall.ts, Settings > Developer > Network Ports)
    ports(): Promise<import('../core/firewall-plan.ts').PortRow[]>;
    setPort(id: string, port: string): Promise<{ ok: boolean; error?: string; firewall?: 'ok' | 'cancelled' | 'failed' | 'unsupported'; port?: number }>;
    grantPorts(ids: string[]): Promise<'ok' | 'cancelled' | 'failed' | 'unsupported'>;
    // Linux with ufw: asks for the password once and reads ufw as root, so the statuses are real
    checkAccess(): Promise<{ result: 'read' | 'cancelled' | 'failed' | 'unsupported' | 'ok'; rules: number }>;
    onChanged(cb: () => void): () => void;
  };
  // Updates from the latest release of the updates provider (Settings > Add-Ons; GitHub by default): AppImage replaces itself, the Windows installer is opened
  update: {
    // The updates provider link; the main process keeps it for the check at start-up, which runs before the page is there
    setSource(link: string): Promise<void>;
    check(): Promise<{ available: boolean; current: string; latest: string; kind: 'appimage' | 'windows' | 'manual'; page: string; size: number; name?: string; body?: string }>;
    // The title and description of the release of the version in use (null: not found or not reachable)
    notes(): Promise<{ version: string; name: string; body: string; page: string } | null>;
    install(): Promise<void>;
    // The releases older than the one in use (GitHub only), for Settings > System > Downgrade; installVersion fetches one of them by its tag
    releases(): Promise<{ current: string; releases: { tag: string; version: string; name: string; body: string; date: string; prerelease: boolean; page: string; size: number; kind: 'appimage' | 'windows' | 'manual' }[] }>;
    installVersion(tag: string): Promise<void>;
    onProgress(fn: (done: number, total: number) => void): () => void;
    // The start-up check found an update (the same info as check)
    onAvailable(fn: (info: { available: boolean; current: string; latest: string; kind: 'appimage' | 'windows' | 'manual'; page: string; size: number; name?: string; body?: string }) => void): () => void;
  };
  // The title bar the page draws itself where `custom` is true (Linux and Windows); the buttons act on the window
  titleBar: {
    custom: boolean;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    state(): Promise<{ maximized: boolean; fullscreen: boolean }>;
    onState(fn: (s: { maximized: boolean; fullscreen: boolean }) => void): () => void;
  };
  // Keyboard shortcuts that work while the app is in the background; resolves to the ids the system refused
  shortcuts: {
    setGlobal(list: { id: string; accelerator: string }[]): Promise<{ failed: string[]; wayland: boolean }>;
  };
  setFullScreen(fullscreen: boolean): Promise<void>;
  isFullScreen(): Promise<boolean>;
  // Full screen of one pop-out window (by the name it was opened with); omit `fullscreen` to toggle. Resolves to the state asked for.
  // The OpenSubtitles.com login (see electron/opensubtitles-account.ts); the answers never hold the password
  opensubtitles: {
    account(): Promise<OpensubtitlesState>;
    // Checked with the API, kept only when it accepts the login
    save(c: { apiKey: string; username: string; password: string }): Promise<OpensubtitlesState & { error?: string }>;
    paste(text: string): Promise<OpensubtitlesState & { error?: string }>;
    openSite(which: 'login' | 'consumers'): Promise<void>;
    // The in-app window; resolves when it closes, with the API keys it found on the site's page (maybe none)
    window(): Promise<{ keys: string[] }>;
    signOut(): Promise<OpensubtitlesState>;
  };
  // The YouTube account of the embedded player (see electron/youtube-account.ts)
  youtube: {
    // Videos matching a title typed by the person
    search(query: string): Promise<YoutubeResult[]>;
    // The audio of a video as a file's bytes and its extension (webm, m4a...), to play in the soundboard (see electron/youtube-audio.ts). It is kept in
    // the app's data under the video's title (`path`: where; empty when it could not be kept) and read from there when asked for again.
    audio(id: string, title?: string): Promise<{ bytes: Uint8Array; ext: string; path: string }>;
    // How far a video's audio being fetched is (0 to 100)
    onAudioProgress(fn: (id: string, pct: number) => void): () => void;
    // The size of that music and its limit (MB); past the limit, when on, the oldest downloads are deleted
    storage(): Promise<{ bytes: number; count: number; on: boolean; mb: number }>;
    setLimit(on: boolean, mb: number): Promise<{ bytes: number; count: number; on: boolean; mb: number }>;
    // The music kept in the app's data: the tracks (the playlist's Youtube section), deleting one, and showing the folder in the file manager
    library: {
      list(): Promise<{ path: string; name: string; id: string }[]>;
      remove(file: string): Promise<void>;
      openFolder(): Promise<string>;
    };
    // yt-dlp, which fetches that audio: the app's own copy (in its data folder), one the system has, or none
    ytdlp: {
      status(): Promise<{ state: 'missing' | 'app' | 'system'; version: string }>;
      download(): Promise<{ state: 'missing' | 'app' | 'system'; version: string }>;
      // Replaces the app's own copy when a newer release is out
      check(): Promise<{ status: { state: 'missing' | 'app' | 'system'; version: string }; result: 'current' | 'updated' | 'unavailable'; latest: string }>;
      // Deletes the app's own copy (the music it downloaded stays); the status after: a copy on the system, or none
      remove(): Promise<{ state: 'missing' | 'app' | 'system'; version: string }>;
      onProgress(fn: (pct: number) => void): () => void;
    };
    account(): Promise<YoutubeAccountState>;
    // The app's own sign-in window (asks like Firefox; Google may still refuse); resolves when it closes
    signIn(): Promise<YoutubeAccountState>;
    // Opens the default browser; resolves when the companion extension has delivered the sign-in, or it was cancelled
    browserSignIn(): Promise<YoutubeAccountState & { error?: string }>;
    browserCancel(): Promise<void>;
    // The folder holding the browser extension (written on demand); the second also opens it in the file manager
    companionFolder(): Promise<string>;
    openCompanionFolder(): Promise<string>;
    // Cookie text copied from the browser: a "Cookie:" header, a Cookie-Editor JSON export, cookies.txt or table rows
    importCookies(text: string): Promise<YoutubeAccountState & { imported?: number; error?: string }>;
    signOut(): Promise<YoutubeAccountState>;
    setNoHistory(on: boolean): Promise<YoutubeAccountState>;
  };
  setPopoutFullScreen(name: string, fullscreen?: boolean): Promise<boolean>;
  isPopoutFullScreen(name: string): Promise<boolean>;
  // Puts the pop-out window with that name at a place on the screen (its top left corner)
  movePopout(name: string, x: number, y: number): void;
  // Gives the pop-out window a new size, keeping one edge in place ('right' = the left edge stays and it grows rightward, 'left' = the
  // right edge stays; 'auto' = rightward unless the screen has no room). Resolves to the side it used.
  resizePopout(name: string, width: number, height: number, side: 'auto' | 'left' | 'right'): Promise<'left' | 'right'>;
  // The pop-out windows follow the system's cursor (by the place on each that is held) until endPopoutFollow
  followPopouts(items: { name: string; dx: number; dy: number }[]): void;
  // Resolves to whether the cursor is over the app's own window (the drag was let go on it)
  endPopoutFollow(): Promise<boolean>;
  // Whether the pop-out window with that name was moved since last asked, and the cursor is now over the app's own window
  popoutDropCheck(name: string): Promise<boolean>;
  // Where the pointer is in the page: the main process matches it with the cursor to know where the app's window is on the screen
  appPointer(x: number, y: number): void;
  linkPreview(url: string): Promise<LinkPreviewData | null>;
  gifFetch(url: string): Promise<Uint8Array>;
  gifSearch(q: string, page: number): Promise<{ gifs: { id: string; preview: string; url: string }[]; more: boolean }>;
  // Sets the quality inside the YouTube player's frame (see electron/yt-quality.ts)
  youtubeQuality(level: string): Promise<{ method: 'api' | 'menu' | 'none'; quality?: string; error?: string }>;
  // Sets the playback speed inside the YouTube player's frame
  youtubeRate(rate: number): Promise<{ method: 'api' | 'menu' | 'none'; rate?: number; error?: string }>;
  // What the YouTube picture is really doing (clock, decoded frames, brightness), to notice that it has gone black; null without a player
  youtubePicture(): Promise<{ video: boolean; time?: number; paused?: boolean; ended?: boolean; ready?: number; width?: number; height?: number; frames?: number; dropped?: number; luma?: number; quality?: string; error?: number; shown?: boolean; failure?: string; buffered?: number; seeking?: boolean; netErrors?: number } | null>;
  // The latest failed requests to YouTube's video servers, newest first
  youtubeNet(): Promise<string[]>;
  // What the player is told about the browser (chrome, firefox or off) and which codecs it may pick (h264 only, no AV1, or its own choice); applied when the player loads
  youtubeCompat?(): Promise<{ identity: 'chrome' | 'firefox' | 'off'; codecs: 'h264' | 'no-av1' | 'off'; effective: 'chrome' | 'firefox' | 'off' }>;
  youtubeSetCompat?(next: { identity?: 'chrome' | 'firefox' | 'off'; codecs?: 'h264' | 'no-av1' | 'off' }): Promise<{ identity: 'chrome' | 'firefox' | 'off'; codecs: 'h264' | 'no-av1' | 'off'; effective: 'chrome' | 'firefox' | 'off' }>;
  // For one video: another identity after the first did not help (null puts it back)
  youtubeCompatTry?(who: 'chrome' | 'firefox' | 'off' | null): Promise<unknown>;
  // Writes a line to libertad.log in the data folder
  youtubeLog(text: string): Promise<void>;
  // The size of the picture the YouTube player plays (null while unknown)
  youtubeVideoSize(): Promise<{ width: number; height: number } | null>;
  // One frame of the YouTube picture as a small JPEG data address (null when there is none)
  // full: at the size it plays, as a PNG (for saving it)
  youtubeFrame(full?: boolean): Promise<string | null>;
  // The video's preview picture from YouTube, as a small JPEG data address (null when there is none)
  youtubeThumbnail(id: string): Promise<string | null>;
  publicServers(url: string): Promise<PublicServer[]>;
  onContextMenu(fn: (params: ContextParams) => void): void;
  editAction(action: string, arg?: unknown): void;
  // A viewer's pointer on the real screen, over what is shared (electron/share-pointer.ts). Desktop only
  pointerShow?(pointer: { id: number; name: string; x: number; y: number; sourceId: string; surface: string; width: number; height: number; display: number }): void;
  // Puts a coloured square on each display (round 0 or 1; null takes them away) when the system does not say which one is
  // shared (Wayland); empty otherwise
  pointerProbe?(round: number | null): Promise<{ display: number; rgb: [number, number, number] }[]>;
  // The displays and their sizes in real pixels, where the screen has to be looked for; empty otherwise
  pointerDisplays?(): Promise<{ id: number; width: number; height: number }[]>;
  // A button on each display for the person to say which one they share (0: none, a window)
  pointerAsk?(): Promise<number>;
  pointerHide?(id: number): void;
  // Screens and windows that can be shared; pick one before calling getDisplayMedia
  // chosen: the system's own picker already asked (Wayland), so `sources` is the one answer
  // Thumbnails are slower to get and can fail; ask for the names first
  screenSources(thumbnails: boolean): Promise<{ sources: ScreenSource[]; chosen: boolean }>;
  pickScreenSource(id: string): void;
  // portal: the system shows its own source picker (Wayland). audio: how other programs' sound can be captured.
  shareInfo(): Promise<{ portal: boolean; audio: 'pipewire' | 'system' | 'loopback' | 'none'; micLabel: string }>;
  // Whether the system lets this app use the camera: 'granted', 'denied', 'restricted' or 'not-determined' (asks on macOS)
  cameraAccess(): Promise<string>;
  // Opens the system's camera privacy page (Windows Settings, macOS Privacy & Security)
  openCameraSettings(): Promise<void>;
  shareAudioApps(): Promise<string[]>;
  // Linux: route one program, or everything but this app, into a virtual microphone named micLabel
  shareAudioStart(target: { kind: 'all' } | { kind: 'app'; name: string }): Promise<void>;
  shareAudioStop(): Promise<void>;
  // Windows ('system'): shareAudioStart sends everything but this app as 16-bit stereo 48 kHz PCM; returns a function that stops listening
  onSharePcm(fn: (chunk: Uint8Array) => void): () => void;
  open(connId: string, host: string, port: number, identityId?: string): Promise<void>;
  send(connId: string, bytes: Uint8Array): void;
  close(connId: string): void;
  on(event: 'secure' | 'data' | 'close' | 'udpVoice' | 'udpState' | 'udpResync', fn: (connId: string, ...args: any[]) => void): () => void;
  udpSetup(connId: string, key: Uint8Array, cn: Uint8Array, sn: Uint8Array, protobuf: boolean): void;
  udpNonce(connId: string, sn: Uint8Array): void;
  udpSend(connId: string, bytes: Uint8Array): void;
  udpClientNonce(connId: string): Promise<Uint8Array | null>;
}

// What Electron reports for a right-click without a custom menu
export interface ContextParams {
  x: number;
  y: number;
  isEditable: boolean;
  selectionText: string;
  linkURL: string;
  mediaType: string;
  srcURL: string;
  misspelledWord: string;
  suggestions: string[];
  editFlags: { canUndo: boolean; canRedo: boolean; canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean };
}

// What the soundboard needs of the device's files: the desktop app reads the computer's folders (electron/soundboard.ts); the phone keeps
// copies of the music files it was given inside the app (lib/soundboard-source.ts)
export interface SoundboardApi {
  // A Choose-a-folder or Choose-music window: the paths and names chosen, or null when cancelled
  pick(kind: 'folder' | 'file'): Promise<{ path: string; name: string }[] | null>;
  // The music inside each folder now, as a tree (the music in it and the folders under it that hold music), or null for a folder that is not there any more
  scan(folders: string[]): Promise<{ path: string; tree: SoundboardNode | null }[]>;
  exist(files: string[]): Promise<{ path: string; exists: boolean }[]>;
  // The bytes of one music file, to play it (rejects when it is gone, is not music or is too large)
  read(file: string): Promise<Uint8Array>;
  // The tags of music files (title, artist, album, album artist, genre, year), for searching; a file whose tags can not be read has none. Asked a few at a time.
  meta(files: string[]): Promise<{ path: string; title?: string; artist?: string; album?: string; albumArtist?: string; genre?: string; year?: string }[]>;
  // Lets go of a single file that was taken out of the playlist (the phone deletes its copy; the desktop has nothing to do)
  forget?(file: string): Promise<void>;
  // false: only music files can be added, not folders (the phone)
  folders: boolean;
}
// The effects live inside the app (the desktop's data folder; the phone's own storage), copied from what the person chose, so the original may be deleted
export interface EffectsApi {
  // A Choose-a-folder or Choose-sounds window; what is chosen is copied into the app. How many sounds were added (0 when cancelled).
  add(kind: 'folder' | 'file'): Promise<number>;
  // The sounds the app holds: `files` are the single ones (Local), `folders` the added folders with their folders under them
  list(): Promise<SoundboardNode>;
  read(id: string): Promise<Uint8Array>;
  // Deletes a sound, or a folder of them, from the app
  remove(id: string): Promise<void>;
  // false: only sound files can be added, not folders (the phone)
  folders: boolean;
}
export interface SoundboardNode { path: string; name: string; files: { path: string; name: string }[]; folders: SoundboardNode[] }
export interface ScreenSource { id: string; name: string; thumbnail: string }
export interface PublicServer { name: string; host: string; port: number; url: string; country: string; countryCode: string; continent: string; ca: boolean }
export interface PingResult { ping: number; users: number; maxUsers: number; bandwidth: number; version: string }

export interface LinkPreviewData {
  url: string;
  title: string;
  description: string;
  site: string;
  image: string;
  large: boolean;
  color: string;
}

export interface IdentitySummary {
  id: string;
  name: string;
  fingerprint: string;
  isDefault: boolean;
  cert: CertDetails;
}

declare global {
  interface Window { libertadNative?: NativeApi }
}

// Everything that needs the desktop app (identities, TLS and UDP to servers, tray, public list, link previews) checks `desktop`
export const desktop: NativeApi | null = typeof window !== 'undefined' ? window.libertadNative ?? null : null;
export const native: PlatformApi | null = desktop ?? androidPlatform();
// Friends and calls: the desktop app's or the phone's (null in a browser)
export const p2pApi: P2pApi | null = desktop?.p2p ?? androidP2p();

// Settings > Developer: what the page needs from either app (the desktop's `developer` API, or the phone's, see developer-android.ts).
// Opening folders, DevTools, GPU tests and the like are the desktop's own and are reached through `desktop.developer`.
export type DeveloperApi = Pick<NativeApi['developer'], 'report' | 'live' | 'saveLogs' | 'storage' | 'environment' | 'ffmpeg' | 'activity' | 'crashes' | 'logTail' | 'setVerbose' | 'saveText' | 'test' | 'dhtInfo'> & Partial<Pick<NativeApi['developer'], 'fileTest' | 'fileTestStage' | 'linkStats' | 'benchSample'>>;
// How a live link to a group member is doing, as the transport reports it (electron/group-hub.ts linkStats)
export interface GroupLinkStat { group: string; name: string; host: string; port: number; mtu: number; rtt: number; cwnd: number; inflight: number; retransmits: number; timeouts: number; recoveries: number; rx: number; tx: number; queued: number; sending: number }
// What the file sharing test in Settings > Developer gives back (electron/file-bench.ts)
export interface FileBenchPhase { name: string; ms: number; mbps: number; lagMaxMs: number; lagP99Ms: number; cpuPct: number; note?: string }
export interface FileBenchResult { file: string; fileBytes: number; testedBytes: number; chunk: number; phases: FileBenchPhase[]; verified: boolean; peakRssMB: number; cores: number; cpu: string; error?: string }
export const developerApi: DeveloperApi | null = desktop?.developer ?? androidDeveloper();

// Torrent Together: what the page needs from either app. The desktop app plays the torrent in the page's own <video> (and has
// probe, embedded subtitle scans and so on for that); the Android app hands the video to an external player (see
// src/lib/torrent-external.svelte.ts), so only these calls are shared. Same object as `desktop.torrent` on the desktop.
export type TorrentApi = Pick<NativeApi['torrent'], 'inspect' | 'openFile' | 'play' | 'stats' | 'stop' | 'subtitles' | 'subtitleFile' | 'findEpisodes' | 'absoluteEpisode' | 'searchTitles' | 'searchTorrents'>;
// Android only: an online subtitle as a local .srt address, for a player that takes an address
export type PhoneTorrentApi = TorrentApi & { subtitleUrl(url: string, lang: string): Promise<string> };
export const torrentApi: (TorrentApi & { subtitleUrl?: PhoneTorrentApi['subtitleUrl'] }) | null = desktop?.torrent ?? androidTorrent();

// A connection to a Mumble server: TLS in the desktop app's main process
export async function openTransport(host: string, port: number, identityId?: string): Promise<(Transport & { secure: Promise<ServerCertInfo> }) | null> {
  return desktop ? new ElectronTransport(desktop, host, port, identityId) : androidTransport(host, port, identityId);
}

// Transport backed by a TLS socket in the Electron main process.
// `secure` resolves once the TLS handshake is done, before any Mumble data is sent,
// so the caller can check the server certificate before sending a password.
export class ElectronTransport implements Transport {
  onData: ((chunk: Uint8Array) => void) | null = null;
  onClose: ((reason: string) => void) | null = null;
  readonly secure: Promise<ServerCertInfo>;
  udp: UdpChannel;
  private id = crypto.randomUUID();
  private offs: (() => void)[] = [];
  private api: NativeApi;

  constructor(api: NativeApi, host: string, port: number, identityId?: string) {
    this.api = api;
    let resolveSecure!: (i: ServerCertInfo) => void;
    let rejectSecure!: (e: Error) => void;
    this.secure = new Promise((res, rej) => { resolveSecure = res; rejectSecure = rej; });
    const id = this.id;
    // UDP voice lives in the main process; this bridges it to the client's UdpChannel
    const udp: UdpChannel = {
      onVoice: null, onState: null, onResync: null,
      setup: (k, c, s, p) => api.udpSetup(id, k, c, s, p),
      setServerNonce: n => api.udpNonce(id, n),
      clientNonce: () => api.udpClientNonce(id),
      send: p => api.udpSend(id, p)
    };
    this.udp = udp;
    this.offs.push(
      api.on('udpVoice', (cid, p) => { if (cid === id) udp.onVoice?.(p); }),
      api.on('udpState', (cid, ok, rtt) => { if (cid === id) udp.onState?.(ok, rtt); }),
      api.on('udpResync', cid => { if (cid === id) udp.onResync?.(); }),
      api.on('secure', (cid, info) => { if (cid === id) resolveSecure(info); }),
      api.on('data', (cid, chunk) => { if (cid === id) this.onData?.(chunk); }),
      api.on('close', (cid, reason) => {
        if (cid !== id) return;
        this.offs.forEach(off => off());
        rejectSecure(new Error(reason));
        this.onClose?.(reason);
      })
    );
    api.open(id, host, port, identityId).catch(e => rejectSecure(e));
  }

  send(bytes: Uint8Array): void { this.api.send(this.id, bytes); }
  close(): void { this.api.close(this.id); }
}
