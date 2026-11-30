// Torrent Together on Android: one person's side of it.
//
// The Node backend downloads the torrent and serves the file on a local address (mobile/nodejs/src/torrent.ts). This class
// starts that, shows how the download goes, finds subtitles, and plays the address in one of two ways:
//
//  - IN THE APP ('app', the default): libVLC inside the app (android-vlc.ts) decodes whatever the file holds (HEVC, AV1, DTS,
//    AC3, any container), and its NativeVideo looks like a <video> to the watch-together code, so play, pause, seek and speed
//    are shared both ways exactly like on the desktop.
//  - IN AN EXTERNAL PLAYER ('external', like Stremio): VLC, MX Player, mpv ... opened at the party's position. Pausing or
//    seeking INSIDE such a player is not seen by the page, so it is not shared. It is the fallback for builds without the
//    native player and for people who prefer their own.
import { torrentApi, torrentError } from './native.ts';
import { store } from './settings.svelte.ts';
import type { TorrentMeta, TorrentStats } from '../core/torrent-meta.ts';
import { preferredLangs, type Cue, type SubtitleOption } from '../core/subtitles.ts';
import { listPlayers, mimeOfName, playExternal, playerPref, type PlayResult, type VideoPlayer } from './android-player.ts';
import { NativeVideo, vlcAvailable, vlcPlugin, followRect, type VlcRect, type VlcTracks } from './android-vlc.ts';
import { setHole } from './native-hole.ts';
export type ExternalStatus = 'idle' | 'connecting' | 'ready' | 'failed';
// What opening the video did: it opened, the person has to pick a player first, or there is none installed
export type OpenOutcome = 'opened' | 'choose' | 'none';
// Where the video plays: inside the app (libVLC) or in another app
export type PlayMode = 'app' | 'external';
const MODE_KEY = 'libertad.torrentPlayMode';
const savedMode = (): PlayMode | null => {
  try { const v = localStorage.getItem(MODE_KEY); return v === 'app' || v === 'external' ? v : null; } catch { return null; }
};

export class ExternalTorrent {
  status = $state<ExternalStatus>('idle');
  error = $state('');
  stats = $state<TorrentStats | null>(null);

  subs = $state<SubtitleOption[]>([]);
  subsState = $state<'idle' | 'searching' | 'done'>('idle');
  // 'off' or the id of a found subtitle
  subChoice = $state('off');
  // The lines of the online subtitle that is on: the page draws them over the picture (ui/NativeControls.svelte), like the desktop
  cues = $state<Cue[]>([]);
  // Why the online subtitle that was picked could not be loaded ('' when it could, or none is)
  subError = $state('');

  players = $state<VideoPlayer[]>([]);
  playersLoaded = $state(false);
  // The player used every time; '' asks
  playerPkg = $state(playerPref.get());
  // The player is open now (the person is out of the app)
  inPlayer = $state(false);
  launchError = $state('');
  // Where the person left the player, when it said
  last = $state<PlayResult | null>(null);

  // In-app playback. `native` is null until the player is asked for (the slot is on screen) and again after it is let go.
  nativeAvailable = $state<boolean | null>(null); // null: not known yet
  mode = $state<PlayMode>(savedMode() ?? 'app');
  native = $state.raw<NativeVideo | null>(null);
  // Where the picture is on screen (null: hidden or not there): the page's hole and the controls over it follow it
  rect = $state.raw<VlcRect | null>(null);
  nativeError = $state('');
  tracks = $state<VlcTracks | null>(null);
  private stopFollow: (() => void) | null = null;
  private onTracks: (() => void) | null = null;
  private onNativeError: (() => void) | null = null;
  private appliedSub = '';

  fileName = '';
  private url = '';
  private meta: TorrentMeta | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private run = 0; // a newer start (or a stop) makes an older one's answers worthless

  // Starts downloading; resolves once the file can be opened
  async start(meta: TorrentMeta): Promise<void> {
    this.stop();
    const run = ++this.run;
    this.meta = meta;
    this.status = 'connecting';
    this.error = '';
    const api = torrentApi;
    if (!api) {
      this.status = 'failed';
      this.error = 'Torrent Together is not available here.';
      return;
    }
    const poll = () => api.stats(meta.infoHash, meta.fileIdx).then(s => { if (run === this.run) this.stats = s; }, () => {});
    void poll();
    this.timer = setInterval(poll, 1000);
    void this.loadPlayers();
    try {
      const play = await api.play({ magnet: meta.magnet, fileIdx: meta.fileIdx, fileName: meta.fileName, size: meta.size });
      if (run !== this.run) return;
      this.url = play.url;
      this.fileName = play.fileName;
      this.status = 'ready';
      void this.findSubtitles(meta, run);
    } catch (e) {
      if (run !== this.run) return;
      this.status = 'failed';
      this.error = torrentError(e);
    }
  }

  // Stops everything of this page's side; the torrent itself is stopped by whoever ends the party
  stop(): void {
    this.detach();
    this.run++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.meta = null;
    this.url = '';
    this.fileName = '';
    this.status = 'idle';
    this.error = '';
    this.stats = null;
    this.subs = [];
    this.cues = [];
    this.subError = '';
    this.subsState = 'idle';
    this.subChoice = 'off';
    this.inPlayer = false;
    this.launchError = '';
    this.last = null;
    this.nativeError = '';
  }

  // ─── The player inside the app ─────────────────────────────────────────────

  async probeNative(): Promise<void> {
    if (this.nativeAvailable !== null) return;
    this.nativeAvailable = await vlcAvailable();
    if (!this.nativeAvailable) this.mode = 'external';
  }

  setMode(m: PlayMode): void {
    if (m === 'external') this.detach();
    this.mode = m;
    this.nativeError = '';
    try { localStorage.setItem(MODE_KEY, m); } catch { /* not kept */ }
  }

  get canPlayInApp(): boolean { return this.nativeAvailable === true && this.status === 'ready'; }

  // Starts the in-app player on the page's slot (an element that is on screen). `attach` hands the player to the party
  // (watchTogether.setVideoElement); it is called once the player exists, before it has loaded, which is fine: the party
  // waits for 'loadedmetadata'.
  async attach(slot: HTMLElement, attach: (v: NativeVideo) => void): Promise<void> {
    if (this.native || this.status !== 'ready' || this.mode !== 'app' || !this.nativeAvailable) return;
    const run = this.run;
    const video = new NativeVideo(await vlcPlugin());
    this.native = video;
    this.nativeError = '';
    this.appliedSub = '';
    this.onTracks = () => { void video.tracks().then(t => { if (this.native === video) this.tracks = t; }, () => {}); };
    this.onNativeError = () => { this.nativeError = video.error ?? 'The player stopped.'; };
    video.addEventListener('tracks', this.onTracks);
    video.addEventListener('error', this.onNativeError);
    video.addEventListener('canplay', () => { void this.applySubtitle(); }, { once: true });
    try {
      const r = slot.getBoundingClientRect();
      await video.open(this.url, { x: r.left, y: r.top, w: r.width, h: r.height });
      if (run !== this.run || this.native !== video) { void video.close(); return; }
      this.stopFollow = followRect(slot, video, window, r => { this.rect = r; setHole(r); });
      attach(video);
    } catch (e) {
      if (this.native === video) this.native = null;
      this.nativeError = torrentError(e);
      void video.close();
    }
  }

  // Lets the in-app player go (the screen is left, the mode changed, the video ended its party)
  detach(): void {
    const v = this.native;
    if (!v) return;
    this.native = null;
    this.tracks = null;
    this.stopFollow?.();
    this.stopFollow = null;
    this.rect = null;
    setHole(null);
    if (this.onTracks) v.removeEventListener('tracks', this.onTracks);
    if (this.onNativeError) v.removeEventListener('error', this.onNativeError);
    this.onTracks = this.onNativeError = null;
    void v.close();
  }

  // The online subtitle the person picked: its lines are drawn by the page, on the picture. The player's own subtitle layer is a
  // second native surface that can stay invisible, and the page's lines can be sized and placed by the settings. The player's
  // own track is switched off so a track of the file does not show on top of it.
  async applySubtitle(): Promise<void> {
    const v = this.native;
    if (!v || this.subChoice === this.appliedSub) return;
    const choice = this.subChoice;
    const before = this.appliedSub;
    this.appliedSub = choice;
    this.subError = '';
    // Nothing online was ever picked, and nothing is now: the player's own choice (the track VLC selects from the file) stays
    if (choice === 'off' && (before === '' || before === 'off')) { this.cues = []; return; }
    // The track of the file goes off at once, whatever the download does: a person who picks another subtitle must not keep
    // seeing the old one
    try { await v.setSubtitleTrack(-1); } catch { /* none showing anyway */ }
    if (choice === 'off') { this.cues = []; return; }
    this.cues = [];
    const sub = this.subs.find(s => s.id === choice);
    if (!sub) return;
    if (!torrentApi?.subtitleFile) { this.subError = 'This build of the app can not load online subtitles.'; return; }
    try {
      const cues = await torrentApi.subtitleFile(sub.url, sub.lang);
      if (this.native !== v || this.subChoice !== choice) return;
      if (!cues.length) throw new Error('This subtitle file is empty');
      this.cues = cues;
    } catch (e) {
      if (this.native === v && this.subChoice === choice) this.subError = torrentError(e);
      this.appliedSub = '';
    }
  }

  // A subtitle track inside the file (-1: none): the player draws it. The online one is let go FIRST and marked as applied, or
  // applySubtitle would switch the track off again a moment later.
  async useEmbedded(id: number): Promise<void> {
    this.subChoice = 'off';
    this.appliedSub = 'off';
    this.cues = [];
    this.subError = '';
    store.settings.subtitleLang = 'off';
    store.saveSettings();
    await this.native?.setSubtitleTrack(id);
  }

  // ─── Players ───────────────────────────────────────────────────────────────

  // The players on this phone; asked again when the person comes back (they may have just installed one)
  async loadPlayers(): Promise<void> {
    try {
      this.players = await listPlayers();
    } catch { this.players = []; }
    this.playersLoaded = true;
  }

  // '' asks every time
  setPlayer(pkg: string): void {
    this.playerPkg = pkg;
    playerPref.set(pkg);
  }

  // The player to use now: the one chosen for good if it is still installed, the only one there is, or none yet
  private pick(): string | null {
    if (this.playerPkg && this.players.some(p => p.pkg === this.playerPkg)) return this.playerPkg;
    return this.players.length === 1 ? this.players[0].pkg : null;
  }

  // ─── Subtitles ─────────────────────────────────────────────────────────────

  // Like the desktop app: the person's own language (or the one chosen last time) starts by itself
  private async findSubtitles(meta: TorrentMeta, run: number, query?: string): Promise<void> {
    const api = torrentApi;
    if (!api) return;
    this.subsState = 'searching';
    try {
      const found = await api.subtitles(meta.infoHash, meta.fileIdx, query);
      if (run !== this.run) return;
      this.subs = found;
      this.subsState = 'done';
      const saved = store.settings.subtitleLang;
      if (saved !== 'off' || query) {
        for (const lang of preferredLangs(navigator.languages, saved === 'off' ? '' : saved)) {
          const hit = found.find(o => o.lang === lang);
          if (hit) { this.subChoice = hit.id; break; }
        }
      }
    } catch {
      if (run === this.run) this.subsState = 'done';
    }
  }

  async search(query: string): Promise<void> {
    if (this.meta && query.trim()) await this.findSubtitles(this.meta, this.run, query.trim());
  }

  chooseSubtitle(id: string): void {
    // The same one again tries it again (a download that failed)
    if (id === this.subChoice && this.subError) this.appliedSub = '';
    this.subChoice = id;
    const hit = this.subs.find(s => s.id === id);
    store.settings.subtitleLang = hit ? hit.lang : 'off';
    store.saveSettings();
  }

  // ─── Opening the video ─────────────────────────────────────────────────────

  // Opens the video in the player at `positionMs`. `pkg` is the player picked in the list (`remember`: use it every time).
  async open(positionMs: number, pkg?: string, remember = false): Promise<OpenOutcome> {
    if (this.status !== 'ready' || this.inPlayer) return 'opened';
    this.launchError = '';
    if (!this.playersLoaded || !this.players.length) await this.loadPlayers();
    if (!this.players.length) return 'none';
    const use = pkg ?? this.pick();
    if (!use) return 'choose';
    if (remember && pkg) this.setPlayer(pkg);

    const run = this.run;
    let subtitleUrl: string | undefined, subtitleName: string | undefined;
    const sub = this.subs.find(s => s.id === this.subChoice);
    if (sub && torrentApi?.subtitleUrl) {
      try { subtitleUrl = await torrentApi.subtitleUrl(sub.url, sub.lang); subtitleName = sub.lang; } catch { /* plays without it */ }
    }
    if (run !== this.run) return 'opened';

    this.inPlayer = true;
    try {
      const r = await playExternal({
        url: this.url, title: this.fileName, positionMs: Math.max(0, Math.round(positionMs)),
        subtitleUrl, subtitleName, mime: mimeOfName(this.fileName), pkg: use
      });
      if (run !== this.run) return 'opened';
      this.last = r.cancelled ? null : r;
    } catch (e) {
      if (run === this.run) this.launchError = torrentError(e);
    } finally {
      if (run === this.run) this.inPlayer = false;
    }
    // They may have installed or removed a player while away
    void this.loadPlayers();
    return 'opened';
  }

  // The player said the video played to its end (MX Player says so; VLC gives the position and length, so within a few seconds of the end counts)
  get ended(): boolean {
    const r = this.last;
    return !!r && (r.ended || (r.durationMs > 0 && r.positionMs >= r.durationMs - 3000));
  }
}
