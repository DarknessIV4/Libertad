// The soundboard's player, shared by the bar under the channel list (SoundboardBar), the playlist menu (SoundboardMenu) and the call's
// list of people (GroupSidebar). It plays the music of the playlist (see soundboard-library.svelte.ts) on this computer: a song clicked in
// the menu starts at once, Previous and Next walk the playlist in the order the menu shows it (or at random with shuffle on), the sound
// that ends goes on to the next one (or starts again with repeat on). The volume and the mute are what I hear of it.
//
// In a group call the music is also sent to the others, as a stream of its own beside my voice: it is taken before my volume and mute
// (those are only what I hear), it goes whether I am muted or deafened or not, and each listener has a volume and a mute of their own
// for it (see voice.svelte.ts). While a call is on, `send` is set (see p2p.svelte.ts) and the music is encoded to Opus and handed to it.
import { soundboardApi } from './soundboard-source.ts';
import { effectsApi } from './effects-source.ts';
import { youtubeAudio, youtubeAudioProgress, isYoutubeTrack, YT_PREFIX } from './youtube-audio.ts';
import { soundboardLibrary as lib } from './soundboard-library.svelte.ts';
import { voice } from './audio/voice.svelte.ts';
import { load, save } from './storage.ts';
import { musicGain } from './audio/music-gain.ts';
import { WasmEncoder } from './audio/opus-wasm.ts';
import { loadOpus } from './audio/opus-load.ts';
import captureUrl from './audio/capture.worklet.ts?worker&url';

// Where a packet of the music goes (the call): its number in 10 ms steps, whether it ends the music, and the Opus packet
export type MusicSend = (frame: number, last: boolean, opus: Uint8Array) => void;

const RATE = 48000;
// The music goes out as 20 ms packets of mono Opus, tuned for music (a voice's codec would make it thin)
const MUSIC_BITRATE = 96000;
const MUSIC_FRAME_US = 20000;

export interface SoundboardTrack { path: string; name: string; }

const MIME: Record<string, string> = {
  mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg; codecs=opus', m4a: 'audio/mp4',
  aac: 'audio/aac', weba: 'audio/webm', webm: 'audio/webm', aiff: 'audio/aiff', aif: 'audio/aiff', mka: 'audio/x-matroska', wma: 'audio/x-ms-wma'
};
const mimeOf = (path: string): string => MIME[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? '';
// Previous starts the sound again when it is past its first seconds
const RESTART_AFTER = 3;
// How many songs of the playlist are remembered as played, for Previous while shuffle is on
const HISTORY = 200;
const VOLUME_KEY = 'libertad.soundboard.volume';

// A stream of the player into the call: what the source plays is mixed to mono, cut into 10 ms pieces by the capture worklet and encoded to Opus
// while `active()` is true; when it stops (paused, or the end) the encoder is emptied and the stream is ended. The music and the effects each
// have one of their own (their own encoder, their own packet numbers), so they reach the others as two streams and are heard apart.
const loadedModules = new WeakSet<AudioContext>();
class CallTap {
  // The way to the call (null when no call is on)
  private send: MusicSend | null = null;
  // The encoder is the browser's own, or libopus in WebAssembly where there is no WebCodecs audio (some phones' browsers)
  private tap: { mono: GainNode; node: AudioWorkletNode; source: AudioNode; encoder: AudioEncoder | WasmEncoder } | null = null;
  private tapping = false;
  private streaming = false;
  private frameCounter = 0;
  private sampleTime = 0;
  private readonly ctx: () => AudioContext | null;
  private readonly source: () => AudioNode | null;
  private readonly active: () => boolean;
  constructor(ctx: () => AudioContext | null, source: () => AudioNode | null, active: () => boolean) {
    this.ctx = ctx; this.source = source; this.active = active;
  }

  setSend(send: MusicSend | null): void {
    this.send = send;
    if (send) { if (this.ctx()) void this.start(); } else this.stop();
  }
  // The player was made: a stream that was waiting for it can begin
  ready(): void { if (this.send) void this.start(); }

  private async start(): Promise<void> {
    const ctx = this.ctx(), source = this.source();
    if (!ctx || !source || this.tap || this.tapping) return;
    this.tapping = true;
    try {
      if (!loadedModules.has(ctx)) { await ctx.audioWorklet.addModule(captureUrl); loadedModules.add(ctx); }
      if (!this.send || this.tap) return;
      const config = {
        codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: MUSIC_BITRATE,
        opus: { application: 'audio', signal: 'music', frameDuration: MUSIC_FRAME_US, complexity: 9, useinbandfec: false, usedtx: false }
      } as AudioEncoderConfig;
      let encoder: AudioEncoder | WasmEncoder;
      if (typeof AudioEncoder !== 'undefined' && (await AudioEncoder.isConfigSupported(config).catch(() => ({ supported: false }))).supported) {
        if (!this.send || this.tap) return;
        const native = new AudioEncoder({
          output: chunk => {
            const opus = new Uint8Array(chunk.byteLength);
            chunk.copyTo(opus);
            this.emit(false, opus);
          },
          error: () => { this.stop(); }
        });
        native.configure(config);
        encoder = native;
      } else {
        const opus = await loadOpus();
        if (!this.send || this.tap) return;
        encoder = new WasmEncoder(opus, MUSIC_BITRATE, MUSIC_FRAME_US / 1000, packet => this.emit(false, packet), true);
      }
      // The capture worklet reads the first channel only: the two channels are first mixed into one
      const mono = ctx.createGain();
      mono.channelCount = 1;
      mono.channelCountMode = 'explicit';
      mono.channelInterpretation = 'speakers';
      const node = new AudioWorkletNode(ctx, 'libertad-capture', { numberOfOutputs: 0 });
      node.port.onmessage = e => this.onFrame(e.data.frame as Float32Array<ArrayBuffer>);
      source.connect(mono).connect(node);
      this.tap = { mono, node, source, encoder };
      this.sampleTime = 0;
    } catch { /* no way to encode here: the sound is only heard on this device */ }
    finally { this.tapping = false; }
  }

  private stop(): void {
    const t = this.tap;
    this.tap = null;
    this.streaming = false;
    if (!t) return;
    t.node.port.onmessage = null;
    try { t.source.disconnect(t.mono); } catch { /* gone */ }
    try { t.mono.disconnect(); } catch { /* gone */ }
    try { t.node.disconnect(); } catch { /* gone */ }
    try { t.encoder.close(); } catch { /* closed */ }
  }

  // A 10 ms piece: encoded while the sound plays; when it stops the encoder is emptied and the stream is ended
  private onFrame(frame: Float32Array<ArrayBuffer>): void {
    const t = this.tap;
    if (!t || t.encoder.state !== 'configured') return;
    if (!this.active()) {
      if (this.streaming) this.end(t.encoder);
      return;
    }
    this.streaming = true;
    if (t.encoder instanceof WasmEncoder) { t.encoder.push(frame); return; }
    const data = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: frame.length, numberOfChannels: 1, timestamp: this.sampleTime, data: frame });
    this.sampleTime += 10000;
    t.encoder.encode(data);
    data.close();
  }

  private end(encoder: AudioEncoder | WasmEncoder): void {
    this.streaming = false;
    encoder.flush().then(() => { if (this.tap?.encoder === encoder && !this.streaming) this.emit(true, new Uint8Array(0)); }).catch(() => {});
  }

  private emit(last: boolean, opus: Uint8Array): void {
    if (!this.send) return;
    this.send(this.frameCounter, last, opus);
    this.frameCounter += MUSIC_FRAME_US / 10000;
  }
}

class Soundboard {
  // The sound that is loaded (playing or paused); null before the first one is chosen
  current = $state<SoundboardTrack | null>(null);
  playing = $state(false);
  // Seconds into the current sound, and how long it is
  position = $state(0);
  duration = $state(0);
  // Shuffle: Next (and the end of a sound) goes to a sound picked at random; repeat: the sound that ends starts again
  shuffle = $state(false);
  repeat = $state(false);
  // What I hear of it: 0 to 1, and a mute that keeps the volume where it was
  // (both are kept between runs of the app)
  volume = $state(1);
  muted = $state(false);
  // The same for the effects I play (what I hear of my own effects; what I hear of the others' is set for each person, see voice.svelte.ts)
  fxVolume = $state(1);
  fxMuted = $state(false);
  // The speaker button of the Effects menu: every effect is muted for me (mine and everyone's), each person's own level kept as it was
  fxMuteAll = $state(false);
  // The effect that is sounding now (its file), null when none is
  fxPlaying = $state<string | null>(null);
  fxError = $state('');
  constructor() {
    const s = load<{ volume?: number; muted?: boolean; fxVolume?: number; fxMuted?: boolean; fxMuteAll?: boolean }>(VOLUME_KEY, {});
    if (typeof s.volume === 'number' && Number.isFinite(s.volume)) this.volume = Math.max(0, Math.min(1, s.volume));
    this.muted = s.muted === true;
    if (typeof s.fxVolume === 'number' && Number.isFinite(s.fxVolume)) this.fxVolume = Math.max(0, Math.min(1, s.fxVolume));
    this.fxMuted = s.fxMuted === true;
    this.fxMuteAll = s.fxMuteAll === true;
    voice.fxMuteAll = this.fxMuteAll;
  }
  private remember(): void { save(VOLUME_KEY, { volume: this.volume, muted: this.muted, fxVolume: this.fxVolume, fxMuted: this.fxMuted, fxMuteAll: this.fxMuteAll }); }
  // The last sound that could not be played (gone, or not readable), for the title of the bar
  error = $state('');

  private audio: HTMLAudioElement | null = null;
  // The sound I hear goes through the context: source -> my volume -> the speakers; what is sent is taken from the source before the volume
  private ctx: AudioContext | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private local: GainNode | null = null;
  // Effects have a way of their own (so one does not stop the music, nor the music an effect): each is decoded and played from memory into a bus,
  // and the bus goes to my speakers (after my effects volume) and to the call (a stream of its own)
  private fxBus: GainNode | null = null;
  private fxLocal: GainNode | null = null;
  private fxNode: AudioBufferSourceNode | null = null;
  // The effects decoded lately (an effect is short, and played again and again), the oldest let go when there are too many
  private fxCache = new Map<string, AudioBuffer>();
  private fxToken = 0;
  // The two streams to the call: the music, and the effects (apart, see CallTap)
  private readonly musicTap = new CallTap(() => this.ctx, () => this.source, () => this.playing);
  private readonly fxTap = new CallTap(() => this.ctx, () => this.fxBus, () => this.fxPlaying !== null);
  private sink: string | null = null;
  private graphing: Promise<HTMLAudioElement> | null = null;
  private url = '';
  // A later play() makes an earlier one that is still reading its file stop
  private token = 0;
  private history: string[] = [];
  // The next play() is a step back: the sound it leaves is not put on the history (or Previous would bounce between two sounds)
  private stepBack = false;

  // A YouTube video that was chosen plays on its own, without a playlist
  get ready(): boolean { return lib.queue.length > 0 || !!this.current; }
  // A video's audio is being fetched from YouTube (a few seconds before it starts)
  fetching = $state(false);
  // How far that is, 0 to 100; null until yt-dlp says (it is still starting, or looking the video up)
  fetchPct = $state<number | null>(null);

  // The player and its audio graph, made when the first sound is played (a click: the browser lets the sound start only then)
  private graph(): Promise<HTMLAudioElement> {
    return this.graphing ??= (async () => {
      const ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'playback' });
      const a = new Audio();
      a.preload = 'auto';
      a.onplay = () => { this.playing = true; };
      a.onpause = () => { if (!a.ended) this.playing = false; };
      a.ontimeupdate = () => { this.position = a.currentTime; };
      a.ondurationchange = () => { this.duration = Number.isFinite(a.duration) ? a.duration : 0; };
      a.onended = () => this.ended();
      const source = ctx.createMediaElementSource(a);
      const local = ctx.createGain();
      local.gain.value = this.muted ? 0 : musicGain(this.volume);
      source.connect(local).connect(ctx.destination);
      // The effects: sounds -> the bus -> my effects volume -> the speakers, and the bus -> the call's tap
      const fxBus = ctx.createGain();
      const fxLocal = ctx.createGain();
      fxLocal.gain.value = this.fxMuted || this.fxMuteAll ? 0 : musicGain(this.fxVolume);
      fxBus.connect(fxLocal).connect(ctx.destination);
      this.fxBus = fxBus; this.fxLocal = fxLocal;
      this.ctx = ctx; this.source = source; this.local = local; this.audio = a;
      await this.applySink();
      // To a server's voice (music and effects together); voice ignores it when no server is connected
      try {
        if (!loadedModules.has(ctx)) { await ctx.audioWorklet.addModule(captureUrl); loadedModules.add(ctx); }
        const mono = ctx.createGain();
        mono.channelCount = 1;
        mono.channelCountMode = 'explicit';
        const tap = new AudioWorkletNode(ctx, 'libertad-capture', { numberOfOutputs: 0 });
        tap.port.onmessage = e => { if (this.playing || this.fxPlaying !== null) voice.mixBoard(e.data.frame); };
        source.connect(mono);
        fxBus.connect(mono).connect(tap);
      } catch { /* heard on this device only */ }
      // The call began before the first sound: the music can go to it now
      this.musicTap.ready();
      this.fxTap.ready();
      return a;
    })();
  }

  // The speakers are the ones chosen for voice (Settings > Devices)
  private async applySink(): Promise<void> {
    const ctx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    const want = voice.settings.outputDevice === 'default' ? '' : voice.settings.outputDevice;
    if (!ctx?.setSinkId || this.sink === want) return;
    this.sink = want;
    try { await ctx.setSinkId(want); } catch { this.sink = null; }
  }

  // ─── To the call ────────────────────────────────────────────────────────────

  // The ways to the call (null when no call is on): the music and the effects are sent while set, whatever my mute and deafen are
  setSend(send: MusicSend | null): void { this.musicTap.setSend(send); }
  setFxSend(send: MusicSend | null): void { this.fxTap.setSend(send); }

  // Starts a song from the playlist. `auto`: it follows the one that ended, so one that can not be played is passed over
  async play(song: SoundboardTrack, auto = false, skipped = 0): Promise<void> {
    const yt = isYoutubeTrack(song.path);
    const api = soundboardApi;
    if (yt ? !youtubeAudio : !api) return;
    const mine = ++this.token;
    const a = await this.graph();
    if (mine !== this.token) return;
    await this.ctx?.resume().catch(() => {});
    void this.applySink();
    const back = this.stepBack;
    this.stepBack = false;
    if (!back && this.current && this.current.path !== song.path) {
      this.history.push(this.current.path);
      if (this.history.length > HISTORY) this.history.shift();
    }
    this.current = { path: song.path, name: song.name };
    this.position = 0;
    this.duration = 0;
    this.error = '';
    this.fetching = yt;
    this.fetchPct = null;
    try {
      let bytes: Uint8Array, type: string;
      // Where a video's audio was kept (the app's data): from then on it is a song of the Youtube section, under that path
      let kept = '';
      if (yt) {
        const id = song.path.slice(YT_PREFIX.length);
        const off = youtubeAudioProgress?.((of, pct) => { if (of === id && mine === this.token) this.fetchPct = pct; });
        const got = await youtubeAudio!(id, song.name).finally(() => off?.());
        bytes = got.bytes; type = MIME[got.ext] ?? ''; kept = got.path;
      } else { bytes = await api!.read(song.path); type = mimeOf(song.path); }
      if (mine !== this.token) return;
      this.fetching = false;
      if (kept) { this.current = { path: kept, name: song.name }; void lib.refreshYoutube(); }
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = url;
      a.src = url;
      await a.play();
    } catch (e) {
      if (mine !== this.token) return;
      this.fetching = false;
      // A play() that was interrupted by a newer one is not a failure
      if ((e as Error)?.name === 'AbortError') return;
      this.playing = false;
      // The main process's errors come wrapped as "Error invoking remote method ...: Error: <what happened>"
      const why = ((e as Error)?.message || '').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
      this.error = `${song.name}: ${why || 'could not be played'}`;
      // Go on to the next one when it was the end of a sound that brought us here; never round the whole playlist
      if (auto && skipped + 1 < lib.queue.length) this.step(1, true, skipped + 1);
    }
  }

  // Plays an effect once, from its start (clicked again, it starts again). It is read from the app's own copy and decoded from its bytes (whatever
  // the file's name says), so it does not depend on the browser's media loader. It goes to the others by a stream of its own (the effects'),
  // it is not music: it does not become the current sound, does not touch the playlist, and no name of it is told to the call, so nothing
  // shows under my card. The music goes on as it was.
  async playEffect(song: SoundboardTrack): Promise<void> {
    const api = effectsApi;
    if (!api) return;
    const mine = ++this.fxToken;
    await this.graph();
    const ctx = this.ctx, bus = this.fxBus;
    if (!ctx || !bus || mine !== this.fxToken) return;
    await ctx.resume().catch(() => {});
    void this.applySink();
    this.fxError = '';
    try {
      let buffer = this.fxCache.get(song.path);
      if (!buffer) {
        const bytes = await api.read(song.path);
        if (mine !== this.fxToken) return;
        buffer = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
        this.fxCache.set(song.path, buffer);
        if (this.fxCache.size > 12) this.fxCache.delete(this.fxCache.keys().next().value as string);
      }
      if (mine !== this.fxToken) return;
      try { this.fxNode?.stop(); } catch { /* already over */ }
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(bus);
      node.onended = () => { if (this.fxNode === node) { this.fxNode = null; this.fxPlaying = null; } };
      this.fxNode = node;
      this.fxPlaying = song.path;
      node.start();
    } catch (e) {
      if (mine !== this.fxToken) return;
      this.fxPlaying = null;
      this.fxError = `${song.name}: ${(e as Error)?.message || 'could not be played'}`;
    }
  }
  // An effect that was deleted from the app is let go of
  dropEffect(path: string): void { this.fxCache.delete(path); }

  // The song `by` places from the current one in the playlist (wrapping round); a random one other than the current with shuffle
  private pick(by: 1 | -1): SoundboardTrack | null {
    const q = lib.queue;
    if (!q.length) return null;
    const at = this.current ? q.findIndex(s => s.path === this.current!.path) : -1;
    if (this.shuffle && q.length > 1) {
      if (by < 0) {
        // Previous goes back through what was played
        while (this.history.length) {
          const back = q.find(s => s.path === this.history.pop());
          if (back && back.path !== this.current?.path) return back;
        }
      }
      const i = Math.floor(Math.random() * (q.length - 1));
      return q[i >= at && at >= 0 ? i + 1 : i];
    }
    if (at < 0) return by > 0 ? q[0] : q[q.length - 1];
    return q[(at + by + q.length) % q.length];
  }

  private step(by: 1 | -1, auto = false, skipped = 0): void {
    const song = this.pick(by);
    if (!song) return;
    this.stepBack = by < 0;
    void this.play(song, auto, skipped);
  }

  previous(): void {
    if (!this.ready) return;
    // Past the first seconds, Previous starts the sound again; at the start it goes to the sound before
    if (this.audio && this.current && this.audio.currentTime > RESTART_AFTER) this.seek(0);
    else this.step(-1);
  }
  next(): void {
    if (!this.ready) return;
    this.step(1);
  }
  // The sound that plays came to its end: again with repeat on, otherwise the next one (a playlist of one stops)
  private ended(): void {
    const a = this.audio;
    if (!a || !this.current) return;
    if (this.repeat) { a.currentTime = 0; void a.play().catch(() => {}); return; }
    if (lib.queue.length > 1) this.step(1, true);
    else { this.playing = false; this.position = 0; }
  }
  toggleShuffle(): void { this.shuffle = !this.shuffle; }
  toggleRepeat(): void { this.repeat = !this.repeat; }
  // Pause, or go on; before any sound was chosen it starts the first one of the playlist
  toggle(): void {
    if (!this.ready) return;
    const a = this.audio;
    if (!a || !this.current || !a.src) { const first = this.pick(1); if (first) void this.play(first); return; }
    if (a.paused) void a.play().catch(() => {}); else a.pause();
  }
  seek(seconds: number): void {
    const a = this.audio;
    if (!a || !(this.duration > 0)) return;
    a.currentTime = Math.max(0, Math.min(this.duration, seconds));
    this.position = a.currentTime;
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    // Moving the slider off zero lifts a mute, as a volume slider does elsewhere
    if (this.volume > 0 && this.muted) this.muted = false;
    this.remember();
    this.hear();
  }
  toggleMute(): void {
    this.muted = !this.muted;
    this.remember();
    this.hear();
  }
  // What I hear: only the way to my own speakers changes, never what is sent to the call
  private hear(): void { if (this.local) this.local.gain.value = this.muted ? 0 : musicGain(this.volume); }

  // What I hear of my own effects (the others' are set for each person in the Effects menu)
  setFxVolume(v: number): void {
    this.fxVolume = Math.max(0, Math.min(1, v));
    if (this.fxVolume > 0 && this.fxMuted) this.fxMuted = false;
    this.remember();
    this.hearFx();
  }
  toggleFxMute(): void {
    this.fxMuted = !this.fxMuted;
    this.remember();
    this.hearFx();
  }
  // Mutes or lifts every effect I hear at once (the people's own levels are not touched)
  toggleFxMuteAll(): void {
    this.fxMuteAll = !this.fxMuteAll;
    voice.fxMuteAll = this.fxMuteAll;
    this.remember();
    this.hearFx();
  }
  private hearFx(): void { if (this.fxLocal) this.fxLocal.gain.value = this.fxMuted || this.fxMuteAll ? 0 : musicGain(this.fxVolume); }
}

export const soundboard = new Soundboard();
