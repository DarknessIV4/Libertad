// Screen sharing between Libertad clients in the same channel. Mumble has no video, so the
// picture goes directly from the sharer to each viewer over WebRTC; only the setup messages
// travel through the Mumble server (as plugin data, see core/share-signal.ts). The server has
// checked the sender's certificate, so a stream is known to come from that user.
import { SHARE, SHARE_DATA_ID, encodeShare, ShareAssembler, type ShareType } from '../core/share-signal.ts';
import { pluginDataSupported, type User } from '../core/client.ts';
import type { Session } from './session.svelte.ts';
import { desktop } from './native.ts';
import { isAndroid } from './platform.ts';
import { rtcConfig, gathered, unmaskLocal, describeIce, explainFailure } from './ice.ts';
import { store } from './settings.svelte.ts';
import { rateStun } from './stun-pick.ts';
import { fastestAnswer } from '../core/ice-diagnose.ts';
import { ui } from './ui.svelte.ts';
import { sounds } from './audio/sounds.svelte.ts';
import { soundInfo, captureSound, releaseSound, type SoundInfo } from './share-sound.ts';
import { NO_CAP, parseCap, capFps, capScale, isCapped, type ViewerCap } from './stream-quality.ts';
import { androidVideo } from './android-capture.ts';
import { codecOrder } from '../core/codec-ladder.ts';
import { av1OnGpu } from './hw-codec.ts';
import { limits } from '../core/seats.ts';
import { SWARM_LABEL } from '../core/swarm-frames.ts';
import { encodeCaps, parseCaps, pathFor, type Encoding } from '../core/swarm-caps.ts';
import { decodeRoster, type Roster } from '../core/swarm-roster.ts';
import { SwarmHost } from './swarm-host.ts';
import { SwarmViewer } from './swarm-viewer.ts';
import { canDecode } from './swarm-decoder.ts';
import { swarmNotice } from './swarm-notice.ts';
import { mayRelay, swarmForwardKbps, swarmKilled } from './relay-eligibility.ts';
import { RawSender, RawReceiver, RAW_LABEL, rawDecodable, type Row } from './raw-video.ts';

// Direct connections: every one is a separate upload from the sharer. The limit is computed in core/seats.ts (8 when the swarm
// is off, one in a friend call, and less when seats are kept for the seeds of a swarm).
// Cameras watched at once; each is a download and a decoder
const MAX_CAMERAS = 12;
// Screens watched at once; a screen is much heavier than a camera
const MAX_SCREENS = 4;
// What the person can choose for their own stream (Share dialog); each value is really applied
export const SHARE_BITRATES = [2, 4, 8, 16, 32, 64]; // Mbit/s, an upper limit
export const SHARE_HEIGHTS = [480, 720, 1080, 1440, 2160]; // picture height in pixels
export const SHARE_FPS = [30, 60, 120];
export const SHARE_MODES = { fps: 'Prefer FPS', quality: 'Prefer quality' } as const;
export type ShareMode = keyof typeof SHARE_MODES;
export interface ShareSettings { bitrate: number; height: number; fps: number; mode: ShareMode }

// The stored choices, forced onto the offered values (older or edited settings may hold others)
const nearest = (list: number[], v: number) => list.reduce((a, b) => Math.abs(b - v) < Math.abs(a - v) ? b : a);
export function shareSettings(): ShareSettings {
  const s = store.settings;
  return {
    bitrate: nearest(SHARE_BITRATES, Number(s.shareBitrate)),
    height: nearest(SHARE_HEIGHTS, Number(s.shareHeight)),
    fps: nearest(SHARE_FPS, Number(s.shareFps)),
    mode: s.shareMode === 'fps' ? 'fps' : 'quality'
  };
}

// Camera wishes for getUserMedia
export function cameraConstraints(): MediaTrackConstraints {
  const q = shareSettings();
  return { width: { ideal: Math.round(q.height * 16 / 9) }, height: { ideal: q.height }, frameRate: { ideal: q.fps } };
}

// Opus is negotiated as mono speech by default; shared sound is stereo and often music
const stereo = (sdp: string) => sdp.replace(/a=fmtp:(\d+) ([^\r\n]*useinbandfec=1[^\r\n]*)/g,
  (line, pt, rest) => rest.includes('stereo=1') ? line : `a=fmtp:${pt} ${rest};stereo=1;sprop-stereo=1;maxaveragebitrate=192000`);

// A new connection starts guessing its capacity at about 300 kbit/s and climbs slowly from there,
// so a picture starts blurry and stutters for a long time. Chromium takes a start and a floor from
// the video codec lines of the description; the sharer's choice goes into the offer and the
// viewer repeats it in the answer, which is what the sending side reads.
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
interface Rates { start: number; min: number; max: number } // kbit/s
function ratesFor(mbit: number): Rates {
  const max = mbit * 1000;
  return { start: clamp(Math.round(max / 2), 1500, 8000), min: clamp(Math.round(max / 8), 500, 2000), max };
}
function ratesOf(sdp: string): Rates | null {
  const get = (k: string) => Number(new RegExp(`x-google-${k}-bitrate=(\\d+)`).exec(sdp)?.[1]);
  const start = get('start'), min = get('min'), max = get('max');
  return start && max ? { start, min: min || 500, max } : null;
}
function tuneVideo(sdp: string, r: Rates): string {
  const extra = `x-google-start-bitrate=${r.start};x-google-min-bitrate=${r.min};x-google-max-bitrate=${r.max}`;
  const lines = sdp.split('\r\n');
  const out: string[] = [];
  let video = false;
  // The payload types of the real codecs of the video section (not retransmission or redundancy)
  const pts = new Set<string>();
  lines.forEach(l => {
    if (l.startsWith('m=')) video = l.startsWith('m=video');
    const m = video && /^a=rtpmap:(\d+) (VP8|VP9|H264|AV1|H265)\//.exec(l);
    if (m) pts.add(m[1]);
  });
  video = false;
  const done = new Set<string>();
  for (const l of lines) {
    if (l.startsWith('m=')) video = l.startsWith('m=video');
    const fmtp = video && /^a=fmtp:(\d+) /.exec(l);
    if (fmtp && pts.has(fmtp[1]) && !l.includes('x-google-start-bitrate')) { out.push(`${l};${extra}`); done.add(fmtp[1]); continue; }
    out.push(l);
    const rtp = video && /^a=rtpmap:(\d+) /.exec(l);
    // A codec without a parameter line gets one right after its name
    if (rtp && pts.has(rtp[1]) && !lines.some(x => x.startsWith(`a=fmtp:${rtp[1]} `))) out.push(`a=fmtp:${rtp[1]} ${extra}`);
  }
  return out.join('\r\n');
}

// Dynamic FPS: a screen that shows nothing new for this long is sent at 1 frame per second
const IDLE_MS = 2000;
const IDLE_FPS = 1;
// A small copy of every few frames is compared; it must be large enough that typing a letter shows
const MOTION_W = 384, MOTION_H = 216;
function differs(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    // Two pixels, so that one flickering pixel (a blinking caret's edge) does not count as motion
    if (d > 16 && ++n >= 2) return true;
  }
  return false;
}

// What a stream shows. Sent along with the announcement, so others see the right icon.
export type ShareKind = 'screen' | 'camera';

export interface Watching {
  host: Session;
  session: number;
  kind: ShareKind;
  stream: MediaStream | null;
  state: 'connecting' | 'live' | 'failed';
  // A camera that came on by itself because its owner is in our room. It goes when one of us leaves
  // the room; a stream the person asked for (a click on the indicator) stays until they stop it.
  auto?: boolean;
  // Who watches this stream, as the sharer tells us (session ids, ourselves among them)
  viewers?: number[];
}

class ScreenShare {
  // The server we are sharing on, and what we send
  host = $state.raw<Session | null>(null);
  stream = $state.raw<MediaStream | null>(null);
  kind = $state<ShareKind>('screen');
  // Show our own camera mirrored to ourselves, as a mirror would. Not a camera pointing away
  // from us (a phone's back camera), and never what the others get.
  mirror = $state(false);
  // How many cameras this device has; with more than one there is something to switch to
  cameras = $state(0);
  switching = $state(false);
  viewers = $state(0);
  // Who they are (session ids), for showing the people watching us
  viewerSessions = $state.raw<number[]>([]);
  // Streams we receive: several screens and cameras at once, from one server
  watches = $state.raw<Watching[]>([]);
  // People whose camera we chose not to see, by certificate (or name); until the app restarts
  hidden = $state<Record<string, boolean>>({});
  error = $state('');
  // The large picture is in a window of its own; the main window keeps only a bar for it
  poppedOut = $state(false);
  // Counts the times we went to look at someone else's screen while sharing our own: the stage
  // then puts our own picture aside (it keeps being shared)
  asideRequest = $state(0);
  // What we look at ourselves while sharing a screen: the same picture at a lower frame rate. Showing
  // 1080p at 60 frames per second in the page costs the processor as much as sending it does.
  preview = $state.raw<MediaStream | null>(null);
  // Dynamic FPS: the picture has not changed for a while, so only a trickle is sent
  private idle = false;
  private stopMotion: (() => void) | null = null;
  private codecPick: Promise<string | null> | null = null;
  // The server the start dialog is open for
  dialog = $state.raw<Session | null>(null);
  private usesVirtualMic = false;
  private cfg: ShareSettings = shareSettings();
  // The sound of a screen share can be switched on and off while it runs (the screen button's menu). What can capture it here
  // (null for a camera, or before it is known), what is being sent now ('' none, 'all', or 'app:<name>'), and the screen or window
  // that was picked (some systems tie the sound to it)
  sound = $state.raw<SoundInfo | null>(null);
  soundChoice = $state('');
  soundBusy = $state(false);
  private sourceId = '';
  private soundReady: Promise<void> = Promise.resolve();

  private peers = new Map<number, RTCPeerConnection>();
  private watchPcs = new Map<number, RTCPeerConnection>();
  private watchTimers = new Map<number, ReturnType<typeof setTimeout>>();
  // What was done about a stream that would not connect (STUN servers rated, one switched to, reconnecting), shown under the error
  stunNotes = $state<Record<number, { busy: boolean; lines: string[] }>>({});
  private stunTried = new Set<number>();
  private assemblers = new WeakMap<Session, ShareAssembler>();
  // Viewers whose connection came up, so leaving is only announced for those
  private live = new Set<number>();
  // When we entered the channel: streams already running there are not announced with a sound
  private enteredAt = new WeakMap<Session, number>();

  // Plugin data needs a 1.4 server; older ones would not pass the signals on
  supported(s: Session): boolean {
    void s.tick; // reactive: the server version can arrive after login
    return !!s.client && pluginDataSupported(s.client.serverVersionNum) && typeof RTCPeerConnection !== 'undefined';
  }

  private rtcConfig(): Promise<RTCConfiguration> {
    return rtcConfig();
  }

  private others(s: Session): number[] {
    const self = s.client?.self;
    if (!self) return [];
    return [...s.client!.users.values()].filter(u => u.session !== self.session && u.channelId === self.channelId).map(u => u.session);
  }

  // Everybody on the server: who is sharing is shown on their name in every room, so these
  // announcements are not kept to the channel (watching itself still is)
  private everyone(s: Session): number[] {
    const self = s.client?.self;
    if (!self) return [];
    return [...s.client!.users.values()].filter(u => u.session !== self.session).map(u => u.session);
  }

  private inMyChannel(s: Session, session: number): boolean {
    const self = s.client?.self;
    return !!self && s.client!.users.get(session)?.channelId === self.channelId;
  }

  // Cross-room watching: with it off, what we share is for our own room only
  private crossRoom(): boolean { return store.settings.shareCrossRoom !== false; }
  private allowed(s: Session, session: number): boolean { return this.crossRoom() || this.inMyChannel(s, session); }

  // Tell the server who may see our stream: everybody, or only our room (the others are told it is off,
  // and any of them already watching is cut off)
  private announce(s: Session): void {
    if (this.host !== s) return;
    const all = this.everyone(s);
    const yes = all.filter(id => this.allowed(s, id));
    const no = all.filter(id => !yes.includes(id));
    this.send(s, yes, SHARE.on, this.kind);
    this.send(s, no, SHARE.off);
    for (const id of no) { this.forget(id); this.dropPeer(id); }
  }

  // The switch in the sharing dialog was changed
  applyCrossRoom(): void {
    if (this.host?.client) this.announce(this.host);
  }

  private async send(s: Session, to: number[], type: ShareType, text?: string): Promise<void> {
    if (!to.length) return;
    // The setup messages skip the queue that paces plugin data: they are a handful of packets, and
    // waiting behind chat or other plugin data delays the start of the picture
    const urgent = type === SHARE.offer || type === SHARE.answer || type === SHARE.watch || type === SHARE.swarmOffer || type === SHARE.swarmAnswer;
    for (const packet of await encodeShare(type, text)) s.client?.sendPluginData(to, SHARE_DATA_ID, packet, { priority: urgent });
  }

  // Sharer and viewer connect directly, so each learns the other's address; say so once
  private notice(): Promise<boolean> {
    if (store.settings.shareNoticeSeen) return Promise.resolve(true);
    return new Promise(resolve => {
      let answered = false;
      ui.prompt = {
        title: 'Screen sharing', label: '', confirm: 'Continue', input: 'none',
        text: 'Screen sharing connects you directly to the people watching. You see each other\'s IP address. Any Libertad user on this server can watch a stream from another room by clicking its indicator.',
        onsubmit: () => { answered = true; store.settings.shareNoticeSeen = true; store.saveSettings(); resolve(true); },
        oncancel: () => { if (!answered) resolve(false); }
      };
    });
  }

  // Opens the dialog where the source, the sound and the quality are chosen
  // kind: which menu it is. The screen, the camera and Watch Together each have their own. Opening one
  // while another runs is fine: the running one ends when the new one starts.
  dialogKind = $state<'screen' | 'camera' | 'watch'>('screen');
  async start(s: Session, kind: 'screen' | 'camera' | 'watch' = 'screen'): Promise<void> {
    if (this.dialog || !this.supported(s) || !(await this.notice())) return;
    this.error = '';
    this.dialogKind = kind;
    this.dialog = s;
  }

  // The dialog hands over what it captured
  go(s: Session, stream: MediaStream, usesVirtualMic: boolean, kind: ShareKind = 'screen', extra: { soundChoice?: string; sourceId?: string } = {}): void {
    this.dialog = null;
    // Disconnected while the dialog was open
    if (!s.client) {
      stream.getTracks().forEach(t => t.stop());
      if (usesVirtualMic) desktop?.shareAudioStop();
      return;
    }
    // One session at a time: the screen or camera that was on makes way
    if (this.stream) this.stop();
    // What was chosen when sharing started holds for the whole stream
    this.cfg = shareSettings();
    for (const t of stream.getVideoTracks()) {
      // The dialog may have captured before the frame rate was changed there
      t.applyConstraints({ frameRate: { ideal: this.cfg.fps } }).catch(() => {});
      // Prefer FPS: motion, the encoder favours smoothness. Prefer quality: detail, it favours sharp text.
      t.contentHint = kind === 'camera' || this.cfg.mode === 'fps' ? 'motion' : 'detail';
      // The system's "stop sharing" control
      t.addEventListener('ended', () => this.stop());
    }
    this.usesVirtualMic = usesVirtualMic;
    this.sourceId = extra.sourceId ?? '';
    this.soundChoice = stream.getAudioTracks().length ? (extra.soundChoice || 'all') : '';
    this.sound = null;
    this.soundBusy = false;
    // Known a moment later; a viewer's connection waits for it (offerTo) so it is made with room for sound
    this.soundReady = kind === 'screen'
      ? soundInfo().then(i => { if (this.stream === stream) this.sound = i; }).catch(() => {})
      : Promise.resolve();
    this.kind = kind;
    this.mirror = kind === 'camera' && stream.getVideoTracks()[0]?.getSettings().facingMode !== 'environment';
    this.cameras = 0;
    if (kind === 'camera') navigator.mediaDevices.enumerateDevices().then(d => { this.cameras = d.filter(x => x.kind === 'videoinput').length; }).catch(() => {});
    this.host = s;
    this.stream = stream;
    this.syncRaw();
    this.idle = false;
    this.codecPick = null;
    if (kind === 'screen') {
      this.preview = this.makePreview(stream);
      if (store.settings.shareDynamicFps) this.watchMotion(stream);
    }
    this.announce(s);
    s.setSharing(s.client.session!, kind);
    sounds.play('shareStarted');
    if (kind === 'screen') void this.startSwarm(s, stream);
  }

  // A screen share whose sound can be switched while it runs
  canSound(): boolean {
    return !!this.stream && this.kind === 'screen' && !!this.sound && this.sound.audio !== 'none';
  }

  // Sound on, off, or another program's, without starting the share again. choice: '' none, 'all', or 'app:<name>'.
  // Viewers keep their connection: the sound goes through the audio line every offer already has.
  async setSound(choice: string): Promise<void> {
    const stream = this.stream;
    if (!stream || !this.canSound() || this.soundBusy) return;
    this.soundBusy = true;
    this.error = '';
    const info = this.sound!;
    const audioSenders = () => [...this.peers.values()].flatMap(pc => pc.getTransceivers().filter(t => t.receiver.track.kind === 'audio').map(t => t.sender));
    try {
      // What is sent now goes first (a capture that is replaced has to end before the next one starts)
      const old = stream.getAudioTracks();
      if (old.length) {
        await Promise.all(audioSenders().map(x => x.replaceTrack(null).catch(() => {})));
        for (const t of old) { stream.removeTrack(t); t.stop(); }
        this.swarm?.setAudio(null);
        const virtual = this.usesVirtualMic;
        this.usesVirtualMic = false;
        await releaseSound(info, virtual);
        this.soundChoice = '';
      }
      if (!choice) return;
      const got = await captureSound(info, choice, this.sourceId);
      // Stopped sharing while the capture was starting
      if (this.stream !== stream) {
        got.track.stop();
        await releaseSound(info, got.usesVirtualMic);
        return;
      }
      this.usesVirtualMic = got.usesVirtualMic;
      stream.addTrack(got.track);
      this.swarm?.setAudio(got.track);
      got.track.addEventListener('ended', () => { if (stream.getAudioTracks().includes(got.track)) void this.setSound(''); });
      const senders = audioSenders();
      const failed = (await Promise.all(senders.map(x => x.replaceTrack(got.track).then(() => false, () => true)))).filter(Boolean).length;
      this.soundChoice = choice;
      if (failed) this.error = 'Some viewers did not get the sound. They can leave and watch again.';
    } catch (e) {
      const name = (e as Error).name;
      // Not choosing anything in the browser's picker is not an error
      if (name !== 'NotAllowedError' && name !== 'AbortError') this.error = `Could not share the sound: ${(e as Error).message}`;
      this.soundChoice = '';
    } finally {
      this.soundBusy = false;
    }
  }

  // The next camera of this device (front and back on a phone), without interrupting the stream
  async switchCamera(): Promise<void> {
    const stream = this.stream;
    const old = stream?.getVideoTracks()[0];
    if (!stream || !old || this.kind !== 'camera' || this.switching) return;
    this.switching = true;
    this.error = '';
    const open = (deviceId: string) => navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, ...cameraConstraints() }
    }).catch(() => navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: deviceId } } }));
    try {
      const ids = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput').map(d => d.deviceId);
      this.cameras = ids.length;
      const current = old.getSettings().deviceId ?? '';
      const next = ids[(ids.indexOf(current) + 1) % ids.length];
      if (ids.length < 2 || !next || next === current) return;
      let fresh: MediaStream;
      try {
        // Computers can have both open for a moment, which keeps the picture going
        fresh = await open(next);
      } catch {
        // A phone opens one camera at a time, so the old one has to go first
        old.stop();
        try {
          fresh = await open(next);
        } catch (e) {
          // Could not get the other one: back to the camera we had
          fresh = await open(current).catch(() => { throw e; });
          this.error = `Could not switch the camera: ${(e as Error).message}`;
        }
      }
      // Stopped sharing in the meantime
      if (this.stream !== stream) return fresh.getTracks().forEach(t => t.stop());
      const track = fresh.getVideoTracks()[0];
      track.contentHint = this.cfg.mode === 'fps' ? 'motion' : 'detail';
      track.addEventListener('ended', () => { if (this.stream?.getVideoTracks()[0] === track) this.stop(); });
      // Viewers keep their connection; only the picture changes
      for (const pc of this.peers.values()) {
        for (const sender of pc.getSenders()) {
          if (sender.track !== old) continue;
          await sender.replaceTrack(track).catch(e => { this.error = `A viewer did not get the new camera: ${(e as Error).message}`; });
        }
      }
      old.stop();
      this.stream = new MediaStream([track, ...stream.getAudioTracks()]);
      this.mirror = track.getSettings().facingMode !== 'environment';
    } catch (e) {
      this.error = `The camera stopped: ${(e as Error).message}`;
      this.stop();
    } finally {
      this.switching = false;
    }
  }

  private makePreview(stream: MediaStream): MediaStream | null {
    try {
      const track = stream.getVideoTracks()[0]?.clone();
      if (!track) return null;
      // Frames are thinned out for this copy only; what is sent keeps the chosen rate
      track.applyConstraints({ frameRate: { ideal: 15, max: 20 } }).catch(() => {});
      return new MediaStream([track]);
    } catch {
      return null;
    }
  }

  // Looks at the frames we capture (not at what the page shows, which stops while the window is
  // minimised) and tells the encoders to slow down when nothing has changed for IDLE_MS
  private watchMotion(stream: MediaStream): void {
    const track = stream.getVideoTracks()[0];
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<{ close(): void }> } }).MediaStreamTrackProcessor;
    if (!track || !Processor || typeof OffscreenCanvas === 'undefined') return;
    const ctx = new OffscreenCanvas(MOTION_W, MOTION_H).getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const reader = new Processor({ track }).readable.getReader();
    let prev: Uint8ClampedArray | null = null;
    let lastLook = 0;
    let changedAt = Date.now();
    let stopped = false;
    const timer = setInterval(() => { if (!stopped && !this.idle && Date.now() - changedAt >= IDLE_MS) this.setIdle(true); }, 250);
    void (async () => {
      while (!stopped) {
        const { done, value: frame } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done || !frame) break;
        const now = performance.now();
        if (!stopped && now - lastLook >= 66) {
          lastLook = now;
          try {
            ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0, MOTION_W, MOTION_H);
            const cur = ctx.getImageData(0, 0, MOTION_W, MOTION_H).data;
            if (prev && differs(prev, cur)) {
              changedAt = Date.now();
              if (this.idle) this.setIdle(false);
            }
            prev = cur;
          } catch { /* a frame that cannot be read counts as nothing */ }
        }
        frame.close();
      }
    })();
    this.stopMotion = () => { stopped = true; clearInterval(timer); reader.cancel().catch(() => {}); };
  }

  private setIdle(idle: boolean): void {
    if (this.idle === idle) return;
    this.idle = idle;
    this.swarm?.setIdle(idle);
    for (const viewer of this.peers.keys()) this.reshape(viewer);
  }

  // The frame rate and size we send one viewer: our own choice, lowered by his
  private reshape(viewer: number): void {
    const pc = this.peers.get(viewer);
    if (!pc) return;
    const cap = this.caps.get(viewer);
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      const params = sender.getParameters();
      if (!params.encodings?.length) continue;
      const sourceHeight = sender.track.getSettings().height ?? this.cfg.height;
      for (const enc of params.encodings) {
        enc.maxFramerate = capFps(this.idle ? IDLE_FPS : this.cfg.fps, cap);
        enc.scaleResolutionDownBy = capScale(sourceHeight, this.cfg.height, cap);
      }
      sender.setParameters(params).catch(() => {});
    }
  }

  // Encoding 1080p60 on the processor is what makes the computer hot. If this machine has a video
  // encoder in the graphics card for one of the codecs, that codec goes first in the offer (the
  // viewer takes the first one it can decode, so nothing breaks when it cannot).
  private hardwareCodec(): Promise<string | null> {
    return this.codecPick ??= (async () => {
      const caps = (navigator as unknown as { mediaCapabilities?: { encodingInfo(c: unknown): Promise<{ supported: boolean; powerEfficient: boolean }> } }).mediaCapabilities;
      if (!caps) return null;
      const c = this.cfg;
      // The Android WebView does not report its MediaCodec encoder as power efficient, but H.264 is the one it can do in hardware
      // (it is not offered at all when the phone has none, and then the default order stays)
      if (isAndroid()) return 'video/H264';
      // AV1 was asked for and the graphics card has an AV1 encoder: direct connections use it too (WebRTC's own report is often
      // "not efficient" for AV1 on a card that can do it). Viewers that cannot decode it get the next codec automatically.
      if (store.settings.shareAv1 && await av1OnGpu(c.height, c.fps, c.bitrate)) return 'video/AV1';
      for (const mime of codecOrder(!!store.settings.shareAv1)) {
        try {
          const info = await caps.encodingInfo({ type: 'webrtc', video: { contentType: mime, width: Math.round(c.height * 16 / 9), height: c.height, bitrate: c.bitrate * 1_000_000, framerate: c.fps } });
          if (info.supported && info.powerEfficient) return mime;
        } catch { /* not a codec this browser knows */ }
      }
      return null;
    })();
  }

  private release(): void {
    this.stopSwarm();
    this.stopMotion?.();
    this.stopMotion = null;
    this.preview?.getTracks().forEach(t => t.stop());
    this.preview = null;
    this.idle = false;
    this.dropPeers();
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
    this.host = null;
    if (this.usesVirtualMic) desktop?.shareAudioStop();
    this.usesVirtualMic = false;
    this.sound = null;
    this.soundChoice = '';
    this.soundBusy = false;
  }

  stop(): void {
    const s = this.host;
    if (this.stream) sounds.play('shareStopped');
    if (s?.client) {
      this.send(s, this.everyone(s), SHARE.off);
      if (s.client.session != null) s.setSharing(s.client.session, false);
    }
    this.release();
  }

  // What each viewer asked to receive at most (his own cap, kept while he watches); and what we asked of
  // the streams we watch, shown by their menu
  private caps = new Map<number, ViewerCap>();
  quality = $state<Record<number, ViewerCap>>({});

  // Android screen share only: viewers that can decode the phone's H.264 themselves get it as it is, over a data channel
  // (raw-video.ts), which is far lighter for the phone than a video track. Everyone else, and anyone who asked for a capped
  // picture, gets the ordinary video track; a viewer that cannot show the raw stream asks for that one.
  private rawCapable = new Set<number>();
  private rawSenders = new Map<number, RawSender>();
  private rawReceivers = new Map<number, RawReceiver>();
  // Streams we watch that failed as raw: they stay on the video track
  private rawOff = new Set<number>();

  // The swarm (spec: AV1 and peer-assisted streaming). Ours, when we share and it is on; and one per stream we watch.
  private swarm: SwarmHost | null = null;
  private swarmTimer: ReturnType<typeof setInterval> | null = null;
  private uplinkBps: number | null = null;
  private swarmViews = new Map<number, SwarmViewer>();
  // The video and sound of a stream we watch (shared by the direct connection that carries the sound and the swarm that carries the picture)
  private swarmOuts = new Map<number, MediaStream>();
  private seedChannels = new Map<number, RTCDataChannel>();
  // What the person chose for a sharer's swarm this time: take part, or watch directly
  private swarmChoice = new Map<number, 'allow' | 'direct'>();
  // Streams where the swarm did not work: they stay direct
  private swarmOff = new Set<number>();
  // Why a stream we watch is direct although a swarm was possible (shown in the stats), and why our own swarm is not running
  private swarmWhy = new Map<number, string>();
  private swarmStatus = '';
  // Resolves when our swarm is up, or turned out not to be possible: a viewer that asks before that waits for it
  private swarmReady: Promise<void> = Promise.resolve();
  private swarmRetries = new Map<number, ReturnType<typeof setInterval>>();
  // Whether this device can decode what a swarm sends, asked once
  private encodings: Promise<Encoding[]> | null = null;

  private forget(viewer: number): void {
    this.caps.delete(viewer);
    this.rawCapable.delete(viewer);
    this.swarm?.remove(viewer);
  }

  private wantsRaw(viewer: number): boolean {
    return this.kind === 'screen' && this.rawCapable.has(viewer) && androidVideo.active() && !isCapped(this.caps.get(viewer));
  }

  // The preview is all the canvas has to show when every viewer gets the encoder's frames directly
  private syncRaw(): void {
    androidVideo.setFullRate(this.peers.size > this.rawSenders.size);
  }

  private dropPeers(): void {
    for (const pc of this.peers.values()) pc.close();
    this.peers.clear();
    for (const tx of this.rawSenders.values()) tx.close();
    this.rawSenders.clear();
    this.rawCapable.clear();
    this.caps.clear();
    this.live.clear();
    this.viewers = 0;
    this.viewerSessions = [];
  }

  private dropPeer(session: number, keepSwarm = false): void {
    // A connection that went away takes its viewer out of the swarm (a seed that failed is replaced by needSeed)
    if (!keepSwarm) this.swarm?.remove(session);
    this.peers.get(session)?.close();
    this.peers.delete(session);
    this.rawSenders.get(session)?.close();
    this.rawSenders.delete(session);
    if (this.live.delete(session)) sounds.play('viewerLeft');
    this.setViewers();
  }

  private demoteSeed(viewer: number): void {
    this.dropPeer(viewer, true);
    this.swarm?.demote(viewer);
  }

  // Who watches us: kept here and told to the viewers, who show it on their indicator
  private setViewers(): void {
    this.viewers = this.peers.size;
    this.syncRaw();
    this.viewerSessions = [...this.peers.keys()];
    const s = this.host;
    if (s?.client && this.viewerSessions.length) void this.send(s, this.viewerSessions, SHARE.viewers, JSON.stringify(this.viewerSessions));
  }

  // The first screen being watched, if any
  get watching(): Watching | null {
    return this.watches.find(w => w.kind === 'screen') ?? null;
  }
  watchOf(session: number): Watching | undefined {
    return this.watches.find(w => w.session === session);
  }

  // Cameras come on by themselves, like in a video call, once the note about IP addresses was
  // confirmed; each person's can be hidden, and the whole thing switched off
  get cams(): boolean {
    return store.settings.autoCameras;
  }
  private who(s: Session, session: number): string {
    const u = s.client?.users.get(session);
    return u ? u.hash || `name:${u.name}` : '';
  }
  isHidden(s: Session, session: number): boolean {
    return !!this.hidden[this.who(s, session)];
  }
  hideCamera(s: Session, session: number, hide: boolean): void {
    const key = this.who(s, session);
    if (!key) return;
    if (hide) { this.hidden[key] = true; this.unwatch(session); }
    else { delete this.hidden[key]; this.watch(s, session); }
  }
  private autoWatch(s: Session, session: number): void {
    if (this.cams && store.settings.shareNoticeSeen && this.inMyChannel(s, session) && s.sharing[session] === 'camera' && !this.isHidden(s, session)) void this.watch(s, session, true);
  }

  // Whether the room somebody is in lets us in. Watching from another room is allowed, but not
  // into a room the server keeps us out of (the server cannot enforce it for a stream, this is
  // the client being polite).
  private roomOpen(s: Session, session: number): boolean {
    const u = s.client?.users.get(session);
    const ch = u && s.client?.channels.get(u.channelId);
    return !ch || ch.canEnter;
  }

  // From any room of the server: click the indicator of someone who shares and the stream comes to
  // wherever we are. auto: started by the app (cameras of our own room), not by the person.
  async watch(s: Session, session: number, auto = false): Promise<void> {
    const kind = s.sharing[session];
    if (!this.supported(s) || !kind || this.watchOf(session)) return;
    if (!auto && !this.roomOpen(s, session)) {
      this.error = 'You are not allowed in that room, so you cannot watch from it.';
      return;
    }
    if (!(await this.notice())) return;
    // Streams from another server make way; screens and cameras of this one add up
    for (const w of this.watches) if (w.host !== s) this.unwatch(w.session);
    if (kind === 'camera' && this.watches.filter(w => w.kind === 'camera').length >= MAX_CAMERAS) return;
    if (kind === 'screen' && this.watches.filter(w => w.kind === 'screen').length >= MAX_SCREENS) {
      this.error = `You can watch up to ${MAX_SCREENS} screens at once. Stop watching one first.`;
      return;
    }
    if (!s.sharing[session] || this.watchOf(session)) return;
    // Asking for it shows it again
    delete this.hidden[this.who(s, session)];
    this.watches = [...this.watches, { host: s, session, kind, stream: null, state: 'connecting', ...(auto ? { auto: true } : {}) }];
    if (kind === 'screen' && this.stream && this.kind === 'screen' && this.host === s) this.asideRequest++;
    void this.askWatch(s, session);
    this.watchTimers.set(session, setTimeout(() => this.setWatchState(session, 'failed'), 20000));
  }

  // Asks the sharer to start (or restart) sending. A screen is asked for as the sharer's own H.264 when this device can decode
  // it (the sharer only does that for an Android screen share); raw: false asks for the ordinary video track.
  private async askWatch(s: Session, session: number, raw?: boolean): Promise<void> {
    const want = raw ?? (s.sharing[session] === 'screen' && !this.rawOff.has(session) && !isCapped(this.quality[session]) && await rawDecodable());
    // A screen can also come through the swarm: say what this device can decode, and whether the person accepted the notice
    const choice = this.swarmChoice.get(session);
    const encs = s.sharing[session] === 'screen' && s.kind === 'server' && !swarmKilled() && !this.swarmOff.has(session) && choice !== 'direct' && !isCapped(this.quality[session]) ? await this.decodable() : [];
    if (s.sharing[session] === 'screen' && !this.swarmViews.has(session)) {
      const why = s.kind !== 'server' ? 'not on a server' : swarmKilled() ? 'switched off with Libertad.swarm = off'
        : this.swarmOff.has(session) ? this.swarmWhy.get(session) ?? 'it did not work here before'
        : choice === 'direct' ? 'you chose to watch directly'
        : isCapped(this.quality[session]) ? 'you asked for a smaller picture, which cannot be shared'
        : !encs.length ? 'this device cannot decode AV1 or H.264 with WebCodecs' : '';
      if (why) this.swarmWhy.set(session, why); else if (!this.swarmOff.has(session)) this.swarmWhy.delete(session);
    }
    const text = encodeCaps({ raw: !!want, enc: encs, swarm: encs.length > 0, consent: encs.length > 0 && choice === 'allow' });
    this.send(s, [session], SHARE.watch, text === '{}' ? undefined : text);
  }

  // The raw stream does not work here (decoder trouble, or it never started): the same stream again as a video track
  private rawFallback(s: Session, session: number): void {
    const w = this.watchOf(session);
    if (!w || w.host !== s) return;
    this.rawOff.add(session);
    this.rawReceivers.get(session)?.close();
    this.rawReceivers.delete(session);
    clearTimeout(this.watchTimers.get(session));
    this.watchTimers.set(session, setTimeout(() => this.setWatchState(session, 'failed'), 20000));
    void this.askWatch(s, session, false);
  }

  // One stream, or all of them
  unwatch(session?: number): void {
    for (const w of this.watches) {
      if (session != null && w.session !== session) continue;
      if (w.host.client) this.send(w.host, [w.session], SHARE.leave);
      this.endWatch(w.session);
    }
  }

  // Ask the sharer to send us at most this much (for us alone: it also lowers what he uploads)
  setQuality(s: Session, session: number, cap: ViewerCap): void {
    if (!this.watchOf(session)) return;
    this.quality = { ...this.quality, [session]: cap };
    // A picture cut to a size or frame rate is made for one viewer, which the shared encode cannot do: it goes back to the direct stream
    if (isCapped(cap) && (this.swarmViews.has(session) || this.swarmChoice.get(session) === 'allow')) this.swarmFallback(s, session, 'capped');
    this.send(s, [session], SHARE.quality, JSON.stringify(cap));
  }
  qualityOf(session: number): ViewerCap {
    return this.quality[session] ?? NO_CAP;
  }

  private endWatch(session: number): void {
    if (session in this.quality) { const { [session]: _gone, ...rest } = this.quality; this.quality = rest; }
    clearTimeout(this.watchTimers.get(session));
    this.watchTimers.delete(session);
    this.watchPcs.get(session)?.close();
    this.watchPcs.delete(session);
    this.rawReceivers.get(session)?.close();
    this.rawReceivers.delete(session);
    this.rawOff.delete(session);
    this.stunTried.delete(session);
    this.clearNote(session);
    this.endSwarmView(session);
    this.swarmChoice.delete(session);
    this.swarmOff.delete(session);
    this.swarmWhy.delete(session);
    this.watches = this.watches.filter(w => w.session !== session);
  }

  private setWatchState(session: number, state: Watching['state'], stream?: MediaStream): void {
    const before = this.watchOf(session);
    if (!before) return;
    if (state !== 'connecting') { clearTimeout(this.watchTimers.get(session)); this.watchTimers.delete(session); }
    this.watches = this.watches.map(w => w.session === session ? { ...w, state, stream: stream ?? w.stream } : w);
    if (state === 'live') { this.stunTried.delete(session); this.clearNote(session); }
    // A stream that failed: with backup STUN servers on, rate them and switch (once per stream)
    if (state === 'failed' && before.state !== 'failed') void this.recoverStun(session);
  }

  private note(session: number, lines: string[], busy: boolean): void {
    this.stunNotes = { ...this.stunNotes, [session]: { busy, lines } };
  }
  private clearNote(session: number): void {
    if (!(session in this.stunNotes)) return;
    const { [session]: _gone, ...rest } = this.stunNotes;
    this.stunNotes = rest;
  }

  // A stream would not connect while a STUN server is set and "Try backup STUN servers" is on: every public server is rated on its own.
  // If the chosen one does not answer here, the fastest one that does is selected and the stream is asked for again. If it answers,
  // STUN is not what is wrong (a strict router or firewall in between), and that is said instead. Once per stream, so it cannot loop.
  private async recoverStun(session: number): Promise<void> {
    const chosen = store.settings.stunServer.trim();
    if (!chosen || store.settings.stunBackup === false || this.stunTried.has(session)) return;
    this.stunTried.add(session);
    const lines: string[] = ['Checking the STUN servers...'];
    this.note(session, lines, true);
    const { current, others } = await rateStun(chosen);
    const w = this.watchOf(session);
    if (!w) return;
    const rate = (r: { name: string; ok: boolean; ms?: number }) => r.ok ? `${r.name} ${r.ms} ms` : `${r.name} no answer`;
    const all = [current, ...others];
    const good = all.filter(r => r.ok).sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
    const bad = all.filter(r => !r.ok);
    lines.length = 0;
    lines.push(`Rated ${all.length} STUN servers: ${good.map(rate).join(', ') || 'none answered'}${bad.length && good.length ? `; no answer: ${bad.map(r => r.name).join(', ')}` : ''}.`);
    if (current.ok) {
      lines.push(`${current.name} answers here, so STUN is not the problem. A router or firewall is blocking the direct route; a relay server (Settings, Networking) is needed, or the person sharing may have to fix their STUN.`);
      this.note(session, lines, false);
      return;
    }
    const best = fastestAnswer(others);
    if (!best) {
      lines.push('No STUN server answered, so UDP to STUN is blocked on this network. A relay server (Settings, Networking) is needed.');
      this.note(session, lines, false);
      return;
    }
    store.settings.stunServer = best.url;
    store.saveSettings();
    lines.push(`${current.name} does not answer here. Switched to ${best.name} (${best.ms} ms). Connecting again...`);
    this.note(session, lines, true);
    await this.reconnect(w.host, session);
  }

  // The stream again from the start, with the STUN server now selected (the connection reads it when it is made)
  private async reconnect(s: Session, session: number): Promise<void> {
    this.endSwarmView(session);
    this.watchPcs.get(session)?.close();
    this.watchPcs.delete(session);
    this.rawReceivers.get(session)?.close();
    this.rawReceivers.delete(session);
    clearTimeout(this.watchTimers.get(session));
    this.watchTimers.set(session, setTimeout(() => this.setWatchState(session, 'failed'), 20000));
    this.setWatchState(session, 'connecting');
    await this.askWatch(s, session);
  }

  // All cameras on or off, remembered
  async setCams(s: Session, on: boolean): Promise<void> {
    if (on && (!this.supported(s) || !(await this.notice()))) return;
    store.settings.autoCameras = on;
    store.saveSettings();
    if (!on) {
      for (const w of this.watches) if (w.kind === 'camera') this.unwatch(w.session);
      return;
    }
    for (const session of Object.keys(s.sharing)) if (Number(session) !== s.client?.session) this.autoWatch(s, Number(session));
  }

  private gathered(pc: RTCPeerConnection): Promise<void> {
    return gathered(pc);
  }

  // seed: a viewer the swarm is fed through; it gets a connection with a data channel for the swarm and the sound, and no video track
  private async offerTo(s: Session, viewer: number, seed = false): Promise<void> {
    const stream = this.stream;
    if (!stream || this.host !== s) return;
    const config = await this.rtcConfig();
    await this.soundReady;
    if (this.stream !== stream || this.host !== s) return;
    this.dropPeer(viewer, true);
    // Seats (core/seats.ts): a seed has its own; the rest share what is left, which is every seat when the swarm is off
    const lim = this.seatLimits(s);
    const direct = this.swarm?.directCount ?? 0;
    if (seed ? this.peers.size >= Math.max(lim.directMax, 8) : this.peers.size - direct >= lim.legacy) return;
    const raw = !seed && this.wantsRaw(viewer);
    const pc = new RTCPeerConnection(config);
    this.peers.set(viewer, pc);
    this.setViewers();
    if (raw) {
      this.rawSenders.set(viewer, new RawSender(pc.createDataChannel(RAW_LABEL, { ordered: true, maxRetransmits: 0 }), this.cfg.bitrate * 1_000_000));
      this.syncRaw();
    }
    if (seed) this.linkSeed(viewer, pc.createDataChannel(SWARM_LABEL, { ordered: false, maxRetransmits: 0 }));
    pc.addEventListener('connectionstatechange', () => {
      if (this.peers.get(viewer) !== pc) return;
      if (pc.connectionState === 'connected' && !this.live.has(viewer)) {
        this.live.add(viewer);
        sounds.play('viewerJoined');
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (seed && this.swarm?.isSeed(viewer)) this.demoteSeed(viewer); else this.dropPeer(viewer);
      }
    });
    // A seed that does not connect in time stays in the swarm as an ordinary member (fed by other viewers)
    if (seed) setTimeout(() => { if (this.peers.get(viewer) === pc && pc.connectionState !== 'connected' && this.swarm?.isSeed(viewer)) this.demoteSeed(viewer); }, 7000);
    for (const track of stream.getTracks()) {
      // The picture of a raw viewer is not a track; a seed gets picture and sound over the swarm channel
      if (seed || (raw && track.kind === 'video')) continue;
      const sender = pc.addTrack(track, stream);
      if (track.kind !== 'video') continue;
      const params = sender.getParameters();
      const c = this.cfg;
      // Prefer FPS gives up sharpness when the connection is tight; prefer quality gives up frames
      params.degradationPreference = c.mode === 'fps' ? 'maintain-framerate' : 'maintain-resolution';
      // The picture is never enlarged: a source smaller than the chosen height is sent as it is
      const sourceHeight = track.getSettings().height ?? c.height;
      const cap = this.caps.get(viewer);
      const scale = capScale(sourceHeight, c.height, cap);
      for (const enc of params.encodings ?? []) {
        enc.priority = 'high';
        enc.networkPriority = 'high';
        enc.maxBitrate = c.bitrate * 1_000_000;
        enc.maxFramerate = capFps(this.idle ? IDLE_FPS : c.fps, cap);
        enc.scaleResolutionDownBy = scale;
      }
      await sender.setParameters(params).catch(() => {});
      const hw = await this.hardwareCodec();
      const transceiver = pc.getTransceivers().find(t => t.sender === sender);
      const offered = RTCRtpSender.getCapabilities('video');
      if (hw && transceiver && offered) {
        try { transceiver.setCodecPreferences([...offered.codecs.filter(x => x.mimeType === hw), ...offered.codecs.filter(x => x.mimeType !== hw)]); } catch { /* keep the default order */ }
      }
    }
    // A screen share that starts without sound can get it later: its audio line is in the offer from the start (sending nothing),
    // and switching the sound on only puts a track into it, so nobody has to connect again
    if (!seed && !stream.getAudioTracks().length && this.canSound()) pc.addTransceiver('audio', { direction: 'sendonly', streams: [stream] });
    await pc.setLocalDescription({ type: 'offer', sdp: tuneVideo(stereo((await pc.createOffer()).sdp ?? ''), ratesFor(this.cfg.bitrate)) });
    await this.gathered(pc);
    if (this.peers.get(viewer) === pc && pc.localDescription) await this.send(s, [viewer], SHARE.offer, await unmaskLocal(pc.localDescription.sdp));
  }

  private async answerTo(s: Session, sharer: number, sdp: string): Promise<void> {
    const mine = () => { const w = this.watchOf(sharer); return !!w && w.host === s; };
    if (!mine()) return;
    const config = await this.rtcConfig();
    if (!mine()) return;
    this.watchPcs.get(sharer)?.close();
    this.rawReceivers.get(sharer)?.close();
    this.rawReceivers.delete(sharer);
    const pc = new RTCPeerConnection(config);
    this.watchPcs.set(sharer, pc);
    const current = () => this.watchPcs.get(sharer) === pc;
    // The picture comes over a data channel (a description with an application section) and is put together here with the sound
    const raw = /^m=application /m.test(sdp);
    if (!raw && this.watchOf(sharer)?.kind === 'screen' && !this.swarmViews.has(sharer) && !this.swarmWhy.has(sharer)) this.swarmWhy.set(sharer, 'the sharer sent the direct stream: its swarm is off or did not start, it is an older version, or it has no room for you');
    // A seed's picture comes from the swarm and its sound from this connection: both go into one stream
    const out = raw ? (this.swarmOuts.get(sharer) ?? new MediaStream()) : null;
    if (out) this.swarmOuts.set(sharer, out);
    if (raw) {
      pc.addEventListener('datachannel', e => {
        if (current() && e.channel.label === SWARM_LABEL) {
          const view = this.swarmViews.get(sharer);
          if (view) view.attachSeed(e.channel); else this.seedChannels.set(sharer, e.channel);
          return;
        }
        if (!current() || e.channel.label !== RAW_LABEL) return;
        const rx: RawReceiver = new RawReceiver(e.channel, {
          first: () => {
            if (!current() || this.rawReceivers.get(sharer) !== rx) return;
            out!.addTrack(rx.track);
            this.setWatchState(sharer, 'live', out!);
          },
          fail: why => {
            if (!current() || this.rawReceivers.get(sharer) !== rx) return;
            console.warn('[share] raw stream failed, using the video track:', why);
            this.rawFallback(s, sharer);
          }
        });
        this.rawReceivers.set(sharer, rx);
        // A picture that never comes (blocked path, no keyframe): ask for the ordinary stream
        setTimeout(() => { if (current() && this.rawReceivers.get(sharer) === rx && !out!.getVideoTracks().length) this.rawFallback(s, sharer); }, 15000);
      });
    }
    // The track is announced with the description, before any route exists: the stream only
    // counts as live once the connection is up, otherwise the viewer stares at a black picture
    pc.addEventListener('track', e => {
      if (raw) { if (current() && e.track.kind === 'audio' && !out!.getTracks().includes(e.track)) out!.addTrack(e.track); return; }
      if (current()) this.setWatchState(sharer, pc.connectionState === 'connected' ? 'live' : 'connecting', e.streams[0]);
    });
    pc.addEventListener('connectionstatechange', () => {
      if (!current()) return;
      // A raw stream is live when its first picture is there
      if (pc.connectionState === 'connected') { if (!raw) this.setWatchState(sharer, 'live'); }
      else if (pc.connectionState === 'failed') {
        console.warn('[share] connection failed:', describeIce(pc, pc.localDescription?.sdp ?? '', sdp));
        void explainFailure(pc, pc.localDescription?.sdp ?? '', sdp).then(why => console.warn('[share] why it failed:', why));
        this.setWatchState(sharer, 'failed');
      }
    });
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      // The sender reads its start and floor from the answer: repeat what the offer asked for
      const answer = stereo((await pc.createAnswer()).sdp ?? '');
      await pc.setLocalDescription({ type: 'answer', sdp: tuneVideo(answer, ratesOf(sdp) ?? ratesFor(8)) });
      await this.gathered(pc);
      if (current() && pc.localDescription) await this.send(s, [sharer], SHARE.answer, await unmaskLocal(pc.localDescription.sdp));
    } catch (e) {
      console.warn('[share] could not answer:', e);
      if (current()) this.setWatchState(sharer, 'failed');
    }
  }

  // What the raw (native H.264) stream adds to the overlay: ours, one per viewer, or the one we watch
  rawRows(own: boolean, session?: number): { viewer: number | null; rows: Row[] }[] {
    if (own) {
      const list: { viewer: number | null; rows: Row[] }[] = [...this.rawSenders].map(([viewer, tx]) => ({ viewer, rows: tx.rows() }));
      if (this.swarm) list.push({ viewer: null, rows: this.swarm.rows() });
      else if (this.kind === 'screen' && this.swarmStatus) list.push({ viewer: null, rows: [['Swarm', this.swarmStatus]] as Row[] });
      return list;
    }
    const rx = session != null ? this.rawReceivers.get(session) : undefined;
    const sw = session != null ? this.swarmViews.get(session) : undefined;
    const why = session != null && !sw ? this.swarmWhy.get(session) : undefined;
    return [...(rx ? [{ viewer: null as number | null, rows: rx.rows() }] : []), ...(sw ? [{ viewer: null as number | null, rows: sw.rows() }] : []), ...(why ? [{ viewer: null as number | null, rows: [['Swarm', why]] as Row[] }] : [])];
  }

  // Raw WebRTC statistics for the overlay: of a stream we watch, or one per viewer of ours
  async reports(own: boolean, session?: number): Promise<{ viewer: number | null; report: RTCStatsReport }[]> {
    if (!own) {
      const pc = session != null ? this.watchPcs.get(session) : undefined;
      return pc ? [{ viewer: null, report: await pc.getStats() }] : [];
    }
    return Promise.all([...this.peers].map(async ([viewer, pc]) => ({ viewer, report: await pc.getStats() })));
  }


  // ─── The swarm ────────────────────────────────────────────────────────────
  // The sharer encodes once (frame-hub.ts) and gives the frames to a few viewers (seeds); viewers pass them on to each other
  // (core/swarm.ts). Everything about it is off unless the person turned it on, and every viewer that does not accept, cannot
  // take part, or asks for a capped picture gets the ordinary direct stream. NOT TESTED in a running app.

  private seatLimits(s: Session) {
    return limits({
      kind: s.kind, swarmOn: !!this.swarm, n: Math.max(1, (this.swarm?.count ?? 0) + 1), rate: this.cfg.bitrate * 1_000_000,
      uplink: this.uplinkBps, configured: store.settings.shareMaxViewers
    });
  }

  private decodable(): Promise<Encoding[]> {
    return this.encodings ??= (async () => {
      const out: Encoding[] = [];
      if (await canDecode('av01.0.08M.08')) out.push('av1');
      if (await canDecode('avc1.64002A')) out.push('h264');
      return out;
    })();
  }

  private startSwarm(s: Session, stream: MediaStream, order?: Encoding[]): Promise<void> {
    return this.swarmReady = this.runSwarm(s, stream, order);
  }

  private async runSwarm(s: Session, stream: MediaStream, given?: Encoding[]): Promise<void> {
    this.stopSwarm();
    this.swarmStatus = '';
    const track = stream.getVideoTracks()[0];
    // Only a screen on a Mumble server, on a computer (a phone sends its own H.264, a friend call has one viewer)
    if (this.kind !== 'screen' || !track) return;
    if (!store.settings.shareSwarm) { this.swarmStatus = 'off: "Share between viewers" is not ticked'; return; }
    if (swarmKilled()) { this.swarmStatus = 'off: switched off with Libertad.swarm = off'; return; }
    if (s.kind !== 'server') { this.swarmStatus = 'off: only on a server (not in a call)'; return; }
    if (isAndroid()) { this.swarmStatus = 'off: not on a phone'; return; }
    const st = track.getSettings();
    const h = Math.min(st.height ?? this.cfg.height, this.cfg.height);
    const w = Math.round(h * (st.width && st.height ? st.width / st.height : 16 / 9));
    const order: Encoding[] = given ?? (store.settings.shareAv1 ? ['av1', 'h264'] : ['h264', 'av1']);
    try {
      const host = await SwarmHost.start(track, { width: w, height: h, fps: this.cfg.fps, bitrate: this.cfg.bitrate * 1_000_000, screen: true, mode: this.cfg.mode }, order, {
        uplinkBps: () => this.uplinkBps,
        legacySeats: () => this.peers.size - (this.swarm?.directCount ?? 0),
        maxViewers: () => store.settings.shareMaxViewers,
        sendRoster: (to, text) => { void this.send(s, to, SHARE.swarmRoster, text); },
        onOverload: why => {
          console.warn('[share] the encoder stopped, the swarm ends:', why);
          const enc = this.swarm?.enc;
          const live = this.stream === stream && this.host === s;
          this.stopSwarm();
          // AV1 that broke while running: the same swarm again with the next codec, instead of leaving everybody on VP8
          const rest = enc ? order.filter(e => e !== enc) : [];
          if (live && rest.length) { this.swarmStatus = `${enc!.toUpperCase()} stopped (${why ?? 'unknown'}), starting ${rest[0].toUpperCase()}`; void this.startSwarm(s, stream, rest); }
          else this.swarmStatus = `stopped: ${why ?? 'the encoder cannot keep up'}`;
        },
        name: id => s.client?.users.get(id)?.name ?? ''
      });
      // The share may have ended while the encoder was being set up
      if (!host || this.stream !== stream || this.host !== s) {
        if (!host) this.swarmStatus = `could not start: ${SwarmHost.whyNot || 'no encoder'}`;
        host?.stop();
        return;
      }
      this.swarm = host;
      this.swarmStatus = '';
      host.setAudio(stream.getAudioTracks()[0] ?? null);
      this.swarmTimer = setInterval(() => void this.swarmTick(s), 2000);
    } catch (e) {
      this.swarmStatus = `could not start: ${(e as Error).message}`;
      console.warn('[share] the swarm could not start:', e);
    }
  }

  private stopSwarm(): void {
    if (this.swarmTimer) clearInterval(this.swarmTimer);
    this.swarmTimer = null;
    this.swarm?.stop();
    this.swarm = null;
    this.uplinkBps = null;
  }

  // The sharer's uplink is not known directly. The sending side's own estimate on the connections to the seeds is the best
  // lower bound there is; until there is one, nobody beyond the seeds is admitted.
  private async swarmTick(s: Session): Promise<void> {
    const host = this.swarm;
    if (!host || this.host !== s) return;
    let best = 0;
    for (const pc of this.peers.values()) {
      try {
        for (const r of (await pc.getStats()).values()) {
          const rep = r as { type: string; nominated?: boolean; selected?: boolean; availableOutgoingBitrate?: number };
          if (rep.type === 'candidate-pair' && (rep.nominated || rep.selected) && rep.availableOutgoingBitrate) best = Math.max(best, rep.availableOutgoingBitrate);
        }
      } catch { /* closing */ }
    }
    this.uplinkBps = best >= 1_000_000 ? best : null;
    // A seed left: the strongest forwarder takes its place
    const next = host.needSeed();
    if (next != null) this.offerTo(s, next, true).catch(() => this.dropPeer(next));
  }

  // The direct connection to a seed came up: the sharer's node sends and receives on its channel
  private linkSeed(viewer: number, dc: RTCDataChannel): void {
    const host = this.swarm;
    if (!host) return;
    dc.binaryType = 'arraybuffer';
    dc.addEventListener('open', () => host.linkSeed(viewer, { id: viewer, send: b => dc.send(b as Uint8Array<ArrayBuffer>), buffered: () => dc.bufferedAmount }));
    dc.addEventListener('message', e => { if (e.data instanceof ArrayBuffer) void host.node.receive(viewer, new Uint8Array(e.data)); });
    dc.addEventListener('close', () => host.node.removeLink(viewer));
  }

  // A viewer asked to watch, and said what it can do. Returns true when the swarm dealt with it (nothing else to send).
  private swarmWatch(s: Session, viewer: number, text: string | undefined): boolean {
    const host = this.swarm;
    const caps = parseCaps(text);
    if (!host || !caps.swarm || s.kind !== 'server') { host?.remove(viewer); return false; }
    switch (pathFor(caps, { swarm: true, enc: host.enc }, isCapped(this.caps.get(viewer)))) {
      case 'hello':
        // Told privately, and not in the roster until it accepted the notice
        void this.send(s, [viewer], SHARE.swarmRoster, host.hello());
        return true;
      case 'swarm': {
        const d = host.admit(viewer, 0);
        if (d === 'seed') this.offerTo(s, viewer, true).catch(() => this.dropPeer(viewer));
        return true;
      }
      default:
        host.remove(viewer);
        return false;
    }
  }

  // The note a viewer sees before it connects to other viewers
  private swarmNotice(rateKbps = 0): Promise<boolean> { return swarmNotice(rateKbps); }

  // A roster from the sharer we watch
  private async swarmRoster(s: Session, sharer: number, r: Roster): Promise<void> {
    const w = this.watchOf(sharer);
    if (!w || w.host !== s || w.kind !== 'screen' || swarmKilled() || this.swarmOff.has(sharer)) return;
    const view = this.swarmViews.get(sharer);
    if (view) { if (!r.hello) view.onRoster(r); return; }
    if (r.hello) {
      if (this.swarmChoice.has(sharer)) return;
      const ok = await this.swarmNotice(r.rate ?? 0);
      if (!this.watchOf(sharer)) return;
      this.swarmChoice.set(sharer, ok ? 'allow' : 'direct');
      // Said again with the answer: "Watch directly" gets the direct stream, "Allow" gets into the roster
      if (ok) {
        // waiting for room is possible: ask again now and then, and allow more time before giving up
        clearTimeout(this.watchTimers.get(sharer));
        this.watchTimers.set(sharer, setTimeout(() => this.setWatchState(sharer, 'failed'), 60000));
        clearInterval(this.swarmRetries.get(sharer));
        let tries = 0;
        this.swarmRetries.set(sharer, setInterval(() => {
          if (this.swarmViews.get(sharer)?.liveNow || !this.watchOf(sharer) || ++tries > 5) { clearInterval(this.swarmRetries.get(sharer)); this.swarmRetries.delete(sharer); return; }
          if (!this.swarmViews.has(sharer)) void this.askWatch(s, sharer);
        }, 10_000 + Math.random() * 2000));
      }
      void this.askWatch(s, sharer);
      return;
    }
    if (this.swarmChoice.get(sharer) !== 'allow') return;
    const self = s.client?.session;
    if (self == null) return;
    const out = this.swarmOuts.get(sharer) ?? new MediaStream();
    this.swarmOuts.set(sharer, out);
    const v = new SwarmViewer({
      self, sharer,
      signal: (to, kind, text) => { void this.send(s, [to], kind === 'offer' ? SHARE.swarmOffer : SHARE.swarmAnswer, text); },
      report: text => { void this.send(s, [sharer], SHARE.swarmReport, text); },
      rtcConfig: () => rtcConfig({ relay: false }),
      forwardKbps: rate => {
        const stream = rate || 4000;
        // With the checkbox from the notice on, what this device passes on follows the host's bitrate setting
        if (store.settings.swarmMatchHost !== false) return mayRelay() ? Math.round(1.5 * stream) : 0;
        return swarmForwardKbps(stream, Math.round(0.5 * stream));
      },
      onLive: () => { clearInterval(this.swarmRetries.get(sharer)); this.swarmRetries.delete(sharer); this.setWatchState(sharer, 'live', out); },
      onFail: why => this.swarmFallback(s, sharer, why),
      name: id => s.client?.users.get(id)?.name ?? ''
    }, r, out);
    this.swarmViews.set(sharer, v);
    const dc = this.seedChannels.get(sharer);
    if (dc) { this.seedChannels.delete(sharer); v.attachSeed(dc); }
    // Without a STUN server, links between viewers on different networks cannot form; the viewer then waits and falls back
    if (!store.settings.stunServer.trim()) console.info('[share] no STUN server is set: links to other viewers only form on the same network');
  }

  private endSwarmView(session: number): void {
    this.swarmViews.get(session)?.close();
    this.swarmViews.delete(session);
    this.swarmOuts.delete(session);
    this.seedChannels.get(session)?.close();
    this.seedChannels.delete(session);
    clearInterval(this.swarmRetries.get(session));
    this.swarmRetries.delete(session);
  }

  // Anything that goes wrong in the swarm (no decoder, no keyframe in time, a stalled picture, a capped picture) returns the
  // viewer to the direct stream, as rawFallback does for the raw one
  private swarmFallback(s: Session, sharer: number, why: string): void {
    const w = this.watchOf(sharer);
    if (!w || w.host !== s) return;
    console.warn('[share] the swarm does not work here, using the direct stream:', why);
    this.endSwarmView(sharer);
    this.swarmOff.add(sharer);
    this.swarmWhy.set(sharer, `the swarm did not work here (${why}), so this is the direct stream`);
    this.watchPcs.get(sharer)?.close();
    this.watchPcs.delete(sharer);
    clearTimeout(this.watchTimers.get(sharer));
    this.watchTimers.set(sharer, setTimeout(() => this.setWatchState(sharer, 'failed'), 20000));
    this.setWatchState(sharer, 'connecting');
    void this.askWatch(s, sharer);
  }

  // ─── Called by the session ────────────────────────────────────────────────

  async receive(s: Session, sender: number, dataId: string, data: Uint8Array): Promise<void> {
    if (dataId !== SHARE_DATA_ID) return;
    let assembler = this.assemblers.get(s);
    if (!assembler) this.assemblers.set(s, assembler = new ShareAssembler());
    const msg = await assembler.push(sender, data);
    // Anyone on the server may take part: a viewer can be in another room than the sharer. What each
    // signal may do is checked where it is used (an offer only counts from someone we asked to
    // watch, an answer only from a viewer we sent an offer to, a request only reaches a sharer).
    if (!msg || !s.client) return;
    switch (msg.type) {
      case SHARE.on:
        if (!s.sharing[sender] && this.inMyChannel(s, sender) && Date.now() - (this.enteredAt.get(s) ?? 0) > 3000) sounds.play('shareStarted');
        // Only a kind we know shows an indicator; anything else (a watch together host, an unknown client) shows none
        if (msg.text !== 'camera' && msg.text !== 'screen') break;
        s.setSharing(sender, msg.text);
        this.autoWatch(s, sender);
        break;
      case SHARE.off:
        if (s.sharing[sender] && this.inMyChannel(s, sender)) sounds.play('shareStopped');
        s.setSharing(sender, false);
        if (this.watchOf(sender)?.host === s) this.endWatch(sender);
        break;
      case SHARE.who: if (this.host === s && this.allowed(s, sender)) this.send(s, [sender], SHARE.on, this.kind); break;
      case SHARE.watch:
        if (this.host === s && this.allowed(s, sender)) {
          // The viewer says whether it can take the phone's H.264 as it is
          let raw = false;
          try { raw = JSON.parse(msg.text ?? '{}')?.raw === 1; } catch { /* a plain request */ }
          if (raw) this.rawCapable.add(sender); else this.rawCapable.delete(sender);
          // The swarm takes viewers that can and may; the rest get the direct stream, as always. A request that comes while
          // the encoder is still being set up waits for it, or the viewer would be sent the direct stream for good.
          await this.swarmReady;
          if (this.host !== s || !this.allowed(s, sender)) break;
          if (this.swarmWatch(s, sender, msg.text)) break;
          this.offerTo(s, sender).catch(() => this.dropPeer(sender));
        }
        break;
      case SHARE.leave: if (this.host === s) { this.forget(sender); this.dropPeer(sender); } break;
      case SHARE.quality:
        if (this.host === s) {
          this.caps.set(sender, parseCap(msg.text));
          this.reshape(sender);
          // A capped picture needs the video track (it can be scaled); without a cap a raw viewer gets the raw stream again
          if (this.peers.has(sender) && this.wantsRaw(sender) !== this.rawSenders.has(sender)) this.offerTo(s, sender).catch(() => this.dropPeer(sender));
        }
        break;
      case SHARE.viewers: {
        // Only from the sharer we watch
        const w = this.watchOf(sender);
        if (!w || w.host !== s || !msg.text) break;
        try {
          const ids = JSON.parse(msg.text);
          if (Array.isArray(ids)) this.watches = this.watches.map(x => x.session === sender ? { ...x, viewers: ids.filter((i: unknown): i is number => typeof i === 'number').slice(0, 64) } : x);
        } catch { /* not a list: ignored */ }
        break;
      }
      case SHARE.swarmRoster: {
        const r = decodeRoster(msg.text);
        if (r) void this.swarmRoster(s, sender, r);
        break;
      }
      case SHARE.swarmReport: if (this.host === s && this.swarm) this.swarm.report(sender, msg.text); break;
      // Offers and answers between viewers are checked against the roster inside the swarm view
      case SHARE.swarmOffer: if (msg.text) for (const v of this.swarmViews.values()) void v.onOffer(sender, msg.text); break;
      case SHARE.swarmAnswer: if (msg.text) for (const v of this.swarmViews.values()) void v.onAnswer(sender, msg.text); break;
      case SHARE.offer: if (msg.text) this.answerTo(s, sender, msg.text); break;
      case SHARE.answer:
        if (this.host === s && msg.text) this.peers.get(sender)?.setRemoteDescription({ type: 'answer', sdp: msg.text }).catch(() => this.dropPeer(sender));
        break;
    }
  }

  // We connected: ask who is sharing, and tell the server about our stream
  entered(s: Session): void {
    if (!this.supported(s)) return;
    const self = s.client!.session!;
    this.enteredAt.set(s, Date.now());
    s.clearSharing();
    for (const w of this.watches) if (w.host === s) this.unwatch(w.session);
    if (this.host === s) {
      this.dropPeers();
      this.stopSwarm();
      s.setSharing(self, this.kind);
      this.announce(s);
      // The swarm went with the old connection (its viewers are gone); the share goes on, so it starts again
      if (this.stream && this.kind === 'screen') void this.startSwarm(s, this.stream);
    }
    this.send(s, this.everyone(s), SHARE.who);
  }

  // We moved to another room. Who shares is known server-wide and streams do not depend on rooms,
  // so what we watch and what we send carry on. Only cameras that came on by themselves belong to
  // a room: those of the old room go, those of the new one come on.
  moved(s: Session): void {
    if (!this.supported(s)) return;
    this.enteredAt.set(s, Date.now());
    for (const w of this.watches) if (w.host === s && w.auto && !this.inMyChannel(s, w.session)) this.unwatch(w.session);
    if (this.host === s) this.announce(s);
    // What others share is asked for again: an indicator that is no longer true (a sharer who stopped while we could not
    // hear it) goes, and the ones that are come back with the answers
    const mine = s.client?.session;
    const known = Object.keys(s.sharing).map(Number).filter(id => id !== mine);
    for (const id of known) s.setSharing(id, false);
    if (this.host === s && mine != null) s.setSharing(mine, this.kind);
    this.send(s, this.everyone(s), SHARE.who);
  }

  // Someone else connected, moved or left
  userMoved(s: Session, user: User, gone = false): void {
    if (!s.client?.self || user.session === s.client.session) return;
    if (gone) {
      // A sharer who disconnected is gone, and so is whoever watched us from the same connection
      if (s.sharing[user.session]) sounds.play('shareStopped');
      s.setSharing(user.session, false);
      if (this.host === s) { this.forget(user.session); this.dropPeer(user.session); }
      if (this.watchOf(user.session)?.host === s) this.endWatch(user.session);
      return;
    }
    if (this.inMyChannel(s, user.session)) {
      // Somebody came into our room: tell them what we share, and turn on their camera if it is on
      if (this.host === s) this.send(s, [user.session], SHARE.on, this.kind);
      this.autoWatch(s, user.session);
      return;
    }
    // They went to another room: with cross-room watching off, what we share is not for them any more
    if (this.host === s && !this.allowed(s, user.session)) {
      this.send(s, [user.session], SHARE.off);
      this.forget(user.session); this.dropPeer(user.session);
    }
    // Whoever shares there goes on sharing, and whoever watches us goes
    // on watching, except a camera that only came on because we were together.
    const w = this.watchOf(user.session);
    if (w?.host === s && w.auto) this.unwatch(user.session);
  }

  closed(s: Session): void {
    if (this.host === s) this.release();
    if (this.dialog === s) this.dialog = null;
    for (const w of this.watches) if (w.host === s) this.endWatch(w.session);
  }
}

export const share = new ScreenShare();
