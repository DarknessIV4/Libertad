import { WasmEncoder, WasmDecoder, type Opus } from './opus-wasm.ts';
import { musicGain, MUSIC_DEFAULT } from './music-gain.ts';
import { AutoLevel } from './auto-level.ts';
import { loadOpus } from './opus-load.ts';
// The engines (worklet sources, wasm glue) load when voice first needs one, not when the app starts
import type { NoiseEngine, NoiseNode } from './noise.ts';
import type { Probe } from './detect.ts';
import captureUrl from './capture.worklet.ts?worker&url';
import playbackUrl from './playback.worklet.ts?worker&url';
import { encodeVoice, decodeVoice, type VoicePacket } from '../../core/voice-packet.ts';
import type { MumbleClient } from '../../core/client.ts';
import { load, save } from '../storage.ts';

export type TransmitMode = 'vad' | 'ptt' | 'continuous';
// How voice activity is told from noise: loudness only (standard), loudness with a smoothed gate,
// RNNoise's speech probability, or Silero VAD
export type Detector = 'standard' | 'gate' | 'rnnoise' | 'silero';

export interface VoiceSettings {
  inputDevice: string;
  outputDevice: string;
  mode: TransmitMode;
  pttKey: string;            // KeyboardEvent.code
  vadThreshold: number;      // dBFS; louder frames open the voice activity gate
  vadHoldMs: number;         // keep sending this long after the level drops
  detector: Detector;
  speechThreshold: number;   // %, how sure RNNoise or Silero must be that it is speech
  inputGain: number;         // 0..3
  outputVolume: number;      // 0..2
  echoCancellation: boolean;
  noiseSuppression: boolean; // on/off for the engine below; stays as set
  noiseEngine: NoiseEngine;  // RNNoise (medium), Speex (lightest), DeepFilterNet3 (heaviest)
  rnnoiseStrength: number;   // 0..100 %
  speexLevel: number;        // dB, -60..-5
  dfLevel: number;           // dB, 6..100
  enhance: boolean;          // DeepFilterNet3 only: EQ, compressor and automatic levelling after the noise removal
  enhLowCut: number;         // Hz, 60..200
  enhMud: number;            // dB, 0..6
  enhClarity: number;        // dB, 0..8
  enhComp: number;           // %, 0..100
  enhTarget: number;         // dBFS, -35..-12
  enhBoost: number;          // dB, 0..30
  autoGainControl: boolean;
  bitrate: number;           // Opus bits per second
  frameMs: 10 | 20 | 40 | 60;
  jitterMs: number;
  forceTcp: boolean;         // send voice through the TCP connection even when UDP works
  // Give the microphone back while muted. An open microphone puts a Bluetooth headset into its
  // telephone mode, which also makes what you hear sound like a phone call.
  releaseMicMuted: boolean;
  // Per-user local volume and mute, keyed by certificate hash (or name without one)
  userVolumes: Record<string, number>;
  localMutes: Record<string, boolean>;
}

// Phones and tablets, where Bluetooth headsets are the usual case
const handheld = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/.test(navigator.userAgent);

const defaults: VoiceSettings = {
  inputDevice: 'default',
  outputDevice: 'default',
  mode: 'vad',
  pttKey: 'Backquote',
  vadThreshold: -45,
  vadHoldMs: 350,
  detector: 'standard',
  speechThreshold: 50,
  inputGain: 1,
  outputVolume: 1,
  echoCancellation: true,
  noiseSuppression: true,
  noiseEngine: 'rnnoise',
  rnnoiseStrength: 100,
  speexLevel: -25,
  dfLevel: 40,
  enhance: false,
  enhLowCut: 90,
  enhMud: 2,
  enhClarity: 3,
  enhComp: 40,
  enhTarget: -23,
  enhBoost: 15,
  autoGainControl: true,
  bitrate: 40000,
  frameMs: 20,
  jitterMs: 60,
  forceTcp: false,
  releaseMicMuted: handheld,
  userVolumes: {},
  localMutes: {}
};

const SAMPLE_RATE = 48000;
const FRAME = 480; // 10 ms
// The noise gate closes 6 dB below where it opens, fades in within 1 ms and out over 100 ms
const GATE_HYSTERESIS = 6;
const GATE_ATTACK = 1 / 48;
const GATE_RELEASE = 1 / 4800;
const GATE_RELEASE_MS = 100;
// Without the gate, a detector opens on a hard edge: the first frame sent starts mid-sound, which ticks at the receiver. So the
// last few frames before the detector fired are kept and sent first, the oldest of them faded in (it is background, not speech).
const PREROLL_FRAMES = 3;
const PREROLL_FADE = 240; // samples, 5 ms
// Rough per-packet cost of IP, TCP/TLS or UDP, and Mumble headers, for the bandwidth limit
const PACKET_OVERHEAD_BYTES = 60;

// A call with a friend (see p2p.svelte.ts): while one is on, the microphone goes to it instead of a server, and
// its voice is played alongside whatever the server sends
export interface CallLink {
  muted: boolean;
  deafened: boolean;
  // level: the input level in dBFS at the time (0 loudest, -100 silent), which a group call's relay uses to pick the loudest speakers
  send(opus: Uint8Array, frame: number, last: boolean, level: number): void;
}

export const userKey = (u: { hash: string; name: string }) => u.hash || `name:${u.name}`;

export interface DeviceInfo { id: string; label: string }

class VoiceEngine {
  settings = $state<VoiceSettings>(load('libertad.voice', defaults));
  inputDevices = $state<DeviceInfo[]>([]);
  outputDevices = $state<DeviceInfo[]>([]);
  running = $state(false);
  micOpen = $state(false);     // the microphone is held right now
  error = $state('');
  notice = $state('');         // something was repaired or worked around, not an error
  level = $state(-100);        // current input level, dBFS
  diag = $state('');           // why the meter might be flat: microphone, audio clock and frame state
  transmitting = $state(false);
  speech = $state(false);      // the voice detector hears speech right now
  pttDown = $state(false);
  testing = $state(false);     // hear yourself
  talking = $state<Record<number, boolean>>({});
  effectiveBitrate = $state(0);
  stats = $state({ sent: 0, received: 0, decoded: 0, lost: 0 });

  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private inputGainNode: GainNode | null = null;
  private outputGainNode: GainNode | null = null;
  private capture: AudioWorkletNode | null = null;
  private noise: NoiseNode | null = null;   // microphone → noise engine → input gain
  private noiseSeq = 0;
  private probe: Probe | null = null;       // RNNoise or Silero, when chosen as the voice detector
  private probeKind: Detector | null = null;
  private probeSeq = 0;
  private gateOpen = false;
  private gateGain = 0;
  private noisePending = false;               // the engine is loading; the microphone waits for it
  private playback: AudioWorkletNode | null = null;
  // The browser's Opus codec (WebCodecs), or our own in WebAssembly where the browser has none
  private opus: Opus | null = null;
  private encoder: AudioEncoder | WasmEncoder | null = null;
  private decoders = new Map<number, { decoder: AudioDecoder | WasmDecoder; lastFrame: number; lastAt: number; ended?: boolean; timer: ReturnType<typeof setTimeout> | null }>();
  private client: MumbleClient | null = null;
  private call: CallLink | null = null;
  // Where your voice goes: 0 normal talking, 1 the whisper list of "Deafen for me" (see deafen-for.svelte.ts)
  target = 0;
  private sessionGains = new Map<number, number>();
  private unsubscribe: (() => void)[] = [];
  // Push-to-talk press/release, for the notification sounds
  onPtt: ((down: boolean) => void) | null = null;
  // Speaking (or pressing push to talk) while muted, for the reminder sound
  onTalkingWhileMuted: (() => void) | null = null;
  private lastMutedReminder = 0;

  private frameCounter = 0;      // Mumble sequence, in 10 ms frames
  private sampleTime = 0;        // encoder timestamps, microseconds
  // Watching the microphone: some Windows drivers stop delivering sound without telling anyone, and
  // only start again when another program (a voice chat in Discord, say) opens the device
  private lastFrameAt = 0;        // when the capture worklet last delivered a frame
  private autoLevel = new AutoLevel();
  private inputOpenedAt = 0;      // when the microphone was last opened
  private zeroFrames = 0;         // frames of exact digital silence in a row
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private muteTimer: ReturnType<typeof setTimeout> | null = null;
  private recovering = false;
  private recoveries = 0;         // repair attempts since the microphone last worked for a while
  private lastRecovery = 0;
  private degraded = false;       // reopened without the browser's sound processing and on the default device
  private lastVoiceAt = 0;       // for VAD hold
  private open = false;          // gate state
  private stopping = false;      // flushing the last packet of a transmission
  private held: Uint8Array[] = [];
  private preroll: Float32Array<ArrayBuffer>[] = []; // the latest frames not sent, for the start of the next transmission
  private levelRaw = -100;
  private analyser: AnalyserNode | null = null;
  private analyserBuf: Float32Array<ArrayBuffer> | null = null;
  private frameCount = 0;
  private diagFrames = 0;
  private diagAt = 0;
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  // The window is hidden: no meter is drawn, so the level is read rarely, and a microphone nobody can talk into is let go
  private hidden = false;
  private levelEvery(): number { return this.hidden ? 1000 : 50; }
  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    if (this.levelTimer) {
      clearInterval(this.levelTimer);
      this.levelTimer = setInterval(() => this.tickLevel(), this.levelEvery());
    }
    this.syncInput().catch(() => {});
  }

  constructor() {
    if (typeof window === 'undefined') return;
    window.addEventListener('keydown', e => this.onKey(e, true));
    window.addEventListener('keyup', e => this.onKey(e, false));
    // Released keys are not reported while the window is in the background
    window.addEventListener('blur', () => { this.pttDown = false; });
    navigator.mediaDevices?.addEventListener('devicechange', () => { this.refreshDevices(); this.onDeviceChange(); });
  }

  save(): void {
    save('libertad.voice', $state.snapshot(this.settings));
  }

  update(patch: Partial<VoiceSettings>): void {
    Object.assign(this.settings, patch);
    this.save();
    if ('inputGain' in patch && this.inputGainNode) this.inputGainNode.gain.value = this.settings.inputGain;
    if ('outputVolume' in patch && this.outputGainNode) this.outputGainNode.gain.value = this.settings.outputVolume;
    if ('jitterMs' in patch) this.playback?.port.postMessage({ jitterMs: this.settings.jitterMs });
    if ('outputDevice' in patch) this.applyOutputDevice();
    if ('bitrate' in patch || 'frameMs' in patch) this.configureEncoder();
    if ('detector' in patch || 'mode' in patch) this.syncProbe();
    if (['noiseSuppression', 'noiseEngine', 'rnnoiseStrength', 'speexLevel', 'dfLevel', 'enhance', 'enhLowCut', 'enhMud', 'enhClarity', 'enhComp', 'enhTarget', 'enhBoost'].some(k => k in patch)) this.applyNoise();
    if (['inputDevice', 'echoCancellation', 'autoGainControl'].some(k => k in patch)) { this.degraded = false; this.notice = ''; this.recoveries = 0; this.syncInput(true); }
    else if ('releaseMicMuted' in patch) this.syncInput();
  }

  // ─── Devices ────────────────────────────────────────────────────────────────

  async refreshDevices(): Promise<void> {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const all = await navigator.mediaDevices.enumerateDevices();
    const map = (kind: MediaDeviceKind) => all.filter(d => d.kind === kind && d.deviceId !== 'communications')
      .map(d => ({ id: d.deviceId, label: d.label || (d.deviceId === 'default' ? 'System default' : 'Unnamed device') }));
    this.inputDevices = map('audioinput');
    this.outputDevices = map('audiooutput');
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  // start() and stop() run one after the other, in the order they were called. Both take a while
  // (stop closes the audio context), and a start that came in meanwhile used to see the old context,
  // do nothing, and leave the engine stopped for good: no microphone, no level meter.
  private lifecycle: Promise<unknown> = Promise.resolve();
  private busy = 0;
  // A start or a stop is under way (the call's engine check must not start a second one on top of it)
  get starting(): boolean { return this.busy > 0; }
  private queue(task: () => Promise<void>): Promise<void> {
    this.busy++;
    const run = this.lifecycle.then(task, task);
    this.lifecycle = run.catch(() => {});
    void run.catch(() => {}).finally(() => { this.busy--; });
    return run;
  }

  // Starts the audio graph; safe to call repeatedly
  start(): Promise<void> {
    return this.queue(() => this.doStart());
  }

  private async doStart(): Promise<void> {
    if (this.ctx) return;
    this.error = '';
    let made: AudioContext | null = null;
    try {
      const builtIn = typeof AudioEncoder !== 'undefined' && typeof AudioDecoder !== 'undefined' &&
        (await AudioEncoder.isConfigSupported(this.encoderConfig()).catch(() => ({ supported: false }))).supported;
      // libertad.forceWasmOpus in localStorage: use the built-in codec regardless, for testing it
      let forced = false;
      try { forced = localStorage.getItem('libertad.forceWasmOpus') === '1'; } catch { /* storage unavailable */ }
      if (!builtIn || forced) {
        // Firefox on Android, for one, has no audio codec for pages; bring our own
        try {
          this.opus = await loadOpus();
        } catch (e) {
          throw new Error(`This browser has no Opus audio codec, and the built-in one could not be loaded (${(e as Error).message})`);
        }
      }
      const ctx = made = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      // The browser suspends the context when the output device goes away or changes; everything
      // (the microphone frames too) runs on its clock, so it has to be woken again
      ctx.onstatechange = () => {
        if (this.ctx === ctx && this.running && (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted')) ctx.resume().catch(() => {});
      };
      await ctx.audioWorklet.addModule(captureUrl);
      await ctx.audioWorklet.addModule(playbackUrl);

      this.outputGainNode = new GainNode(ctx, { gain: this.settings.outputVolume });
      this.playback = new AudioWorkletNode(ctx, 'libertad-playback', { numberOfInputs: 0, outputChannelCount: [2] });
      this.playback.port.onmessage = e => this.onLevels(e.data.levels);
      this.playback.port.postMessage({ jitterMs: this.settings.jitterMs });
      for (const [s, g] of this.sessionGains) this.playback.port.postMessage({ session: s, gain: g });
      this.playback.connect(this.outputGainNode).connect(ctx.destination);

      this.inputGainNode = new GainNode(ctx, { gain: this.settings.inputGain });
      this.capture = new AudioWorkletNode(ctx, 'libertad-capture', { numberOfOutputs: 0 });
      this.capture.port.onmessage = e => this.onFrame(e.data.frame, e.data.rms);
      this.inputGainNode.connect(this.capture);

      // Only now is the engine there for the rest of the class: a microphone request left over from
      // an earlier run must not find a half-built graph
      this.ctx = ctx;
      await this.applyOutputDevice();
      this.configureEncoder();
      this.syncProbe();
      // None of these may wait forever: start() and stop() queue behind each other, so one that hangs
      // (a stuck sound driver, a context that stays suspended) would block them all. A suspended
      // context is woken again by onstatechange and the watchdog.
      this.syncInput().catch(e => { this.error = `Microphone unavailable: ${(e as Error).message}`; });
      ctx.resume().catch(() => {});
      this.levelTimer = setInterval(() => this.tickLevel(), this.levelEvery());
      this.watchdog = setInterval(() => this.checkInput(), 1000);
      this.running = true;
      this.refreshDevices().catch(() => {});
    } catch (e) {
      this.error = (e as Error).message;
      if (made && this.ctx !== made) made.close().catch(() => {});
      await this.doStop();
    }
  }

  get hasCall(): boolean { return !!this.call; }

  // Lets go of the microphone and speakers. Never while a call with a friend is on, unless force is set (the engine's own rebuild):
  // a settings page closing, a server leaving or a test ending would otherwise cut the call without a word, and nothing starts it again.
  stop(force = false): Promise<void> {
    if (this.call && !force) {
      console.warn('[voice] stop() ignored during a friend call', (new Error().stack ?? '').split('\n').slice(2, 6).map(l => l.trim()).join(' | '));
      return Promise.resolve();
    }
    return this.queue(() => this.doStop());
  }

  // The audio streams died underneath the page (the audio service of the system restarted): the context, the microphone and
  // the decoders are made again. Calls and server connections stay as they are.
  async rebuild(): Promise<void> {
    if (!this.running) return;
    console.warn('[voice] audio service restarted: rebuilding the audio engine');
    await this.stop(true);
    await this.start();
  }

  private async doStop(): Promise<void> {
    this.endTransmission();
    if (this.levelTimer) clearInterval(this.levelTimer);
    this.levelTimer = null;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.muteTimer) clearTimeout(this.muteTimer);
    this.muteTimer = null;
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
    this.micOpen = false;
    for (const d of this.decoders.values()) { try { d.decoder.close(); } catch { /* closed */ } }
    this.decoders.clear();
    try { this.encoder?.close(); } catch { /* closed */ }
    this.encoder = null;
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    this.noiseSeq++;
    this.probeSeq++;
    this.probe?.destroy();
    this.probe = null;
    this.probeKind = null;
    this.noise?.destroy();
    this.noise = null;
    this.noisePending = false;
    // Let go of the context first, so nothing uses it while it closes
    const ctx = this.ctx;
    this.ctx = null;
    this.capture = this.playback = null;
    this.inputGainNode = this.outputGainNode = null;
    this.source = null;
    this.analyser = null;
    this.running = false;
    await ctx?.close().catch(() => {});
    this.transmitting = false;
    this.talking = {};
    this.level = -100;
  }

  // Whether we could talk at the previous sync; a change back to true refreshes the microphone
  private wasTalking = true;

  // The microphone is not needed while we cannot talk anyway (muted or deafened, by us or the server)
  private micWanted(): boolean {
    if (this.testing) return true;
    if (this.call) {
      if (this.hidden && this.call.deafened) return false;
      return !this.settings.releaseMicMuted || this.meterHolds > 0 || !(this.call.muted || this.call.deafened);
    }
    const self = this.client?.self;
    // Hidden and deafened: nothing can be said, and nothing shows the level
    if (this.hidden && self && (self.selfDeaf || self.deaf)) return false;
    if (!this.settings.releaseMicMuted || this.meterHolds > 0) return true;
    return !self || !(self.selfMute || self.mute || self.suppress || self.selfDeaf || self.deaf);
  }

  // The level meters on screen need the microphone even while muted: they ask for it here, and give it back
  private meterHolds = 0;
  holdMeter(on: boolean): void {
    this.meterHolds = Math.max(0, this.meterHolds + (on ? 1 : -1));
    this.syncInput();
  }

  // Opens or gives back the microphone as the mute state asks. restart: open it anew (settings changed).
  private async syncInput(restart = false): Promise<void> {
    if (!this.ctx) return;
    // Unmuting (or undeafening) takes the microphone anew: one that has been kept open through a long mute may
    // have gone idle (a sleeping headset, a driver that stopped feeding it) without saying so
    const talk = this.canTalk();
    if (talk && !this.wasTalking && this.stream) restart = true;
    this.wasTalking = talk;
    const wanted = this.micWanted();
    if (wanted && (restart || !this.stream)) return this.restartInput();
    if (!wanted && this.stream) {
      this.endTransmission();
      this.source?.disconnect();
      this.source = null;
      this.stream.getTracks().forEach(t => t.stop());
      this.stream = null;
      this.micOpen = false;
      this.levelRaw = -100;
    }
  }

  private async restartInput(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.inputGainNode) return;
    this.source?.disconnect();
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
    this.micOpen = false;
    const s = this.settings;
    // After repeated failures the plain request: the system's default device and none of the browser's
    // own sound processing, which some drivers do not get along with
    const plain = this.degraded;
    const request = (deviceId: string | undefined) => navigator.mediaDevices.getUserMedia({
      audio: plain ? { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } : {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: s.echoCancellation,
        noiseSuppression: false,
        autoGainControl: false,   // ours instead (auto-level.ts)
        channelCount: 1,
        sampleRate: SAMPLE_RATE
      }
    });
    const chosen = s.inputDevice && s.inputDevice !== 'default' ? s.inputDevice : undefined;
    let stream: MediaStream;
    try {
      try {
        stream = await request(chosen);
      } catch (e) {
        // The saved device is gone (unplugged, or the driver gave it a new id): the default one will do
        if (!chosen || !['OverconstrainedError', 'NotFoundError'].includes((e as Error).name)) throw e;
        stream = await request(undefined);
      }
    } catch (e) {
      this.error = `Microphone unavailable: ${(e as Error).message}`;
      return;
    }
    // Muted again, opened a second time, or the audio engine was stopped (and perhaps started anew)
    // while the browser was getting the microphone
    if (this.ctx !== ctx || this.stream || !this.micWanted()) return stream.getTracks().forEach(t => t.stop());
    this.stream = stream;
    this.micOpen = true;
    this.error = '';
    this.inputOpenedAt = this.lastFrameAt = performance.now();
    this.zeroFrames = 0;
    this.autoLevel.reset();
    this.source = ctx.createMediaStreamSource(this.stream);
    // A second, independent listener on the microphone for the meter: it keeps working when the
    // capture worklet or the noise engine does not deliver
    try {
      this.analyser = new AnalyserNode(ctx, { fftSize: 1024 });
      this.analyserBuf = new Float32Array(this.analyser.fftSize);
      this.source.connect(this.analyser);
    } catch { this.analyser = null; }
    this.applyNoise();
    let sysMuted = false;
    for (const track of stream.getAudioTracks()) {
      // The driver or the system took the microphone away
      track.addEventListener('ended', () => { if (this.stream === stream) this.recoverInput('ended'); });
      // Muted by the browser: the device delivers nothing. Often it comes back by itself within a moment.
      track.addEventListener('mute', () => {
        sysMuted = true;
        if (this.muteTimer) clearTimeout(this.muteTimer);
        this.muteTimer = setTimeout(() => { if (this.stream === stream && track.muted) this.recoverInput('muted'); }, 1500);
      });
      track.addEventListener('unmute', () => {
        if (this.muteTimer) clearTimeout(this.muteTimer);
        this.muteTimer = null;
        // The system muted the microphone and let it go again: it is taken anew rather than trusted
        if (sysMuted) { sysMuted = false; this.refreshInput(300); }
      });
    }
    this.refreshDevices();
  }

  // Puts the chosen noise engine (or none) between the microphone and the input gain. While an engine
  // loads, the microphone is held back rather than sent unfiltered.
  private async applyNoise(): Promise<void> {
    const ctx = this.ctx, gain = this.inputGainNode;
    if (!ctx || !gain) return;
    const s = this.settings, seq = ++this.noiseSeq;
    const engine = s.noiseSuppression ? s.noiseEngine : null;
    if (engine !== (this.noise?.engine ?? null)) {
      this.noisePending = true;
      this.source?.disconnect();
      this.noise?.destroy();
      this.noise = null;
      if (engine) {
        try {
          const { createNoise } = await import('./noise.ts');
          const node = await createNoise(ctx, engine, s);
          if (seq !== this.noiseSeq) return node.destroy();
          node.output.connect(gain);
          this.noise = node;
        } catch (e) {
          if (seq === this.noiseSeq) this.error = `Noise suppression (${engine}) unavailable: ${(e as Error).message}`;
        }
      }
      if (seq !== this.noiseSeq) return;
    }
    this.noisePending = false;
    this.noise?.update(s);
    this.source?.connect(this.noise?.input ?? gain);
    if (this.analyser) this.source?.connect(this.analyser);   // the meter's own listener (disconnect() above drops it)
  }

  // Starts or stops the RNNoise / Silero detector as the settings ask. Until it is ready, the level decides.
  private async syncProbe(): Promise<void> {
    const ctx = this.ctx, gain = this.inputGainNode, s = this.settings;
    const kind = s.mode === 'vad' && (s.detector === 'rnnoise' || s.detector === 'silero') ? s.detector : null;
    if (kind === this.probeKind) return;
    const seq = ++this.probeSeq;
    this.probe?.destroy();
    this.probe = null;
    this.probeKind = kind;
    if (!kind || !ctx || !gain) return;
    try {
      const { createSilero, createRnnoiseProbe } = await import('./detect.ts');
      const probe = kind === 'silero' ? await createSilero() : await createRnnoiseProbe(ctx, gain);
      if (seq !== this.probeSeq) return probe.destroy();
      this.probe = probe;
    } catch (e) {
      if (seq !== this.probeSeq) return;
      this.probeKind = null;
      this.error = `Voice detection (${kind}) unavailable: ${(e as Error).message}`;
    }
  }

  // Once a second: is sound still coming from the microphone?
  private checkInput(): void {
    const ctx = this.ctx;
    if (!ctx || !this.running) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (!this.micOpen || !this.stream) return;
    const now = performance.now();
    // The worklet delivers a frame every 10 ms; none for two seconds means the audio clock stalled
    if (now - Math.max(this.lastFrameAt, this.inputOpenedAt) > 2000) { this.recoverInput('stalled'); return; }
    // Exact digital silence for five seconds: a real microphone is never that quiet, a stuck driver is
    if (this.zeroFrames > 500 && this.settings.inputGain > 0) { this.zeroFrames = 0; this.recoverInput('silent'); return; }
    // Working for a while: the repairs worked
    if (this.recoveries && now - this.lastRecovery > 15000 && this.zeroFrames === 0) this.recoveries = 0;
  }

  // Microphones coming and going, or the system's default changing: the microphone is opened anew
  private inputSig = '';
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private async onDeviceChange(): Promise<void> {
    if (!this.ctx || !navigator.mediaDevices?.enumerateDevices) return;
    let sig = '';
    try {
      // The names carry which device the system's default is at the moment ("Default - Headset")
      sig = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput').map(d => `${d.deviceId}:${d.label}`).join('|');
    } catch { /* look again at the next change */ }
    const track = this.stream?.getAudioTracks()[0];
    // The first list only says what is there (names are empty until the microphone has been opened once): not a change
    const first = this.inputSig === '';
    const changed = !first && sig !== this.inputSig;
    this.inputSig = sig;
    if (!this.micWanted()) return;
    const dead = !this.stream || !track || track.readyState === 'ended';
    // A microphone that is open and alive is only taken anew for a real change of the list, and not again within 20 s of the last
    // time: on Linux, opening a microphone makes the sound server announce devices again, which must not become a loop of
    // reopenings (every one of them is a gap in the voice)
    if (dead || (changed && Date.now() - this.lastReopen > 20000)) {
      this.recoveries = 0;
      // Drivers often change the device right after a change is announced: wait a moment, then take it
      this.refreshInput(600);
    }
  }
  private lastReopen = 0;

  // Opens the microphone anew after a short wait (several reasons close together make one reopening)
  private refreshInput(delay: number): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.lastReopen = Date.now();
      if (this.ctx && this.micWanted()) void this.restartInput();
    }, delay);
  }

  // Gets the microphone going again, stepping up: reopen it, reopen it plainly (default device, no
  // sound processing), then rebuild the whole audio engine. Waits longer after each attempt.
  private async recoverInput(reason: string): Promise<void> {
    if (!this.ctx || this.recovering || !this.micWanted()) return;
    const now = performance.now();
    if (now - this.lastRecovery < Math.min(30000, 1000 * 2 ** this.recoveries)) return;
    this.recovering = true;
    this.lastRecovery = now;
    this.recoveries++;
    console.warn(`[voice] microphone ${reason}: repair attempt ${this.recoveries}`);
    try {
      if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => {});
      if (this.recoveries >= 3 && !this.degraded) {
        this.degraded = true;
        this.notice = 'The microphone stopped responding and was reopened with basic settings (no echo cancellation or automatic gain control). This points to a problem in the audio driver; changing the microphone in the settings above brings the normal settings back.';
      }
      if (this.recoveries === 5) {
        // Rebuild the audio engine itself: a new audio context and a new microphone stream
        await this.stop(true);
        await this.start();
      } else {
        await this.restartInput();
      }
    } finally {
      this.recovering = false;
    }
  }

  private async applyOutputDevice(): Promise<void> {
    const ctx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!ctx?.setSinkId) return;
    try {
      await ctx.setSinkId(this.settings.outputDevice === 'default' ? '' : this.settings.outputDevice);
    } catch (e) {
      this.error = `Output device unavailable: ${(e as Error).message}`;
    }
  }

  // ─── Connection ─────────────────────────────────────────────────────────────

  attach(client: MumbleClient): void {
    this.unsubscribe.forEach(off => off());
    this.client = client;
    this.target = 0;
    this.stats = { sent: 0, received: 0, decoded: 0, lost: 0 };
    this.unsubscribe = [
      client.on('voice', raw => { if (this.client === client) this.receive(raw); }),
      client.on('userRemove', u => this.dropSession(u.session)),
      client.on('user', u => { if (this.client === client && u.session === client.session) this.syncInput(); })
    ];
    this.limitBitrate();
    this.start();
  }

  detach(): void {
    this.endTransmission();
    this.unsubscribe.forEach(off => off());
    this.unsubscribe = [];
    this.client = null;
    this.target = 0;
    this.board.length = 0;
    this.directAt.clear();
    this.boardKeys.clear();
    for (const s of [...this.decoders.keys()]) this.dropSession(s);
    this.playback?.port.postMessage({ clear: true });
    this.talking = {};
    this.transmitting = false;
    this.degraded = false;
    this.notice = '';
    this.recoveries = 0;
    // Release the microphone while not connected (unless testing it, or in a call with a friend)
    if (!this.testing && !this.call) this.stop();
  }

  // Opus bitrate that keeps bitrate plus packet overhead inside the server's per-user limit
  private allowedBitrate(): number {
    const max = this.client?.maxBandwidth ?? 0;
    const overhead = PACKET_OVERHEAD_BYTES * 8 * (1000 / this.settings.frameMs);
    return Math.min(this.settings.bitrate, max ? Math.max(8000, max - overhead) : Infinity);
  }

  private limitBitrate(): void {
    if (this.allowedBitrate() !== this.effectiveBitrate) this.configureEncoder();
  }

  // ─── Sending ────────────────────────────────────────────────────────────────

  private encoderConfig(): AudioEncoderConfig {
    return {
      codec: 'opus',
      sampleRate: SAMPLE_RATE,
      numberOfChannels: 1,
      bitrate: this.effectiveBitrate || this.allowedBitrate(),
      opus: { frameDuration: this.settings.frameMs * 1000, complexity: 10, useinbandfec: true, usedtx: false }
    } as AudioEncoderConfig;
  }

  private configureEncoder(): void {
    this.effectiveBitrate = this.allowedBitrate();
    if (!this.ctx) return;
    try { this.encoder?.close(); } catch { /* closed */ }
    if (this.opus) {
      this.encoder = new WasmEncoder(this.opus, this.effectiveBitrate, this.settings.frameMs, packet => this.onPacket(packet));
      return;
    }
    const encoder = new AudioEncoder({
      output: chunk => this.onEncoded(chunk),
      error: e => { this.error = `Encoder: ${e.message}`; }
    });
    encoder.configure(this.encoderConfig());
    this.encoder = encoder;
  }

  // The soundboard on a server: a person has one voice stream there, so its sound is mixed into mine (10 ms pieces, a short queue)
  private board: Float32Array[] = [];
  mixBoard(frame: Float32Array): void {
    if (!this.client || this.call) return;
    this.board.push(frame);
    if (this.board.length > 8) this.board.shift();
  }

  // My voice without the soundboard, for those who get my sound apart (server-board.svelte.ts). Encoded only while it plays.
  private boardVoice: ((frame: number, last: boolean, opus: Uint8Array) => void) | null = null;
  private boardLive: () => boolean = () => false;
  private boardEncoder: AudioEncoder | WasmEncoder | null = null;
  private boardOpen = false;
  private boardFrame = 0;
  private boardTime = 0;

  setBoardVoice(send: ((frame: number, last: boolean, opus: Uint8Array) => void) | null, live: () => boolean): void {
    this.boardVoice = send;
    this.boardLive = live;
    if (send) return;
    try { this.boardEncoder?.close(); } catch { /* closed */ }
    this.boardEncoder = null;
    this.boardOpen = false;
  }

  private cleanVoice(frame: Float32Array<ArrayBuffer>, wanted: boolean): void {
    const out = (opus: Uint8Array, last = false) => {
      this.boardVoice?.(this.boardFrame, last, opus);
      this.boardFrame += this.settings.frameMs / 10;
    };
    // A whisper is for its target only, so it never goes over the direct links
    if (!wanted || this.target !== 0 || !this.boardLive()) {
      const e = this.boardEncoder;
      if (this.boardOpen && e) { this.boardOpen = false; e.flush().then(() => out(new Uint8Array(0), true)).catch(() => {}); }
      return;
    }
    if (!this.boardEncoder || this.boardEncoder.state !== 'configured') {
      if (this.opus) this.boardEncoder = new WasmEncoder(this.opus, this.allowedBitrate(), this.settings.frameMs, p => out(p));
      else {
        const e = new AudioEncoder({
          output: chunk => { const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); out(b); },
          error: () => {}
        });
        e.configure(this.encoderConfig());
        this.boardEncoder = e;
      }
    }
    this.boardOpen = true;
    const e = this.boardEncoder;
    if (e instanceof WasmEncoder) { e.push(frame); return; }
    const data = new AudioData({ format: 'f32-planar', sampleRate: SAMPLE_RATE, numberOfFrames: FRAME, numberOfChannels: 1, timestamp: this.boardTime, data: frame });
    this.boardTime += 10000;
    e.encode(data);
    data.close();
  }

  canTalk(): boolean {
    if (this.call) return !this.call.muted && !this.call.deafened;
    const self = this.client?.self;
    return !!self && this.client!.synced && !self.selfMute && !self.mute && !self.suppress && !self.selfDeaf && !self.deaf;
  }

  // Every 50 ms: the level for the meter. The capture worklet's reading when frames arrive; otherwise
  // the microphone is measured directly (with the input volume applied).
  private tickLevel(): void {
    const now = performance.now();
    if (now - this.lastFrameAt < 300 && this.levelRaw > -100) this.level = this.levelRaw;
    else if (this.analyser && this.analyserBuf && this.micOpen) {
      this.analyser.getFloatTimeDomainData(this.analyserBuf);
      let sum = 0;
      for (const v of this.analyserBuf) sum += v * v;
      const rms = Math.sqrt(sum / this.analyserBuf.length) * this.settings.inputGain;
      this.level = rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
    } else this.level = this.levelRaw;
    if (now - this.diagAt >= 1000) {
      const fps = Math.round((this.frameCount - this.diagFrames) * 1000 / (now - this.diagAt || 1));
      this.diagFrames = this.frameCount;
      this.diagAt = now;
      const t = this.stream?.getAudioTracks()[0];
      this.diag = `mic ${this.micOpen ? 'open' : 'closed'}${t ? ` (${t.readyState}${t.muted ? ', muted by system' : ''}${t.label ? ': ' + t.label : ''})` : ''}; audio clock ${this.ctx?.state ?? 'none'}; ${fps} frames/s (should be ~100)`;
    }
  }

  private onFrame(frame: Float32Array<ArrayBuffer>, rms: number): void {
    this.lastFrameAt = performance.now();
    this.frameCount++;
    this.zeroFrames = rms === 0 ? this.zeroFrames + 1 : 0;
    // Before the level is read, so the meter and voice activity see what is sent
    if (this.settings.autoGainControl) rms = this.autoLevel.process(frame, rms, this.settings.inputGain);
    const db = rms > 0 ? 20 * Math.log10(rms) : -100;
    this.levelRaw = Math.max(-100, db);
    const now = performance.now();
    const s = this.settings;

    let wanted: boolean;
    if (s.mode === 'continuous') wanted = true;
    else if (s.mode === 'ptt') wanted = this.pttDown;
    else {
      const probe = this.probe;
      let voiced: boolean;
      if (probe && s.detector === this.probeKind) {
        probe.push?.(frame);
        voiced = probe.prob * 100 > s.speechThreshold;
      } else if (s.detector === 'gate') {
        voiced = db > s.vadThreshold - (this.gateOpen ? GATE_HYSTERESIS : 0);
      } else voiced = db > s.vadThreshold;
      if (voiced) this.lastVoiceAt = now;
      this.speech = voiced;
      this.gateOpen = now - this.lastVoiceAt < s.vadHoldMs;
      const gate = s.detector === 'gate';
      if (gate) for (let i = 0; i < frame.length; i++) {
        this.gateGain = this.gateOpen ? Math.min(1, this.gateGain + GATE_ATTACK) : Math.max(0, this.gateGain - GATE_RELEASE);
        frame[i] *= this.gateGain;
      }
      // The gate's fade-out is sent too
      wanted = now - this.lastVoiceAt < s.vadHoldMs + (gate ? GATE_RELEASE_MS : 0);
    }
    if (this.testing) this.playback?.port.postMessage({ session: -1, pcm: frame.slice() });
    // Speaking into a muted microphone: remind, at most every 8 seconds
    const self = this.client?.self;
    if (wanted && s.mode === 'vad' && self && (self.selfMute || self.mute) && !self.selfDeaf && now - this.lastMutedReminder > 8000) {
      this.lastMutedReminder = now;
      this.onTalkingWhileMuted?.();
    }
    // Soundboard sound goes out whatever the voice gate or push to talk say (not while muted: the server drops a muted person's audio).
    // While only it is sounding, the microphone is left out of what is sent.
    const music = this.call ? undefined : this.board.shift();
    const voiceWanted = wanted;
    if (this.boardVoice && !this.call) this.cleanVoice(frame.slice(), voiceWanted && this.canTalk());
    if (music) {
      if (!voiceWanted) frame.fill(0);
      for (let i = 0; i < frame.length; i++) frame[i] = Math.max(-1, Math.min(1, frame[i] + music[i]));
      wanted = true;
    }
    wanted &&= this.canTalk() && !!this.encoder && this.encoder.state === 'configured';

    const lead = s.mode === 'vad' && s.detector !== 'gate' && !music;
    if (music) this.preroll.length = 0;
    if (wanted && !this.open) {
      this.open = true;
      this.transmitting = true;
      // Start with the frames just before this one, the first of them fading in
      const before = lead ? this.preroll.splice(0) : [];
      if (lead) {
        const first = before[0] ?? frame;
        for (let i = 0, n = Math.min(PREROLL_FADE, first.length); i < n; i++) first[i] *= i / n;
      }
      for (const f of before) this.encodeFrame(f);
    }
    if (!wanted && this.open) { this.preroll.length = 0; this.endTransmission(); return; }
    if (!this.open) {
      if (lead) {
        // Recycle the oldest copy once the list is full (the frame itself is the worklet's, so it is copied)
        const keep = this.preroll.length >= PREROLL_FRAMES ? this.preroll.shift()! : new Float32Array(FRAME);
        keep.set(frame);
        this.preroll.push(keep);
      }
      return;
    }

    this.encodeFrame(frame);
  }

  private encodeFrame(frame: Float32Array<ArrayBuffer>): void {
    const encoder = this.encoder;
    if (!encoder || encoder.state !== 'configured') return;
    if (encoder instanceof WasmEncoder) return encoder.push(frame);
    const data = new AudioData({
      format: 'f32-planar', sampleRate: SAMPLE_RATE, numberOfFrames: FRAME, numberOfChannels: 1,
      timestamp: this.sampleTime, data: frame
    });
    this.sampleTime += 10000;
    encoder.encode(data);
    data.close();
  }

  private onEncoded(chunk: EncodedAudioChunk): void {
    const opus = new Uint8Array(chunk.byteLength);
    chunk.copyTo(opus);
    this.onPacket(opus);
  }

  private onPacket(opus: Uint8Array): void {
    if (this.stopping) { this.held.push(opus); return; }
    this.sendPacket(opus, false);
  }

  private sendPacket(opus: Uint8Array, last: boolean): void {
    if (this.call) {
      this.call.send(opus, this.frameCounter, last, this.levelRaw);
      this.frameCounter += this.settings.frameMs / 10;
      this.stats.sent++;
      return;
    }
    const client = this.client;
    if (!client) return;
    client.sendVoice(encodeVoice({ target: this.target, frame: this.frameCounter, opus, last }, client.protobufVoice));
    this.frameCounter += this.settings.frameMs / 10;
    this.stats.sent++;
  }

  // Flush what the encoder still holds and mark the final packet, so receivers end the stream cleanly
  private endTransmission(): void {
    if (!this.open) return;
    this.open = false;
    this.transmitting = false;
    const enc = this.encoder;
    if (!enc || enc.state !== 'configured') return;
    this.stopping = true;
    enc.flush().then(() => {
      const held = this.held;
      this.held = [];
      this.stopping = false;
      held.forEach((opus, i) => this.sendPacket(opus, i === held.length - 1));
      if (!held.length) this.sendPacket(new Uint8Array(0), true);
    }).catch(() => { this.stopping = false; this.held = []; });
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    if (e.code !== this.settings.pttKey || e.repeat) return;
    // Typing in a text field does not trigger push to talk
    const t = e.target as HTMLElement | null;
    if (down && t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (this.pttDown === down) return;
    this.pttDown = down;
    if (this.settings.mode === 'ptt' && this.client) {
      const self = this.client.self;
      if (down && self && (self.selfMute || self.mute)) this.onTalkingWhileMuted?.();
      else this.onPtt?.(down);
    }
  }

  // ─── Receiving ──────────────────────────────────────────────────────────────

  private receive(raw: Uint8Array): void {
    const p = decodeVoice(raw);
    // While a direct link brings this person's sound apart, the server's mix of it is not played too (whispers still are)
    if (p && !(p.target === 0 && performance.now() - (this.directAt.get(p.session) ?? -1e9) < 600)) this.play(p);
  }

  // A server user's sound over a direct link: voice and effects follow their own levels, the music has its own
  private directAt = new Map<number, number>();
  private boardKeys = new Map<number, string>();
  private directTalk = new Map<number, ReturnType<typeof setTimeout>>();
  private static readonly BOARD_SESSION = 0x20000000;

  receiveBoard(user: { session: number; hash: string; name: string }, kind: number, frame: number, last: boolean, opus: Uint8Array): void {
    if (this.call) return;
    const id = user.session;
    this.directAt.set(id, performance.now());
    const session = VoiceEngine.BOARD_SESSION + kind * 0x100000 + id;
    const key = userKey(user);
    this.boardKeys.set(session, ['', 'music:', 'fx:'][kind] + key);
    this.play({ session, target: 0, frame, opus, last });
    if (kind !== 0 || this.settings.localMutes[key]) return;
    this.talking[id] = true;
    clearTimeout(this.directTalk.get(id));
    this.directTalk.set(id, setTimeout(() => { delete this.talking[id]; }, 400));
  }

  setServerMusicVolume(user: { session: number; hash: string; name: string }, volume: number): void {
    const hash = `music:${userKey(user)}`;
    this.setUserVolume({ session: VoiceEngine.BOARD_SESSION + 0x100000 + user.session, hash, name: hash }, volume, musicGain(volume));
    if (volume > 0 && this.settings.localMutes[hash]) this.setServerMusicMute(user, false);
  }
  setServerMusicMute(user: { session: number; hash: string; name: string }, muted: boolean): void {
    const hash = `music:${userKey(user)}`;
    this.setLocalMute({ session: VoiceEngine.BOARD_SESSION + 0x100000 + user.session, hash, name: hash }, muted);
  }

  // ─── Calls with friends ─────────────────────────────────────────────────────

  // Friends' sessions are numbered above anything a server hands out (they are 32-bit and small)
  static readonly CALL_SESSION = 0x7fff0001;

  // A group call's members are sessions above CALL_SESSION: CALL_SESSION + 1 + the member's number in the roster. Their volume and
  // local mute are kept under the member's key (setGroupMembers), as friends' are under their hash.
  static groupSession = (id: number) => VoiceEngine.CALL_SESSION + 1 + id;
  // A member's music (the soundboard) is a stream of its own beside their voice: its own decoder, and its own volume and mute that follow
  // `music:` + their key, so nothing of their voice (or of my mute of them) touches it
  static musicSession = (id: number) => VoiceEngine.CALL_SESSION + 1 + 0x1000 + id;
  // A member's sound effects are a third stream beside their voice and their music: its own decoder, and its own volume and mute that follow
  // `fx:` + their key (kept between runs of the app like the others), so a person's effects are as loud as I set them for every effect they play
  static fxSession = (id: number) => VoiceEngine.CALL_SESSION + 1 + 0x2000 + id;
  // Every member's effects are muted for me (the Effects menu's speaker button); set by the soundboard, kept by it between runs
  fxMuteAll = false;
  private groupKeys = new Map<number, string>();
  // A session that has been silent this long gives up its decoder, so at most a few are alive at once
  private static readonly IDLE_MS = 5000;
  private sweep: ReturnType<typeof setInterval> | undefined;

  async joinCall(link: CallLink): Promise<void> {
    this.call = link;
    this.frameCounter = 0;
    clearInterval(this.sweep);
    this.sweep = setInterval(() => this.dropIdle(), 1000);
    this.startCallLog();
    await this.start();
    this.refresh();
  }

  // While a call is on, one line every 5 s goes to libertad.log: where in the chain (microphone, encoder, line, decoder, speakers) a
  // silence starts. lag = how late this timer ran (a page that is held back or busy runs it late); clock = how much audio time passed
  // (5 s when the speakers are fed); frames, sent, got, decoded = what went through in these 5 s.
  private callLog: ReturnType<typeof setInterval> | undefined;
  private startCallLog(): void {
    clearInterval(this.callLog);
    let at = performance.now(), clock = this.ctx?.currentTime ?? 0;
    let prev = { frames: this.frameCount, sent: this.stats.sent, got: this.stats.received, dec: this.stats.decoded, lost: this.stats.lost };
    this.callLog = setInterval(() => {
      if (!this.call) { clearInterval(this.callLog); return; }
      const now = performance.now(), t = this.ctx?.currentTime ?? 0;
      const track = this.stream?.getAudioTracks()[0];
      let dq = 0;
      for (const d of this.decoders.values()) if (typeof AudioDecoder !== 'undefined' && d.decoder instanceof AudioDecoder) dq += d.decoder.decodeQueueSize;
      const eq = typeof AudioEncoder !== 'undefined' && this.encoder instanceof AudioEncoder ? this.encoder.encodeQueueSize : 0;
      const cur = { frames: this.frameCount, sent: this.stats.sent, got: this.stats.received, dec: this.stats.decoded, lost: this.stats.lost };
      console.warn('[voice] call', JSON.stringify({
        lag: Math.round(now - at - 5000), clock: +(t - clock).toFixed(2), ctx: this.ctx?.state ?? 'none', running: this.running,
        vis: document.visibilityState, focus: document.hasFocus(),
        mic: track ? `${track.readyState}${track.muted ? '+muted' : ''}${track.enabled ? '' : '+off'}` : 'none', talk: this.canTalk(),
        frames: cur.frames - prev.frames, sent: cur.sent - prev.sent, got: cur.got - prev.got, decoded: cur.dec - prev.dec, lost: cur.lost - prev.lost,
        decQ: dq, encQ: eq, level: Math.round(this.levelRaw)
      }));
      at = now; clock = t; prev = cur;
    }, 5000);
  }

  leaveCall(): void {
    clearInterval(this.callLog);
    clearInterval(this.sweep);
    if (!this.call) return;
    this.endTransmission();
    this.call = null;
    this.dropSession(VoiceEngine.CALL_SESSION);
    for (const session of [...this.decoders.keys()]) if (session > VoiceEngine.CALL_SESSION) this.dropSession(session);
    this.groupKeys.clear();
    if (this.client) this.refresh();
    else if (!this.testing) this.stop();
  }

  // The call's mute or deafen changed: the microphone is let go or taken again
  refresh(): void {
    this.syncInput().catch(() => {});
  }

  receiveCall(frame: number, last: boolean, opus: Uint8Array): void {
    if (this.call) this.play({ session: VoiceEngine.CALL_SESSION, target: 0, frame, opus, last });
  }

  // A member of a group call, by their number in the roster
  receiveGroup(memberId: number, frame: number, last: boolean, opus: Uint8Array, music = false, fx = false): void {
    if (!this.call) return;
    const session = fx ? VoiceEngine.fxSession(memberId) : music ? VoiceEngine.musicSession(memberId) : VoiceEngine.groupSession(memberId);
    this.play({ session, target: 0, frame, opus, last });
  }

  // A group member's voice is being heard right now (the ring around them in the call window)
  groupTalking(memberId: number): boolean { return !!this.talking[VoiceEngine.groupSession(memberId)]; }

  // A group member's volume (0 to 2, 1 is as sent) and my own mute of them: kept by their call key, like a person's on a server
  memberVolume = (key: string): number => this.settings.userVolumes[key] ?? 1;
  memberMuted = (key: string): boolean => !!this.settings.localMutes[key];
  setMemberVolume(id: number, key: string, volume: number): void { this.setUserVolume({ session: VoiceEngine.groupSession(id), hash: key, name: key }, volume); }
  setMemberMute(id: number, key: string, muted: boolean): void { this.setLocalMute({ session: VoiceEngine.groupSession(id), hash: key, name: key }, muted); }

  // The same for a member's music: what I hear of it, apart from their voice
  memberMusicVolume = (key: string): number => this.settings.userVolumes[`music:${key}`] ?? MUSIC_DEFAULT;
  memberMusicMuted = (key: string): boolean => !!this.settings.localMutes[`music:${key}`];
  setMemberMusicVolume(id: number, key: string, volume: number): void {
    const hash = `music:${key}`;
    this.setUserVolume({ session: VoiceEngine.musicSession(id), hash, name: hash }, volume, musicGain(volume));
    // Moving the slider up from nothing lifts my mute of it, as on any volume control
    if (volume > 0 && this.memberMusicMuted(key)) this.setMemberMusicMute(id, key, false);
  }
  setMemberMusicMute(id: number, key: string, muted: boolean): void { const hash = `music:${key}`; this.setLocalMute({ session: VoiceEngine.musicSession(id), hash, name: hash }, muted); }

  // The same for a member's sound effects: what I hear of the effects they play, apart from their voice and their music
  memberFxVolume = (key: string): number => this.settings.userVolumes[`fx:${key}`] ?? 1;
  memberFxMuted = (key: string): boolean => !!this.settings.localMutes[`fx:${key}`];
  setMemberFxVolume(id: number, key: string, volume: number): void {
    const hash = `fx:${key}`;
    this.setUserVolume({ session: VoiceEngine.fxSession(id), hash, name: hash }, volume, musicGain(volume));
    if (volume > 0 && this.memberFxMuted(key)) this.setMemberFxMute(id, key, false);
  }
  setMemberFxMute(id: number, key: string, muted: boolean): void { const hash = `fx:${key}`; this.setLocalMute({ session: VoiceEngine.fxSession(id), hash, name: hash }, muted); }

  // Who the group's members are (number and call key): a member who left loses their decoder, and volumes follow the key
  setGroupMembers(members: { id: number; key: string }[]): void {
    const now = new Map<number, string>();
    for (const m of members) { now.set(VoiceEngine.groupSession(m.id), m.key); now.set(VoiceEngine.musicSession(m.id), `music:${m.key}`); now.set(VoiceEngine.fxSession(m.id), `fx:${m.key}`); }
    for (const session of [...this.groupKeys.keys()]) if (!now.has(session)) this.dropSession(session);
    this.groupKeys = now;
  }

  private dropIdle(): void {
    const at = performance.now();
    for (const [session, d] of this.decoders) if (session > VoiceEngine.CALL_SESSION && at - d.lastAt > VoiceEngine.IDLE_MS) this.dropSession(session);
  }

  private play(p: VoicePacket): void {
    this.stats.received++;
    const self = this.client?.self;
    const isCall = p.session >= VoiceEngine.CALL_SESSION;
    if (!this.ctx || !this.playback || (isCall ? !this.call || this.call.deafened : self?.selfDeaf || self?.deaf)) return;
    const user = isCall ? undefined : this.client?.users.get(p.session);
    const memberKey = this.groupKeys.get(p.session) ?? this.boardKeys.get(p.session);
    if (user && this.settings.localMutes[userKey(user)]) return;
    if (memberKey && this.settings.localMutes[memberKey]) return;
    if (memberKey?.startsWith('fx:') && this.fxMuteAll) return;

    let d = this.decoders.get(p.session);
    if (!d) {
      const session = p.session;
      let decoder: AudioDecoder | WasmDecoder;
      if (this.opus) decoder = new WasmDecoder(this.opus);
      else {
        decoder = new AudioDecoder({
          output: data => this.onDecoded(session, data),
          error: () => this.dropSession(session)
        });
        decoder.configure({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
      }
      d = { decoder, lastFrame: -1, lastAt: 0, timer: null };
      this.decoders.set(session, d);
      if (user) this.setSessionGain(session, this.settings.userVolumes[userKey(user)] ?? 1);
      else if (memberKey) {
        const v = this.settings.userVolumes[memberKey] ?? (memberKey.startsWith('music:') ? MUSIC_DEFAULT : 1);
        this.setSessionGain(session, memberKey.startsWith('music:') || memberKey.startsWith('fx:') ? musicGain(v) : v);
      }
    }
    const now = performance.now();
    // A packet that comes after a later one (over UDP, or a second path during a change of relay) or twice: played now it would
    // put old speech after new, a stutter the decoder cannot hide. Only a short way back counts; a counter that starts over
    // (a new transmission) is far behind and is taken as new.
    if (d.lastFrame >= 0 && !d.ended && p.frame <= d.lastFrame && d.lastFrame - p.frame < 30 && now - d.lastAt < 500 && p.opus.length) return;
    d.ended = p.last;
    d.lastAt = now;
    if (d.lastFrame >= 0 && p.frame > d.lastFrame + 6 && p.frame - d.lastFrame < 500) this.stats.lost++;
    d.lastFrame = p.frame;

    if (p.opus.length) {
      if (d.decoder instanceof WasmDecoder) {
        const pcm = d.decoder.decode(p.opus);
        if (pcm) {
          this.stats.decoded++;
          this.playback?.port.postMessage({ session: p.session, pcm }, [pcm.buffer]);
        }
      } else d.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.frame * 10000, data: p.opus }));
    }
    // The end of a transmission: the player then knows that running dry is the speaker having finished, not the audio being late
    if (p.last) this.playback?.port.postMessage({ session: p.session, end: true });
    if (!this.talking[p.session]) this.talking[p.session] = true;
    if (d.timer) clearTimeout(d.timer);
    // Speaking ends with the terminator, or when packets stop arriving
    d.timer = setTimeout(() => { delete this.talking[p.session]; }, p.last ? this.settings.jitterMs + 60 : 400);
  }

  private onDecoded(session: number, data: AudioData): void {
    const pcm = new Float32Array(data.numberOfFrames);
    data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
    data.close();
    this.stats.decoded++;
    this.playback?.port.postMessage({ session, pcm }, [pcm.buffer]);
  }

  private dropSession(session: number): void {
    const d = this.decoders.get(session);
    if (d) {
      if (d.timer) clearTimeout(d.timer);
      try { d.decoder.close(); } catch { /* closed */ }
      this.decoders.delete(session);
    }
    this.playback?.port.postMessage({ drop: session });
    delete this.talking[session];
  }

  private onLevels(_levels: Record<number, number>): void {
    // Per-speaker peaks from the playback worklet, for future meters
  }

  // ─── Per-user controls ──────────────────────────────────────────────────────

  private setSessionGain(session: number, gain: number): void {
    this.sessionGains.set(session, gain);
    this.playback?.port.postMessage({ session, gain });
  }

  // `gain` is what is heard when it is not the stored slider position itself (the music goes through a curve)
  setUserVolume(user: { session: number; hash: string; name: string }, volume: number, gain: number = volume): void {
    this.settings.userVolumes[userKey(user)] = volume;
    this.save();
    this.setSessionGain(user.session, gain);
    // Their voice over a direct link follows the same level
    if (user.session < VoiceEngine.BOARD_SESSION) this.setSessionGain(VoiceEngine.BOARD_SESSION + user.session, gain);
  }

  setLocalMute(user: { session: number; hash: string; name: string }, muted: boolean): void {
    if (muted) this.settings.localMutes[userKey(user)] = true;
    else delete this.settings.localMutes[userKey(user)];
    this.save();
    if (muted) this.dropSession(user.session);
  }

  setTesting(on: boolean): void {
    this.testing = on;
    this.syncInput();
    if (on) this.start();
    else {
      this.playback?.port.postMessage({ drop: -1 });
      if (!this.client) this.stop();
    }
  }
}

export const voice = new VoiceEngine();
