import { DEFAULT_MAX_FILE } from '../core/file-size.ts';
import { load, loadList, save } from './storage.ts';
import { cleanColors, CUSTOM_DEFAULTS, isHex, type CustomColors } from './theme.ts';
import { isAndroid } from './platform.ts';
import { cleanPref, type CodecPref } from '../core/codec-pref.ts';
import { cleanGone, mergeServers, type ServersChange, type ServersWire } from '../core/servers-sync.ts';
import { cleanProviderList, cleanUpdateUrl, cleanAddonTimes, mergeAddons, DEFAULT_UPDATE_URL, type AddonsState, type AddonsChange } from '../core/addons.ts';

function cleanPanelColors(raw: unknown): Settings['panelColors'] {
  const out: Settings['panelColors'] = {};
  if (raw && typeof raw === 'object') for (const k of ['left', 'middle', 'right'] as const) {
    const v = (raw as Record<string, unknown>)[k];
    if (isHex(v)) out[k] = v.toLowerCase();
  }
  return out;
}

// How a message looks in the chat during a friend call: speech bubbles, plain lines with the name in front,
// or a tight one-line-per-message list
export type MessageStyle = 'bubbles' | 'lines' | 'compact';
export const MESSAGE_STYLES: { id: MessageStyle; name: string; note: string }[] = [
  { id: 'bubbles', name: 'Bubbles', note: 'Yours on the right, theirs on the left' },
  { id: 'lines', name: 'Lines', note: 'Name, then the message, no boxes' },
  { id: 'compact', name: 'Compact', note: 'As much as possible on the screen' }
];

export interface SavedServer {
  id: string;
  label: string;
  host: string;
  port: number;
  username: string;
  password: string;
  identityId?: string; // certificate to connect with; the default identity when unset
  icon?: string;       // custom rail icon, a small square data: image
  at?: number;         // when it was last saved (Settings > Devices syncs the newest change of each server)
}

export interface Settings {
  embedHosts: string[];    // hosts whose media links render inline
  sendThumbnails: boolean; // a preview picture with sent pictures and videos (all that other clients see)
  uploadLimit: number;     // fastest we send files, Mbit/s; 0: unlimited
  autoDownload: number;    // fetch announced files up to this many MB by themselves; 0: never
  maxFileSize: number;     // the largest file this computer sends, to servers and groups, in bytes (src/core/file-size.ts)
  bannerMaxMbit: number;   // fetch other people's banners shared over WebRTC up to this many Mbit; 0: never
  compact: boolean;
  messageStyle: MessageStyle; // how messages look in the friend-call chat
  youtube: 'off' | 'click' | 'thumbnail'; // YouTube links: plain, click-to-play card, card with thumbnail
  // Link previews: fetched by this computer (reveals IP to the linked site), or none
  linkPreviews: 'direct' | 'off';
  theme: ThemeId;
  customColors: CustomColors; // the colors of the "custom" scheme, each one freely chosen
  // A color chosen for a panel on its own (left: channels, middle: chat, right: members or chat); only in the custom scheme
  panelColors: Partial<Record<'left' | 'middle' | 'right', string>>;
  publicListUrl: string;  // where the public server list comes from
  // standard: the channel tree, chat and members side by side. rooms: one screen at a time, made for phones.
  interface: 'standard' | 'rooms';
  rounded: boolean;       // rounded corners on menus, windows, server icons and cards
  streamLite: boolean;    // while a screen is shared or watched, the blur is off and moving backgrounds stand still, so the graphics chip is left to the stream
  roundness: number;      // how round, 0 to 200 percent (only used while rounded is on)
  // See-through surfaces (Settings > Appearance): each of windows and menus, buttons and the bars and title
  // panels has how see-through it is (0 to 100 percent), and while it is, how dark and how blurred
  glassSync: boolean;           // changing one slider changes the same slider of the other two
  windowTransparency: number;
  windowDarkness: number;       // 0 to 95 percent
  windowBlurPx: number;         // 0 to 40 pixels
  buttonTransparency: number;
  buttonDarkness: number;
  buttonBlurPx: number;
  panelTransparency: number;
  panelDarkness: number;
  panelBlurPx: number;
  shareBitrate: number;   // upper limit of our stream's bitrate, Mbit/s; 0: no limit
  shareHeight: number;    // largest picture height of our stream, in pixels (never above what the source has)
  shareFps: number;       // frame rate of our stream
  shareMode: 'fps' | 'quality'; // when the connection is tight: keep the frame rate (smooth) or the sharpness
  autoCameras: boolean;   // show other people's cameras as they come on
  shareCrossRoom: boolean; // what you host (a screen, a camera, a Watch Together) can be watched from other rooms; off: only from yours
  shareSwarm: boolean;    // viewers of a screen share pass pieces of it to each other, so your upload does not grow with every viewer (needs the viewers' consent)
  swarmMatchHost: boolean;  // when passing a shared stream on, use the host's bitrate setting (up to 1.5 times it) instead of the upload limit below
  swarmNoticeSeen: boolean; // the note that watching a shared stream shows your IP address to other viewers was accepted
  shareMaxViewers: number;  // the most viewers a shared stream takes (8 to 256)
  relayForOthers: boolean;  // this device may pass shared streams on to other viewers
  groupHistory: boolean;    // saved groups keep their messages on this device (off: this session only)
  groupHistoryLimit: number; // the most kept for each group; 0 is no limit
  groupShowLimit: boolean;   // a group's chat shows only the newest messages, and loads older ones as you scroll up
  groupShowCount: number;    // how many: the first load, and each load of older ones
  groupShare: boolean;       // compare the history of saved groups with the others in them, and send and take what is missing (off: none of it)
  groupShareMessages: boolean; // ... for messages
  groupShareImages: boolean;   // ... for pictures
  groupTyping: boolean;        // tell the members of a saved group when I am writing a message (you always see theirs)
  groupCallStart: '' | 'everyone' | 'alone'; // what Start call in a saved group does: ring the members who are online, or start with only me in it; '' asks each time
  groupRelayHelp: boolean;  // this device may be chosen to relay (cascade) group calls other people started; on by default (Settings > Groups)
  relayMaxUploadKbps: number; // the most it spends on that, kbit/s (the swarm and group calls share it; group relay duty comes first)
  relaySync: boolean;       // one upload limit for the swarm and for cascaded group relays (on); off: each has its own
  groupRelayMaxUploadKbps: number; // the cascade's own limit, used only while relaySync is off
  groupNoticeSeen: boolean; // the note that a group call shows your IP address to the relay, and to members, was accepted
  dhtBootstrap: string;     // DHT bootstrap nodes (host:port, separated by spaces or new lines) used for friends and group calls; empty: HyperDHT's public ones
  shareAv1: boolean;      // old "Use AV1 when supported" checkbox, only read once to fill shareCodec (see cleanPref)
  shareCodec: CodecPref | ''; // the video codec of the Share dialog (direct shares and the swarm); '' until chosen, then read through cleanPref
  shareSound: string;     // the Sound choice of the screen share dialog, kept for next time: '' (no sound), 'all', or 'app:<name>'
  shareDynamicFps: boolean; // a screen share that shows nothing new is sent at 1 frame per second until something moves
  shareVolume: number;    // volume of streams we watch, 0 to 1
  relayServer: string;    // a Libertad relay server whose STUN and relay to use for screen sharing
  stunServer: string;     // helps screen sharing connect through routers; empty contacts nobody
  stunBackup: boolean;    // with a STUN server chosen, also ask the other public ones (core/ice-diagnose.ts), for networks that block some of them
  shareNoticeSeen: boolean; // the note that screen sharing reveals IP addresses was confirmed
  hints: boolean;         // tooltips (title attributes) when resting the pointer on buttons
  developerMenu: boolean;  // desktop and Android apps: Settings > Developer is shown (the switch is the last item of Settings > System)
  connectOnStart: boolean; // at app start, connect to the server and channel you were last in
  subtitleLang: string;   // Torrent Together: the subtitle language to start with ('' = the system's languages, 'off' = none)
  subtitleSize: number;   // Torrent Together: subtitle text size, percent of the normal size
  subtitleX: number;      // Torrent Together: where the subtitles sit, 0 to 1 across the picture (their middle)
  subtitleY: number;      // ... and 0 to 1 down the picture (their bottom edge)
  subtitleOpacity: number; // Torrent Together: how solid the subtitles are, percent
  subtitleBg: boolean;     // Torrent Together: a dark box behind the subtitles
  subtitleBgOpacity: number; // Torrent Together: how dark that box is, percent
  shortcuts: Record<string, string>; // keyboard shortcuts by action id (see lib/shortcuts.svelte.ts), like "Ctrl+Shift+M"
  shortcutsGlobal: boolean;  // desktop app: they also work while Libertad is in the background
  torrentProviders: string[]; // Settings > Add-Ons: the torrent provider links Torrent Together searches (none until the person adds one)
  updatesUrl: string;         // Settings > Add-Ons: where updates come from; the GitHub link of the app unless changed
  drawTogether: boolean;      // Settings > Add-Ons: shows "Draw Together" in the Watch Together menu (off until turned on)
  // When each add-on was last changed on this device, removals included, so that syncing linked devices can tell which change is newest
  addonTimes: { providers: Record<string, number>; updatesAt: number };
}

export type ThemeId = 'dark' | 'light' | 'midnight' | 'contrast' | 'abyss' | 'win95-light' | 'win95-dark' | 'custom';

export const THEMES: { id: ThemeId; name: string; note: string; light: boolean }[] = [
  { id: 'dark', name: 'Dark', note: 'The default', light: false },
  { id: 'light', name: 'Light', note: 'For bright rooms', light: true },
  { id: 'midnight', name: 'Midnight', note: 'True black, red accents', light: false },
  { id: 'contrast', name: 'High contrast', note: 'Black and white, strong lines', light: false },
  { id: 'abyss', name: 'Abyss', note: 'Blue-black, turquoise accents', light: false },
  { id: 'win95-light', name: 'Windows 95 Light', note: 'Start me up', light: true },
  { id: 'win95-dark', name: 'Windows 95 Dark', note: 'Start me up, after dark', light: false }
];

// A saved scheme that no longer exists: Windows 95 became Windows 95 Light, the removed ones become Dark
const KNOWN: string[] = [...THEMES.map(t => t.id), 'custom'];
export function normalizeTheme(id: unknown): ThemeId {
  if (id === 'win95') return 'win95-light';
  return typeof id === 'string' && KNOWN.includes(id) ? id as ThemeId : 'dark';
}

const defaults: Settings = {
  embedHosts: [],
  sendThumbnails: true,
  uploadLimit: 0,
  autoDownload: 20,
  maxFileSize: DEFAULT_MAX_FILE,
  bannerMaxMbit: 64,
  compact: false,
  messageStyle: 'bubbles',
  youtube: 'off',
  linkPreviews: 'off',
  theme: 'dark',
  customColors: { ...CUSTOM_DEFAULTS },
  panelColors: {},
  publicListUrl: 'https://publist.mumble.info/v1/list?version=1.5.0',
  // The Android app starts in Rooms, which was made for phones; everywhere else in standard. A saved choice wins (see load).
  interface: isAndroid() ? 'rooms' : 'standard',
  rounded: false,
  streamLite: false,
  roundness: 50,
  glassSync: false,
  windowTransparency: 0,
  windowDarkness: 40,
  windowBlurPx: 10,
  buttonTransparency: 0,
  buttonDarkness: 40,
  buttonBlurPx: 10,
  panelTransparency: 100,
  panelDarkness: 40,
  panelBlurPx: 10,
  shareBitrate: 4,
  shareHeight: 1080,
  shareFps: 30,
  shareMode: 'quality',
  autoCameras: true,
  shareCrossRoom: true,
  shareSwarm: true,
  swarmMatchHost: true,
  swarmNoticeSeen: false,
  shareMaxViewers: 16,
  relayForOthers: !isAndroid(),
  groupRelayHelp: true,
  groupHistory: true,
  groupHistoryLimit: 500,
  groupShowLimit: true,
  groupShowCount: 30,
  groupShare: true,
  groupShareMessages: true,
  groupShareImages: true,
  groupTyping: true,
  groupCallStart: '',
  relayMaxUploadKbps: 4000,
  relaySync: true,
  groupRelayMaxUploadKbps: 4000,
  groupNoticeSeen: false,
  dhtBootstrap: '',
  shareAv1: true,
  shareCodec: '',
  shareSound: '',
  shareDynamicFps: true,
  shareVolume: 1,
  relayServer: '',
  stunServer: '',
  stunBackup: true,
  shareNoticeSeen: false,
  hints: false,
  developerMenu: false,
  connectOnStart: false,
  subtitleLang: '',
  subtitleSize: 100,
  subtitleX: 0.5,
  subtitleY: 0.92,
  subtitleOpacity: 100,
  subtitleBg: true,
  subtitleBgOpacity: 65,
  shortcuts: {},
  shortcutsGlobal: false,
  torrentProviders: [],
  updatesUrl: DEFAULT_UPDATE_URL,
  drawTogether: false,
  addonTimes: { providers: {}, updatesAt: 0 }
};

// The see-through settings as numbers in range. Older settings had a Transparent panels checkbox with
// Darker and Blurred checkboxes: off meant solid, and a dark or blur checkbox off meant none of it.
function glassFix(s: Settings): Partial<Settings> {
  const old = s as unknown as { panelClear?: boolean; panelDark?: boolean; panelBlur?: boolean };
  const num = (v: unknown, max: number, d: number) => Math.min(max, Math.max(0, Math.round(Number(v ?? d)) || 0));
  const migrate = s.panelTransparency === undefined;
  return {
    glassSync: !!s.glassSync,
    windowTransparency: num(s.windowTransparency, 100, 0), windowDarkness: num(s.windowDarkness, 95, 40), windowBlurPx: num(s.windowBlurPx, 40, 10),
    buttonTransparency: num(s.buttonTransparency, 100, 0), buttonDarkness: num(s.buttonDarkness, 95, 40), buttonBlurPx: num(s.buttonBlurPx, 40, 10),
    panelTransparency: num(migrate ? (old.panelClear === false ? 0 : 100) : s.panelTransparency, 100, 100),
    panelDarkness: migrate && old.panelDark === false ? 0 : num(s.panelDarkness, 95, 40),
    panelBlurPx: migrate && old.panelBlur === false ? 0 : num(s.panelBlurPx, 40, 10)
  };
}

class SettingsStore {
  settings = $state<Settings>(this.fix(load('libertad.settings', defaults)));

  private fix(s: Settings): Settings {
    return { ...s, messageStyle: MESSAGE_STYLES.some(m => m.id === s.messageStyle) ? s.messageStyle : 'bubbles', theme: normalizeTheme(s.theme), customColors: cleanColors(s.customColors), torrentProviders: cleanProviderList(s.torrentProviders), updatesUrl: cleanUpdateUrl(s.updatesUrl) || DEFAULT_UPDATE_URL, drawTogether: s.drawTogether === true, addonTimes: { providers: cleanAddonTimes(s.addonTimes?.providers), updatesAt: Math.max(0, Math.floor(Number(s.addonTimes?.updatesAt)) || 0) }, panelColors: cleanPanelColors(s.panelColors), bannerMaxMbit: Math.min(1000, Math.max(0, Number(s.bannerMaxMbit) || 0)), shareCodec: cleanPref(s.shareCodec, s.shareAv1), shareMaxViewers: Math.min(256, Math.max(8, Math.round(Number(s.shareMaxViewers)) || 16)), relayMaxUploadKbps: Math.min(1_000_000, Math.max(0, Math.round(Number(s.relayMaxUploadKbps)) || 0)), relaySync: s.relaySync !== false, streamLite: s.streamLite === true, groupRelayMaxUploadKbps: Math.min(1_000_000, Math.max(0, Math.round(Number(s.groupRelayMaxUploadKbps ?? s.relayMaxUploadKbps)) || 0)), groupHistoryLimit: Math.min(10_000_000, Math.max(0, Math.round(Number(s.groupHistoryLimit)) || 0)), shareSound: typeof s.shareSound === 'string' && (s.shareSound === 'all' || (s.shareSound.startsWith('app:') && s.shareSound.length < 200)) ? s.shareSound : '', groupShowLimit: s.groupShowLimit !== false, groupShowCount: Math.min(10_000, Math.max(1, Math.round(Number(s.groupShowCount)) || 30)), roundness: Math.min(200, Math.max(0, Math.round(Number(s.roundness)) || 0)), developerMenu: false, ...glassFix(s) };
  }
  servers = $state<SavedServer[]>(loadList('libertad.servers'));
  // Servers that were removed here, and when: a sync passes the removal on, and does not bring back one that was removed later than it was saved
  serversGone = $state<Record<string, number>>(cleanGone(load('libertad.serversGone', {})));
  // Pinned sha256 fingerprints of server certificates, keyed by host:port (trust on first use)
  pins = $state<Record<string, string>>(load('libertad.pins', {}));
  // Username to suggest when connecting with an identity, keyed by identity id
  identityNames = $state<Record<string, string>>(load('libertad.identityNames', {}));
  // Local nicknames for other users, only visible to us; keyed by certificate hash (or name)
  nicknames = $state<Record<string, string>>(load('libertad.nicknames', {}));

  setIdentityName(id: string, name: string) {
    if (name.trim()) this.identityNames[id] = name.trim();
    else delete this.identityNames[id];
    save('libertad.identityNames', $state.snapshot(this.identityNames));
  }

  // Add-ons (Settings > Add-Ons). Every change is tagged with its time, a removal too, which is what syncing between devices goes by.
  addProviders(links: string[]) {
    const now = Date.now();
    const fresh = links.filter(l => !this.settings.torrentProviders.includes(l));
    if (!fresh.length) return;
    this.settings.torrentProviders = [...this.settings.torrentProviders, ...fresh];
    for (const l of fresh) this.settings.addonTimes.providers[l] = now;
    this.saveSettings();
  }
  removeProvider(link: string) {
    this.settings.torrentProviders = this.settings.torrentProviders.filter(x => x !== link);
    this.settings.addonTimes.providers[link] = Date.now();
    this.saveSettings();
  }
  setUpdatesUrl(url: string) {
    if (url === this.settings.updatesUrl) return;
    this.settings.updatesUrl = url;
    this.settings.addonTimes.updatesAt = Date.now();
    this.saveSettings();
  }
  get addons(): AddonsState {
    const s = $state.snapshot(this.settings);
    return { providers: s.torrentProviders, times: s.addonTimes.providers, updatesUrl: s.updatesUrl, updatesAt: s.addonTimes.updatesAt };
  }
  // What came from a linked device is merged in: the newest change of each item wins
  mergeAddons(theirs: AddonsState): AddonsChange {
    const { state, change } = mergeAddons(this.addons, theirs);
    this.settings.torrentProviders = state.providers;
    this.settings.addonTimes = { providers: state.times, updatesAt: state.updatesAt };
    this.settings.updatesUrl = state.updatesUrl;
    this.saveSettings();
    return change;
  }

  saveSettings() { save('libertad.settings', $state.snapshot(this.settings)); }

  // The server and channel you were last in (serverId '' until there is one); kept whether or not
  // "connect on start" is on, so turning it on has something to go back to
  lastChannel = $state<{ serverId: string; channelId: number; name: string }>(load('libertad.lastChannel', { serverId: '', channelId: 0, name: '' }));
  rememberChannel(serverId: string, channelId: number, name: string) {
    const l = this.lastChannel;
    if (l.serverId === serverId && l.channelId === channelId && l.name === name) return;
    this.lastChannel = { serverId, channelId, name };
    save('libertad.lastChannel', $state.snapshot(this.lastChannel));
  }

  upsertServer(s: SavedServer) {
    const i = this.servers.findIndex(x => x.id === s.id);
    const saved = { ...s, at: Date.now() };
    if (i === -1) this.servers.push(saved);
    else this.servers[i] = saved;
    this.forgetGone(s.id);
    save('libertad.servers', $state.snapshot(this.servers));
  }
  private forgetGone(id: string) {
    if (!(id in this.serversGone)) return;
    delete this.serversGone[id];
    save('libertad.serversGone', $state.snapshot(this.serversGone));
  }

  // Reorder the server list (drag and drop in the rail)
  moveServer(id: string, toIndex: number) {
    const from = this.servers.findIndex(s => s.id === id);
    if (from < 0) return;
    const list = [...this.servers];
    const [item] = list.splice(from, 1);
    list.splice(Math.max(0, Math.min(list.length, toIndex)), 0, item);
    this.servers = list;
    save('libertad.servers', $state.snapshot(this.servers));
  }

  setServerIcon(id: string, icon: string | undefined) {
    const s = this.servers.find(x => x.id === id);
    if (!s) return;
    if (icon) s.icon = icon;
    else delete s.icon;
    s.at = Date.now();
    save('libertad.servers', $state.snapshot(this.servers));
  }

  removeServer(id: string) {
    if (!this.servers.some(s => s.id === id)) return;
    this.servers = this.servers.filter(s => s.id !== id);
    this.serversGone[id] = Date.now();
    save('libertad.serversGone', $state.snapshot(this.serversGone));
    save('libertad.servers', $state.snapshot(this.servers));
  }

  // What came from a linked device (src/core/servers-sync.ts): the newest change of each server wins. resolve: a fingerprint to the identity here.
  mergeServers(theirs: ServersWire, resolve: (fingerprint: string) => string | undefined): ServersChange {
    const r = mergeServers($state.snapshot(this.servers), $state.snapshot(this.serversGone), theirs, resolve);
    this.servers = r.servers;
    this.serversGone = r.gone;
    save('libertad.servers', $state.snapshot(this.servers));
    save('libertad.serversGone', $state.snapshot(this.serversGone));
    return r.change;
  }

  setNickname(key: string, nick: string) {
    if (nick.trim()) this.nicknames[key] = nick.trim();
    else delete this.nicknames[key];
    save('libertad.nicknames', $state.snapshot(this.nicknames));
  }

  // Name to show for a user: our local nickname, else their name
  displayName(u: { hash: string; name: string }): string {
    return this.nicknames[u.hash || `name:${u.name}`] ?? u.name;
  }

  pin(hostPort: string, fingerprint: string) {
    this.pins[hostPort] = fingerprint;
    save('libertad.pins', $state.snapshot(this.pins));
  }

  // Hosts whose media links are embedded, as the user listed them.
  // Other links stay plain links, so opening a chat never pings arbitrary servers.
  get trustedHosts(): string[] {
    return this.settings.embedHosts.map(h => h.trim().toLowerCase()).filter(Boolean);
  }
}

export const store = new SettingsStore();
