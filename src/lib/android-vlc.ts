// The in-app player of Torrent Together on Android: libVLC (mobile/android/templates/LibertadVlcPlugin.java).
//
// The WebView of a phone can not decode much of what torrents hold (HEVC, AV1, DTS, AC3, MKV with many tracks), and an external
// player can not be told to pause or seek. libVLC inside the app does both. Its picture is a native view laid over the WebView
// at the rectangle of a slot of the page (followRect); everything else (the party's clock, the controls) stays in the page.
//
// NativeVideo makes this player look like an HTMLVideoElement to the watch-together code (play, pause, currentTime, paused,
// seeking, readyState, playbackRate, muted and the events play, pause, seeking, seeked, ended, loadedmetadata, canplay), so
// the same reconciling that drives the desktop's <video> drives this: one code path for sync, nothing duplicated.
import { loadPlugin, withTimeout } from './capacitor-plugin.ts';

export interface VlcTrack { id: number; name: string }
export interface VlcTracks { audio: VlcTrack[]; audioId: number; subtitles: VlcTrack[]; subtitleId: number }
export interface VlcRect { x: number; y: number; w: number; h: number }

// What the native side tells the page
export type VlcEvent =
  | { type: 'opening' | 'playing' | 'paused' | 'stopped' | 'ended' | 'tracks' }
  | { type: 'buffering'; percent: number }
  | { type: 'length'; lengthMs: number }
  | { type: 'seekable'; seekable: boolean }
  | { type: 'time'; timeMs: number }
  | { type: 'error'; message: string };

export interface VlcPlugin {
  open(o: { url: string } & VlcRect): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(o: { ms: number }): Promise<void>;
  setRate(o: { rate: number }): Promise<void>;
  setMuted(o: { muted: boolean }): Promise<void>;
  setRect(o: VlcRect): Promise<void>;
  setVisible(o: { visible: boolean }): Promise<void>;
  tracks(): Promise<Partial<VlcTracks>>;
  saveFrame(): Promise<{ name: string }>;
  setAudioTrack(o: { id: number }): Promise<void>;
  setSubtitleTrack(o: { id: number }): Promise<void>;
  addSubtitle(o: { url: string }): Promise<void>;
  close(): Promise<void>;
  addListener(event: 'state', fn: (e: VlcEvent) => void): Promise<{ remove(): Promise<void> | void }> | { remove(): Promise<void> | void };
}

export const vlcPlugin = (): Promise<VlcPlugin> => loadPlugin<VlcPlugin>('LibertadVlc');

// Is the native player in this build of the app? (An older build has no such plugin: its calls fail.)
export async function vlcAvailable(plugin?: VlcPlugin): Promise<boolean> {
  try {
    const p = plugin ?? await vlcPlugin();
    await withTimeout(p.tracks(), 3000, 'The player');
    return true;
  } catch { return false; }
}

// A moment later than the target is enough for a seek to count as done
const SEEK_TOLERANCE_MS = 1500;
const SEEK_GIVE_UP_MS = 900;

export class NativeVideo extends EventTarget {
  // The parts of HTMLVideoElement the watch-together code reads
  paused = true;
  ended = false;
  seeking = false;
  readyState = 0;
  srcObject: null = null;
  duration = NaN;
  error: string | null = null;
  seekable = true;
  private _rate = 1;
  private _muted = false;

  private timeMs = 0; // last position the player said, and when
  private stamp = 0;
  private buffering = false;
  private opened = false;
  private ready = false;
  private target: number | null = null; // a seek in progress
  private seekTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAt: number | null = null; // a seek asked while the video had ended: done once it plays again
  private listener: { remove(): Promise<void> | void } | null = null;
  private closed = false;

  private plugin: VlcPlugin;
  private now: () => number;
  constructor(plugin: VlcPlugin, now: () => number = () => Date.now()) { super(); this.plugin = plugin; this.now = now; }

  // Starts the player at `rect` (CSS pixels). Silent and paused until the video is ready; then 'loadedmetadata' and 'canplay' fire.
  async open(url: string, rect: VlcRect): Promise<void> {
    this.listener = await this.plugin.addListener('state', e => this.onNative(e));
    if (this.closed) { void this.release(); return; }
    this.opened = true;
    await this.plugin.open({ url, ...rect });
  }

  private emit(type: string) { this.dispatchEvent(new Event(type)); }
  // Like a real element, events come after the call that caused them
  private later(type: string) { setTimeout(() => { if (!this.closed) this.emit(type); }, 0); }

  get currentTime(): number {
    let ms = this.timeMs;
    if (!this.paused && !this.buffering && !this.seeking && !this.ended && this.stamp) ms += (this.now() - this.stamp) * this._rate;
    if (this.duration > 0) ms = Math.min(ms, this.duration * 1000);
    return Math.max(0, ms) / 1000;
  }

  set currentTime(sec: number) {
    if (!Number.isFinite(sec)) return;
    let ms = Math.max(0, Math.round(sec * 1000));
    if (this.duration > 0) ms = Math.min(ms, Math.floor(this.duration * 1000));
    this.timeMs = ms;
    this.stamp = this.now();
    if (!this.ready) return; // the first position is applied when the video is ready
    this.seeking = true;
    this.target = ms;
    this.later('seeking');
    if (this.seekTimer) clearTimeout(this.seekTimer);
    this.seekTimer = setTimeout(() => this.seeked(), SEEK_GIVE_UP_MS);
    if (this.ended) {
      // A video that played to its end is stopped: it starts again, then goes to the position
      this.restartAt = ms;
      this.ended = false;
      void this.plugin.play().catch(() => {});
    } else {
      void this.plugin.seek({ ms }).catch(() => {});
    }
  }

  private seeked() {
    if (this.seekTimer) clearTimeout(this.seekTimer);
    this.seekTimer = null;
    if (!this.seeking) return;
    this.seeking = false;
    this.target = null;
    this.stamp = this.now();
    this.emit('seeked');
  }

  get playbackRate(): number { return this._rate; }
  set playbackRate(r: number) {
    if (!(r > 0) || r === this._rate) return;
    this.timeMs = Math.round(this.currentTime * 1000); // the time so far was at the old speed
    this.stamp = this.now();
    this._rate = r;
    void this.plugin.setRate({ rate: r }).catch(() => {});
    this.later('ratechange');
  }

  get muted(): boolean { return this._muted; }
  set muted(m: boolean) {
    this._muted = m;
    if (this.ready) void this.plugin.setMuted({ muted: m }).catch(() => {});
  }

  async play(): Promise<void> {
    if (this.error) throw new Error(this.error);
    const wasPaused = this.paused;
    this.paused = false;
    this.stamp = this.now();
    if (this.ready) {
      if (this.ended) { this.ended = false; this.timeMs = 0; }
      void this.plugin.play().catch(() => {});
    }
    if (wasPaused) { this.later('play'); this.later('playing'); }
  }

  pause(): void {
    if (this.paused) return;
    this.timeMs = Math.round(this.currentTime * 1000);
    this.paused = true;
    if (this.ready) void this.plugin.pause().catch(() => {});
    this.later('pause');
  }

  // The element's own way to let go of the video; the page calls close() as well
  removeAttribute(_name: string): void {}
  load(): void {}

  // ─── From the player ─────────────────────────────────────────────────────────

  private onNative(e: VlcEvent) {
    if (this.closed) return;
    switch (e.type) {
      case 'length':
        this.duration = e.lengthMs > 0 ? e.lengthMs / 1000 : NaN;
        this.emit('durationchange');
        break;
      case 'seekable': this.seekable = e.seekable; break;
      case 'time':
        this.timeMs = e.timeMs;
        this.stamp = this.now();
        if (this.seeking && this.target !== null && Math.abs(e.timeMs - this.target) <= SEEK_TOLERANCE_MS) this.seeked();
        break;
      case 'buffering':
        if (!this.ready) break;
        if (e.percent < 100 && !this.buffering) {
          this.buffering = true;
          this.timeMs = Math.round(this.currentTime * 1000);
          this.readyState = 2;
          this.emit('waiting');
        } else if (e.percent >= 100 && this.buffering) {
          this.buffering = false;
          this.stamp = this.now();
          this.readyState = 4;
          this.emit('canplay');
          if (!this.paused) this.emit('playing');
        }
        break;
      case 'playing':
        if (!this.ready) {
          // The first picture: hold it there, silent, until the party says go
          this.ready = true;
          this.readyState = 4;
          void this.plugin.setMuted({ muted: this._muted }).catch(() => {});
          if (this._rate !== 1) void this.plugin.setRate({ rate: this._rate }).catch(() => {});
          if (this.paused) void this.plugin.pause().catch(() => {});
          if (this.timeMs > 0) void this.plugin.seek({ ms: this.timeMs }).catch(() => {});
          this.stamp = this.now();
          this.emit('loadedmetadata');
          this.emit('canplay');
        } else if (this.restartAt !== null) {
          const at = this.restartAt;
          this.restartAt = null;
          void this.plugin.seek({ ms: at }).catch(() => {});
          if (this.paused) void this.plugin.pause().catch(() => {});
        }
        break;
      case 'ended':
        if (this.ready && !this.ended) {
          this.ended = true;
          this.paused = true;
          this.timeMs = this.duration > 0 ? Math.round(this.duration * 1000) : this.timeMs;
          this.emit('ended');
        }
        break;
      case 'error':
        this.error = e.message;
        this.emit('error');
        break;
      case 'tracks': this.emit('tracks'); break;
      default: break;
    }
  }

  // ─── Extras for the controls ─────────────────────────────────────────────────

  tracks(): Promise<VlcTracks> {
    return this.plugin.tracks().then(t => ({
      audio: t.audio ?? [], audioId: t.audioId ?? -1, subtitles: t.subtitles ?? [], subtitleId: t.subtitleId ?? -1
    }));
  }
  setAudioTrack(id: number) { return this.plugin.setAudioTrack({ id }); }
  setSubtitleTrack(id: number) { return this.plugin.setSubtitleTrack({ id }); }
  addSubtitle(url: string) { return this.plugin.addSubtitle({ url }); }
  setRect(r: VlcRect) { return this.plugin.setRect(r); }
  setVisible(visible: boolean) { return this.plugin.setVisible({ visible }); }
  // The picture on screen, saved to the phone's Pictures; resolves with where it went
  saveFrame(): Promise<{ name: string }> { return this.plugin.saveFrame(); }

  private async release() {
    try { await this.listener?.remove(); } catch { /* gone already */ }
    this.listener = null;
    if (this.opened) { this.opened = false; try { await this.plugin.close(); } catch { /* gone already */ } }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.seekTimer) clearTimeout(this.seekTimer);
    this.seekTimer = null;
    this.ready = false;
    await this.release();
  }
}

// Keeps the native picture on `el` as the page scrolls, resizes and rotates, and hides it when the page puts something over it
// (a menu, a dialog) or leaves the screen: the page has a hole where the picture is, which would show the picture through them.
// `onRect` hears where the picture is (null: it is hidden), so the page can open its hole and put its controls there.
export function followRect(el: HTMLElement, video: NativeVideo, win: Window = window, onRect?: (r: VlcRect | null) => void): () => void {
  let raf = 0, stopped = false;
  let last = '', shown: boolean | null = null;
  const covered = () => win.document.hidden || !!win.document.querySelector('[aria-modal="true"]');
  const frame = () => {
    if (stopped) return;
    const r = el.getBoundingClientRect();
    const onScreen = r.width > 8 && r.height > 8 && r.bottom > 0 && r.top < win.innerHeight && r.right > 0 && r.left < win.innerWidth;
    const visible = onScreen && !covered();
    if (visible !== shown) {
      shown = visible;
      void video.setVisible(visible).catch(() => {});
      if (!visible) { last = ''; onRect?.(null); }
    }
    if (visible) {
      const key = `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
      if (key !== last) {
        last = key;
        const rect = { x: r.left, y: r.top, w: r.width, h: r.height };
        void video.setRect(rect).catch(() => {});
        onRect?.(rect);
      }
    }
    raf = win.requestAnimationFrame(frame);
  };
  raf = win.requestAnimationFrame(frame);
  return () => { stopped = true; win.cancelAnimationFrame(raf); onRect?.(null); };
}
