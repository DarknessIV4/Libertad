// Sound for the swarm, in the browser: the sharer encodes the sound of the share to Opus (WebCodecs AudioEncoder) and sends it
// as small signed frames like the picture; every viewer decodes it and passes it on like the picture. The packing is in
// core/swarm-audio-pack.ts (unit tested). The encoder and decoder here are checked in headless Chromium only.
import { packAudio, unpackAudio } from '../core/swarm-audio-pack.ts';
import { CaptureClock, HoldQueue, type PlayoutSync } from '../core/swarm-sync.ts';

const PACKS_OF = 3;          // 3 packets of 20 ms: a frame every 60 ms (less waiting before the sound leaves)
const FLUSH_MS = 80;         // a part-full pack is sent after this long
const BITRATE = 128_000;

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
  private mark = { at: Date.now(), bytes: 0 };
  private bytes = 0;

  constructor(send: (pack: Uint8Array, tsMs: number) => void) { this.send = send; }

  get active(): boolean { return !!this.reader; }

  set(track: MediaStreamTrack | null): void {
    this.stop();
    this.clock = new CaptureClock();
    if (!track || !canEncodeAudio()) return;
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
          if (!this.encoder || channels !== this.cfg.channels || rate !== this.cfg.rate) this.open(channels, rate);
          this.encoder?.encode(data);
        } catch (e) {
          console.warn('[share] sound could not be encoded:', (e as Error).message);
        }
        data.close();
      }
    } catch { /* the track ended */ }
  }

  private open(channels: number, rate: number): void {
    this.flush();
    try { this.encoder?.close(); } catch { /* closed */ }
    this.cfg = { channels, rate };
    this.encoder = new AudioEncoder({
      output: chunk => this.onChunk(chunk),
      error: e => console.warn('[share] sound encoder:', e.message)
    });
    this.encoder.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: channels, bitrate: BITRATE, opus: { frameDuration: 20000 } } as AudioEncoderConfig);
  }

  private onChunk(chunk: EncodedAudioChunk): void {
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
    const pack = packAudio({ channels: this.cfg.channels, sampleRate: this.cfg.rate, packets: this.packets });
    const ts = this.firstTs >>> 0;
    this.packets = [];
    if (!pack) return;
    this.bytes += pack.length;
    const now = Date.now();
    if (now - this.mark.at >= 2000) { this.kbit = Math.round(((this.bytes - this.mark.bytes) * 8) / (now - this.mark.at)); this.mark = { at: now, bytes: this.bytes }; }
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
  private newest = -1;
  private closed = false;
  private onFirst: () => void;
  private first = false;
  private sync: PlayoutSync | null;
  private queue = new HoldQueue<{ data: Uint8Array; tsMs: number }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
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
    if (this.closed || !this.writer) return;
    // Late or repeated packs would play over newer ones
    if (tsMs <= this.newest && this.newest - tsMs < 5000) { this.late++; return; }
    if (!unpackAudio(data)) return;
    this.newest = tsMs;
    // Held until the picture has caught up (when the picture is the slower one nothing is held)
    const now = performance.now();
    const hold = this.sync ? this.sync.note('audio', tsMs, now) : 0;
    if (hold <= 0 && !this.queue.size) { this.play(data, tsMs); return; }
    this.queue.push({ data, tsMs }, now + hold);
    this.arm();
  }

  private arm(): void {
    if (this.timer || this.closed) return;
    const n = this.queue.next();
    if (n === null) return;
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
      if (!this.decoder || pack.channels !== this.cfg.channels || pack.sampleRate !== this.cfg.rate) this.open(pack.channels, pack.sampleRate);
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
