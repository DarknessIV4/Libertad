// Encode once: the shared screen goes through ONE WebCodecs encoder, and its frames are what the swarm distributes
// (src/core/swarm.ts). Today every viewer's connection runs its own encoder.
//
//   capture track -> MediaStreamTrackProcessor -> VideoEncoder (AV1 or H.264, temporal layers) -> onFrame
//
// NOT TESTED in a running app: written from the WebCodecs documentation. Items to check on a real machine are marked
// [VERIFY] (also listed in SWARM_PROGRESS.md).
import { NO_DEP } from '../core/swarm-frames.ts';
import { StepDown, type Mime } from '../core/codec-ladder.ts';
import type { Frame } from '../core/swarm.ts';
import type { Encoding } from '../core/swarm-caps.ts';

export interface HubShape { width: number; height: number; fps: number; bitrate: number; screen: boolean; mode: 'fps' | 'quality' }

type Cfg = VideoEncoderConfig & { scalabilityMode?: string; avc?: { format: 'annexb' | 'avc' }; av1?: { forceScreenContentTools?: boolean }; contentHint?: string };

// AV1 level 4.1 covers 1080p60, 5.1 covers 4K; H.264 High profile at levels 4.0, 4.2 and 5.1
function codecString(enc: Encoding, s: HubShape): string {
  const rate = s.width * s.height * s.fps;
  if (enc === 'av1') return rate <= 1920 * 1088 * 60 ? 'av01.0.09M.08' : 'av01.0.13M.08';
  return rate <= 1920 * 1088 * 30 ? 'avc1.640028' : rate <= 1920 * 1088 * 60 ? 'avc1.64002A' : 'avc1.640033';
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function hubConfig(enc: Encoding, s: HubShape, layers: boolean): Cfg {
  const c: Cfg = {
    codec: codecString(enc, s),
    width: even(s.width), height: even(s.height),
    bitrate: Math.round(s.bitrate), framerate: s.fps,
    latencyMode: 'realtime', bitrateMode: 'variable'
  };
  if (layers) c.scalabilityMode = 'L1T3';
  if (enc === 'h264') c.avc = { format: 'annexb' };
  // The flag is explicit because codec-specific options win over contentHint. Film (Watch Together) does not get it.
  if (enc === 'av1' && s.screen) c.av1 = { forceScreenContentTools: true };
  c.contentHint = s.screen && s.mode === 'quality' ? 'detail' : 'motion';
  return c;
}

export interface Probe { enc: Encoding; config: Cfg; layers: boolean }

// Why the last probeHub found nothing (shown in the stats overlay, so "direct, VP8" is not a silent answer)
let probeWhy = '';
export const probeReason = (): string => probeWhy;

// Codec strings tried for each encoding, best first. A browser that refuses the first may take the next.
function codecVariants(enc: Encoding, s: HubShape): string[] {
  const first = codecString(enc, s);
  return enc === 'av1' ? [...new Set([first, 'av01.0.08M.08', 'av01.0.05M.08'])] : [...new Set([first, 'avc1.4d0028', 'avc1.42e01f'])];
}

// isConfigSupported is a promise the browser sometimes keeps and then fails at the first frame (AV1 in software, a graphics
// card encoder that does not take the size). One real frame is encoded before the codec is chosen. '' = it works.
function trialEncode(config: Cfg): Promise<string> {
  return new Promise(resolve => {
    let done = false;
    let enc: VideoEncoder | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (why: string) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { if (enc && enc.state !== 'closed') enc.close(); } catch { /* closed */ }
      resolve(why);
    };
    timer = setTimeout(() => finish('the encoder made no picture within 5 s'), 5000);
    try {
      enc = new VideoEncoder({ output: () => finish(''), error: e => finish(e.message || 'encoder error') });
      enc.configure(config);
      const canvas = new OffscreenCanvas(config.width, config.height);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const g = ctx.createLinearGradient(0, 0, config.width, config.height);
        g.addColorStop(0, '#223'); g.addColorStop(1, '#8a6');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, config.width, config.height);
      }
      const frame = new VideoFrame(canvas, { timestamp: 0 });
      try { enc.encode(frame, { keyFrame: true }); } finally { frame.close(); }
      enc.flush().catch(e => finish((e as Error).message || 'encoder error'));
    } catch (e) { finish((e as Error).message || 'encoder error'); }
  });
}

// The first codec of the list that the encoder supports, with temporal layers when they are supported (otherwise one layer)
export async function probeHub(order: Encoding[], s: HubShape): Promise<Probe | null> {
  const g = globalThis as unknown as { VideoEncoder?: typeof VideoEncoder; MediaStreamTrackProcessor?: unknown; OffscreenCanvas?: unknown };
  probeWhy = '';
  if (!g.VideoEncoder) { probeWhy = 'this browser has no WebCodecs video encoder'; return null; }
  if (!g.MediaStreamTrackProcessor) { probeWhy = 'this browser cannot read frames from the capture (MediaStreamTrackProcessor)'; return null; }
  const failed: string[] = [];
  for (const enc of order) {
    for (const codec of codecVariants(enc, s)) {
      for (const layers of [true, false]) {
        try {
          const config = { ...hubConfig(enc, s, layers), codec };
          const r = await VideoEncoder.isConfigSupported(config);
          if (!r.supported) continue;
          const merged = { ...config, ...(r.config as Cfg), codec };
          const bad = g.OffscreenCanvas ? await trialEncode(merged) : '';
          if (!bad) return { enc, config: merged, layers };
          failed.push(`${enc.toUpperCase()} ${codec}: ${bad}`);
          console.warn(`[share] ${enc} ${codec}${layers ? ' with layers' : ''} is listed as supported but did not encode:`, bad);
        } catch (e) { failed.push(`${enc.toUpperCase()} ${codec}: ${(e as Error).message}`); }
      }
    }
  }
  probeWhy = failed.length ? `no encoder worked (${failed.slice(0, 3).join('; ')})` : `this computer cannot encode ${order.map(e => e.toUpperCase()).join(' or ')} in the browser`;
  return null;
}

export class FrameHub {
  readonly enc: Encoding;
  readonly layers: boolean;
  // The decoder's codec string, known once the first frame came out
  decoderCodec = '';
  private config: Cfg;
  private encoder: VideoEncoder | null = null;
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private onFrame: (f: Frame) => void;
  private closed = false;
  private id = 0;
  // When sound shares the frame numbers (the swarm host numbers both)
  alloc: (() => number) | null = null;
  private lastByLayer = [-1, -1, -1, -1];
  private needKey = true;
  private lastKeyAt = 0;
  private keyEveryMs: number;
  private maxFps: number;
  private lastEncoded = 0;
  // A film that is paused sends no new pictures: the last one is sent again once a second, so late joiners get a keyframe and
  // viewers do not take the quiet for a stopped picture. Screens repeat their own frames.
  private repeat: boolean;
  private lastFrame: VideoFrame | null = null;
  private lastRead = Date.now();
  private queueSkips = 0;
  private steps: StepDown;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = Date.now();
  private mark = { at: Date.now(), bytes: 0, frames: 0 };
  private bytes = 0;
  private frames = 0;
  rate = { kbit: 0, fps: 0 };
  // The encoder cannot keep up even at the lowest frame rate, or broke: the swarm should end and viewers go to the direct path
  onOverload: ((why?: string) => void) | null = null;

  constructor(probe: Probe, shape: HubShape, track: MediaStreamTrack, onFrame: (f: Frame) => void, keyEveryMs = 4000) {
    this.enc = probe.enc;
    this.layers = probe.layers;
    this.config = probe.config;
    this.onFrame = onFrame;
    this.keyEveryMs = keyEveryMs;
    this.maxFps = shape.fps;
    this.repeat = !shape.screen;
    // Only the frame rate steps down here (the floor of the height is the height): resizing frames before encoding is not done
    this.steps = new StepDown({ fps: shape.fps, height: shape.height, codec: probe.enc === 'av1' ? 'video/AV1' : 'video/H264' }, shape.mode, [probe.enc === 'av1' ? 'video/AV1' : 'video/H264'] as Mime[], { minFps: 15, minHeight: shape.height });
    this.open();
    this.read(track);
    this.timer = setInterval(() => this.tick(), 500);
  }

  private open(): void {
    this.encoder = new VideoEncoder({
      output: (chunk, meta) => this.out(chunk, meta),
      error: e => { if (!this.closed) this.onOverload?.(e?.message || 'the encoder failed'); }
    });
    this.encoder.configure(this.config);
  }

  private out(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void {
    if (this.closed) return;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const key = chunk.type === 'key';
    if (meta?.decoderConfig?.codec) this.decoderCodec = meta.decoderConfig.codec;
    // [VERIFY] meta.svc.temporalLayerId is reported for L1T3 in the browser this runs in
    const svc = (meta as unknown as { svc?: { temporalLayerId?: number } } | undefined)?.svc;
    const layer = key ? 0 : Math.min(3, Math.max(0, svc?.temporalLayerId ?? 0));
    // What the frame is predicted from: a layer 0 frame from the previous layer 0, a higher one from the latest frame below it
    let dep = NO_DEP;
    if (!key) {
      if (layer === 0) dep = this.lastByLayer[0] >= 0 ? this.lastByLayer[0] : NO_DEP;
      else for (let l = layer - 1; l >= 0; l--) dep = Math.max(dep === NO_DEP ? -1 : dep, this.lastByLayer[l]) as number;
      if (dep === -1) dep = NO_DEP;
    }
    const id = this.alloc ? this.alloc() : this.id++;
    if (key) this.lastByLayer = [id, -1, -1, -1]; else this.lastByLayer[layer] = id;
    // The keyframe came: the next periodic one is counted from here
    if (key) { this.lastKeyAt = Date.now(); this.needKey = false; }
    this.bytes += data.length;
    this.frames++;
    this.onFrame({ id, key, layer, ts: Math.round(chunk.timestamp / 1000) >>> 0, dep, data });
  }

  private async read(track: MediaStreamTrack): Promise<void> {
    const P = (globalThis as unknown as { MediaStreamTrackProcessor: new (i: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } }).MediaStreamTrackProcessor;
    this.reader = new P({ track }).readable.getReader();
    try {
      for (;;) {
        const { done, value: frame } = await this.reader.read();
        if (done || !frame) break;
        this.lastRead = Date.now();
        if (this.repeat) { try { this.lastFrame?.close(); this.lastFrame = new VideoFrame(frame); } catch { this.lastFrame = null; } }
        try { this.encode(frame); } finally { frame.close(); }
      }
    } catch { /* the track ended */ }
  }

  private encode(frame: VideoFrame): void {
    const enc = this.encoder;
    if (this.closed || !enc || enc.state !== 'configured') return;
    const now = Date.now();
    // Dynamic FPS (the idle screen) and the step-down both set maxFps: frames over it are dropped before encoding
    if (now - this.lastEncoded < 1000 / this.maxFps * 0.9) return;
    // An encoder that has not finished its frames is behind: this one is dropped
    if (enc.encodeQueueSize > 3) { this.queueSkips++; return; }
    this.lastEncoded = now;
    const key = this.needKey || now - this.lastKeyAt >= this.keyEveryMs;
    if (key) this.lastKeyAt = now;
    // The frame is stamped with the page's clock at the moment it is read (ms, as microseconds): the sound is stamped on the same
    // clock (swarm-audio.ts), which is what lets a viewer line the two up (core/swarm-sync.ts)
    let stamped: VideoFrame | null = null;
    try {
      stamped = new VideoFrame(frame, { timestamp: Math.round(performance.now() * 1000) });
      enc.encode(stamped, { keyFrame: key });
    } catch { /* closing */ } finally { try { stamped?.close(); } catch { /* closed */ } }
  }

  // The next frame is a keyframe (the node rate limits how often it is asked for)
  keyFrame(): void { this.needKey = true; }

  // Idle screens are sent at 1 fps; back to the full rate when something moves
  setMaxFps(fps: number): void { this.maxFps = Math.max(1, fps); }
  get fullFps(): number { return this.steps.shape.fps; }

  setBitrate(bps: number): void {
    if (this.closed || !this.encoder || this.encoder.state !== 'configured') return;
    this.config = { ...this.config, bitrate: Math.round(bps) };
    try { this.encoder.configure(this.config); } catch { /* the encoder is closing */ }
    // [VERIFY] a configure with only the bitrate changed does not restart the stream with a new codec header
  }

  // Every half second: the numbers for the overlay and, during the first seconds, the load test (spec R7)
  private tick(): void {
    const now = Date.now();
    const dt = Math.max(1, now - this.mark.at) / 1000;
    this.rate = { kbit: Math.round((this.bytes - this.mark.bytes) * 8 / dt / 1000), fps: Math.round((this.frames - this.mark.frames) / dt) };
    this.mark = { at: now, bytes: this.bytes, frames: this.frames };
    if (this.repeat && this.lastFrame && now - this.lastRead >= 1000 && !this.closed) { this.lastRead = now; try { this.encode(this.lastFrame); } catch { /* closing */ } }
    if (now - this.startedAt > 6000) return;
    const q = (this.encoder?.encodeQueueSize ?? 0) + this.queueSkips;
    this.queueSkips = 0;
    const next = this.steps.sample(q);
    if (next) this.maxFps = next.fps;
    else if (q > 12) this.onOverload?.('the encoder cannot keep up');
  }

  stats() { return { codec: this.decoderCodec || this.config.codec, layers: this.layers, ...this.rate, step: this.steps.lastStep }; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    try { this.reader?.cancel(); } catch { /* closed */ }
    try { this.lastFrame?.close(); } catch { /* closed */ }
    this.lastFrame = null;
    try { if (this.encoder && this.encoder.state !== 'closed') this.encoder.close(); } catch { /* closed */ }
    this.encoder = null;
  }
}
