// Sound for the swarm, in the browser: the sharer encodes the sound of the share to Opus (WebCodecs AudioEncoder) and sends it
// as small signed frames like the picture; every viewer decodes it and passes it on like the picture. The packing is in
// core/swarm-audio-pack.ts (unit tested). The encoder and decoder here are checked in headless Chromium only.
import { packAudio, unpackAudio } from '../core/swarm-audio-pack.ts';
import { CaptureClock, SoundBuffer, type PlayoutSync } from '../core/swarm-sync.ts';

const PACKS_OF = 2;          // 2 packets of 20 ms: a frame every 40 ms (less waiting before the sound leaves)
const FLUSH_MS = 60;         // a part-full pack is sent after this long
const BITRATE = 128_000;
// Opus always decodes at 48 kHz, whatever rate went in. Naming the capture's own rate made packAudio refuse 44.1 and 96 kHz,
// and the whole sound was thrown away without a word.
const OPUS_RATE = 48_000;
// under this the captured sound counts as silence (for the stats)
const SILENT_PEAK = 0.001;

// An Opus encoder takes mono or stereo. A surround capture is mixed down: the front pair, and the centre where there is one.
function toStereo(data: AudioData): AudioData {
  const n = data.numberOfFrames;
  const plane = (i: number) => { const a = new Float32Array(n); data.copyTo(a, { planeIndex: i, format: 'f32-planar' }); return a; };
  const out = new Float32Array(n * 2);
  out.set(plane(0), 0);
  out.set(plane(1), n);
  if (data.numberOfChannels >= 6) {
    const centre = plane(2);
    for (let i = 0; i < n; i++) { out[i] += 0.707 * centre[i]; out[n + i] += 0.707 * centre[i]; }
  }
  return new AudioData({ format: 'f32-planar', sampleRate: data.sampleRate, numberOfFrames: n, numberOfChannels: 2, timestamp: data.timestamp, data: out });
}

type AudioProc = new (i: { track: MediaStreamTrack }) => { readable: ReadableStream<AudioData> };

export function canEncodeAudio(): boolean {
  const g = globalThis as unknown as { AudioEncoder?: unknown; MediaStreamTrackProcessor?: unknown };
  return !!g.AudioEncoder && !!g.MediaStreamTrackProcessor;
}

// The sharer's side. set(track) starts, changes or (null) stops the sound; send gets a pack and its time in ms.
export class AudioSender {
  private send: (pack: Uint8Array, tsMs: number) => void;
  private encoder: AudioEncoder | null = null;
  private reader: ReadableStreamDefaultReader<AudioData> | null = null;
  private cfg = { channels: 0, rate: 0 };
  private packets: Uint8Array[] = [];
  private firstTs = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private run = 0;
  private clock = new CaptureClock();
  kbit = 0;
  // packs handed to the swarm, and why there is no sound ('' while nothing is wrong), for the stats
  sent = 0;
  private problem = '';
  private chunks = 0;
  private heardAt = 0;
  private mark = { at: Date.now(), bytes: 0 };
  private bytes = 0;

  constructor(send: (pack: Uint8Array, tsMs: number) => void) { this.send = send; }

  get active(): boolean { return !!this.reader; }

  get status(): string {
    if (this.problem) return this.problem;
    if (!this.reader) return 'none: no sound is being captured';
    if (!this.sent) return 'none: the capture has not delivered any sound yet';
    const quiet = Date.now() - this.heardAt > 3000 ? ', but what is captured is silent' : '';
    return `${this.kbit} kbit/s, Opus, ${this.sent} packs sent${quiet}`;
  }

  set(track: MediaStreamTrack | null): void {
    this.stop();
    this.clock = new CaptureClock();
    this.problem = '';
    this.sent = this.chunks = 0;
    this.heardAt = Date.now();
    if (!track) return;
    if (!canEncodeAudio()) { this.problem = 'none: this device cannot encode sound'; return; }
    const run = ++this.run;
    const P = (globalThis as unknown as { MediaStreamTrackProcessor: AudioProc }).MediaStreamTrackProcessor;
    const reader = new P({ track }).readable.getReader();
    this.reader = reader;
    void this.read(reader, run);
  }

  private async read(reader: ReadableStreamDefaultReader<AudioData>, run: number): Promise<void> {
    try {
      for (;;) {
        const { done, value: data } = await reader.read();
        if (done || run !== this.run) { data?.close(); break; }
        try {
          // A chunk is read when it is complete: its start was `duration` earlier
          this.clock.observe(data.timestamp, performance.now() - data.duration / 1000);
          const channels = Math.min(2, data.numberOfChannels), rate = data.sampleRate;
          // an encoder that failed is closed: the next sound gets a new one
          if (!this.encoder || this.encoder.state === 'closed' || channels !== this.cfg.channels || rate !== this.cfg.rate) this.open(channels, rate);
          // every tenth chunk (about 100 ms) is enough to tell sound from silence
          if (this.chunks++ % 10 === 0) this.listen(data);
          if (data.numberOfChannels > 2) {
            const two = toStereo(data);
            try { this.encoder?.encode(two); } finally { two.close(); }
          } else this.encoder?.encode(data);
        } catch (e) {
          this.problem = `none: ${(e as Error).message}`;
          console.warn('[share] sound could not be encoded:', (e as Error).message);
        }
        data.close();
      }
    } catch { /* the track ended */ }
  }

  private listen(data: AudioData): void {
    const a = new Float32Array(data.numberOfFrames);
    for (let i = 0; i < data.numberOfChannels; i++) {
      data.copyTo(a, { planeIndex: i, format: 'f32-planar' });
      if (a.some(x => Math.abs(x) > SILENT_PEAK)) { this.heardAt = Date.now(); return; }
    }
  }

  private open(channels: number, rate: number): void {
    this.flush();
    try { this.encoder?.close(); } catch { /* closed */ }
    this.cfg = { channels, rate };
    this.encoder = new AudioEncoder({
      output: chunk => this.onChunk(chunk),
      error: e => { this.problem = `none: ${e.message}`; console.warn('[share] sound encoder:', e.message); }
    });
    this.encoder.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: channels, bitrate: BITRATE, opus: { frameDuration: 20000 } } as AudioEncoderConfig);
  }

  private onChunk(chunk: EncodedAudioChunk): void {
    this.problem = '';
    const b = new Uint8Array(chunk.byteLength);
    chunk.copyTo(b);
    // Stamped on the page's clock, the same one the picture uses (core/swarm-sync.ts)
    if (!this.packets.length) this.firstTs = Math.round(this.clock.stamp(chunk.timestamp, performance.now()) ?? performance.now());
    this.packets.push(b);
    if (this.packets.length >= PACKS_OF) this.flush();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, FLUSH_MS);
  }

  private flush(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.packets.length) return;
    const pack = packAudio({ channels: this.cfg.channels, sampleRate: OPUS_RATE, packets: this.packets });
    const ts = this.firstTs >>> 0;
    this.packets = [];
    if (!pack) return;
    this.bytes += pack.length;
    const now = Date.now();
    if (now - this.mark.at >= 2000) { this.kbit = Math.round(((this.bytes - this.mark.bytes) * 8) / (now - this.mark.at)); this.mark = { at: now, bytes: this.bytes }; }
    this.sent++;
    this.send(pack, ts);
  }

  stop(): void {
    this.run++;
    this.flush();
    this.packets = [];
    this.reader?.cancel().catch(() => {});
    this.reader = null;
    try { this.encoder?.close(); } catch { /* closed */ }
    this.encoder = null;
    this.cfg = { channels: 0, rate: 0 };
    this.kbit = 0;
  }
}

// A viewer's side: decodes packs into a sound track that goes into the stream the viewer plays
export class AudioPlayer {
  readonly track: MediaStreamTrack | null;
  private writer: WritableStreamDefaultWriter<AudioData> | null = null;
  private decoder: AudioDecoder | null = null;
  private cfg = { channels: 0, rate: 0 };
  private closed = false;
  private onFirst: () => void;
  private first = false;
  private sync: PlayoutSync | null;
  private queue = new SoundBuffer<{ data: Uint8Array; tsMs: number }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  received = 0;
  played = 0;
  late = 0;
  error = '';

  constructor(onFirst: () => void, sync: PlayoutSync | null = null) {
    this.onFirst = onFirst;
    this.sync = sync;
    const G = (globalThis as unknown as { MediaStreamTrackGenerator?: new (i: { kind: 'audio' }) => MediaStreamTrack & { writable: WritableStream<AudioData> } }).MediaStreamTrackGenerator;
    if (G && (globalThis as unknown as { AudioDecoder?: unknown }).AudioDecoder) {
      const g = new G({ kind: 'audio' });
      this.writer = g.writable.getWriter();
      this.track = g;
    } else {
      this.track = null;
      this.error = 'this browser cannot play the shared sound';
    }
  }

  get ok(): boolean { return !!this.track; }

  push(data: Uint8Array, tsMs: number): void {
    if (this.closed || !this.writer || !unpackAudio(data)) return;
    this.received++;
    // Held until the picture has caught up, and for the cushion that evens out the network. A cushion that has grown past the
    // ordinary one is told to the sync, so the picture waits with it.
    const now = performance.now();
    const hold = this.sync ? this.sync.note('audio', tsMs - Math.max(0, this.queue.cushionMs - 80), now) : 0;
    // Too late or repeated: it would play over newer sound
    if (!this.queue.push({ data, tsMs }, tsMs, now, hold)) { this.late++; return; }
    this.arm();
  }

  get cushionMs(): number { return Math.round(this.queue.cushionMs); }

  private arm(): void {
    if (this.closed) return;
    const n = this.queue.next();
    if (n === null) return;
    // a pack that arrived out of order can be due before the one the timer waits for
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      for (const x of this.queue.take(performance.now())) this.play(x.data, x.tsMs);
      this.arm();
    }, Math.max(0, n - performance.now()));
  }

  private play(data: Uint8Array, tsMs: number): void {
    if (this.closed) return;
    const pack = unpackAudio(data);
    if (!pack) return;
    try {
      if (!this.decoder || this.decoder.state === 'closed' || pack.channels !== this.cfg.channels || pack.sampleRate !== this.cfg.rate) this.open(pack.channels, pack.sampleRate);
      const d = this.decoder!;
      // Behind by more than a moment: drop what is waiting instead of playing it late
      if (d.decodeQueueSize > 12) { this.late += pack.packets.length; return; }
      pack.packets.forEach((p, i) => d.decode(new EncodedAudioChunk({ type: 'key', timestamp: (tsMs + i * 20) * 1000, data: p })));
    } catch (e) {
      this.error = (e as Error).message;
    }
  }

  private open(channels: number, rate: number): void {
    try { this.decoder?.close(); } catch { /* closed */ }
    this.cfg = { channels, rate };
    this.decoder = new AudioDecoder({
      output: a => {
        this.played++;
        if (!this.first) { this.first = true; this.onFirst(); }
        this.writer?.write(a).catch(() => a.close());
      },
      error: e => { this.error = e.message; }
    });
    this.decoder.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: channels });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.queue.clear();
    try { this.decoder?.close(); } catch { /* closed */ }
    this.writer?.close().catch(() => {});
    this.track?.stop();
  }
}
