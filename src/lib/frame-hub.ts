// Encode once: the shared screen goes through ONE WebCodecs encoder, and its frames are what the swarm distributes
// (src/core/swarm.ts). Today every viewer's connection runs its own encoder.
//
//   capture track -> MediaStreamTrackProcessor -> VideoEncoder (AV1 or H.264, temporal layers) -> onFrame
//
// NOT TESTED in a running app: written from the WebCodecs documentation. Items to check on a real machine are marked
// [VERIFY] (also listed in SWARM_PROGRESS.md).
import { NO_DEP } from '../core/swarm-frames.ts';
import { StepDown, type Mime, type Tuning } from '../core/codec-ladder.ts';
import type { Frame } from '../core/swarm.ts';
import type { Encoding } from '../core/swarm-caps.ts';
import { KEEPALIVE_MS, IDLE_FPS, keyEvery } from '../core/stream-timing.ts';
import { FramePacer } from '../core/frame-pacer.ts';
import { pickCodec, type Where } from '../core/codec-pick.ts';

export interface HubShape { width: number; height: number; fps: number; bitrate: number; screen: boolean; mode: 'fps' | 'quality' }

type Accel = NonNullable<VideoEncoderConfig['hardwareAcceleration']>;
export type Cfg = VideoEncoderConfig & { scalabilityMode?: string; avc?: { format: 'annexb' | 'avc' }; av1?: { forceScreenContentTools?: boolean }; contentHint?: string };

// AV1 level 4.1 covers 1080p60, 5.1 covers 4K; H.264 High profile at levels 4.0, 4.2 and 5.1
function codecString(enc: Encoding, s: HubShape): string {
  const rate = s.width * s.height * s.fps;
  if (enc === 'av1') return rate <= 1920 * 1088 * 60 ? 'av01.0.09M.08' : 'av01.0.13M.08';
  return rate <= 1920 * 1088 * 30 ? 'avc1.640028' : rate <= 1920 * 1088 * 60 ? 'avc1.64002A' : 'avc1.640033';
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function hubConfig(enc: Encoding, s: HubShape, layers: boolean, accel: Accel = 'no-preference'): Cfg {
  const c: Cfg = {
    codec: codecString(enc, s),
    width: even(s.width), height: even(s.height),
    bitrate: Math.round(s.bitrate), framerate: s.fps,
    latencyMode: 'realtime', bitrateMode: 'variable', hardwareAcceleration: accel
  };
  if (layers) c.scalabilityMode = 'L1T3';
  if (enc === 'h264') c.avc = { format: 'annexb' };
  // The flag is explicit because codec-specific options win over contentHint. Film (Watch Together) does not get it.
  if (enc === 'av1' && s.screen) c.av1 = { forceScreenContentTools: true };
  c.contentHint = s.screen && s.mode === 'quality' ? 'detail' : 'motion';
  return c;
}

// hw: the encoder is on the graphics card. ms: the time a frame took in the trial (NaN when it was not measured). why: the choice in
// words, for the stats overlay.
export interface Probe { enc: Encoding; config: Cfg; layers: boolean; hw: boolean; ms: number; why: string }

// Why the last probeHub found nothing (shown in the stats overlay, so "direct, VP8" is not a silent answer)
let probeWhy = '';
export const probeReason = (): string => probeWhy;

// Codec strings tried for each encoding, best first. A browser that refuses the first may take the next.
function codecVariants(enc: Encoding, s: HubShape): string[] {
  const first = codecString(enc, s);
  return enc === 'av1' ? [...new Set([first, 'av01.0.08M.08', 'av01.0.05M.08'])] : [...new Set([first, 'avc1.4d0028', 'avc1.42e01f'])];
}

// A picture with lines of "text" and blocks, drawn twice with the blocks moved: the frames of the trial then have something to
// predict and to code, as a desktop does, and not a flat gradient that any encoder does in no time
function paint(ctx: OffscreenCanvasRenderingContext2D, w: number, h: number, shift: number): void {
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, '#223'); g.addColorStop(1, '#8a6');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(255,255,255,.85)';
  for (let y = 24; y < h - 24; y += 22) {
    for (let x = 24 + shift; x < w - 24; x += 70 + ((x * 7 + y * 13) % 90)) ctx.fillRect(x, y, 40 + ((x + y) % 25), 8);
  }
}

// After the first (key) frame this many more are encoded, and the time they take is the speed of the encoder
const TRIAL_DELTAS = 6;

// isConfigSupported is a promise the browser sometimes keeps and then fails at the first frame (AV1 in software, a graphics
// card encoder that does not take the size). Real frames are encoded before the codec is chosen, and the time they take is
// measured: why is '' when it works, ms is what a frame took once the encoder was running (NaN when only one came out).
export interface Trial { why: string; ms: number }
export function trialEncode(config: Cfg): Promise<Trial> {
  return new Promise(resolve => {
    let done = false;
    let enc: VideoEncoder | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pics: VideoFrame[] = [];
    let outputs = 0, first = 0, last = 0;
    const finish = (why: string) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { if (enc && enc.state !== 'closed') enc.close(); } catch { /* closed */ }
      for (const p of pics) { try { p.close(); } catch { /* closed */ } }
      resolve({ why, ms: !why && outputs > 1 ? (last - first) / (outputs - 1) : NaN });
    };
    timer = setTimeout(() => finish('the encoder made no picture within 5 s'), 5000);
    try {
      enc = new VideoEncoder({
        output: () => { const t = performance.now(); if (!outputs++) first = t; last = t; },
        error: e => finish(e.message || 'encoder error')
      });
      enc.configure(config);
      const canvas = new OffscreenCanvas(config.width, config.height);
      const ctx = canvas.getContext('2d');
      for (let i = 0; i < 2; i++) {
        if (ctx) paint(ctx, config.width, config.height, i * 9);
        pics.push(new VideoFrame(canvas, { timestamp: 0 }));
      }
      // The same two pictures again and again, each in a frame of its own (the timestamps have to go up)
      for (let i = 0; i <= TRIAL_DELTAS; i++) {
        const f = new VideoFrame(pics[i % 2], { timestamp: i * 16_667 });
        try { enc.encode(f, { keyFrame: i === 0 }); } finally { f.close(); }
      }
      enc.flush().then(() => finish(outputs ? '' : 'the encoder made no picture'), e => finish((e as Error).message || 'encoder error'));
    } catch (e) { finish((e as Error).message || 'encoder error'); }
  });
}

// The first codec of the list the encoder can do, on the graphics card when there is one that keeps up, with temporal layers when
// they are supported (otherwise one layer). The choice itself is src/core/codec-pick.ts; this is what it asks the browser.
export async function probeHub(order: Encoding[], s: HubShape): Promise<Probe | null> {
  const g = globalThis as unknown as { VideoEncoder?: typeof VideoEncoder; MediaStreamTrackProcessor?: unknown; OffscreenCanvas?: unknown };
  probeWhy = '';
  if (!g.VideoEncoder) { probeWhy = 'this browser has no WebCodecs video encoder'; return null; }
  if (!g.MediaStreamTrackProcessor) { probeWhy = 'this browser cannot read frames from the capture (MediaStreamTrackProcessor)'; return null; }
  const failed: string[] = [];
  // [VERIFY] isConfigSupported with 'prefer-hardware' says false when the browser has no hardware encoder for the codec (it is a
  // preference, so a browser could also say true and encode in software: the speed check of pickCodec is the second line then).
  // The processor is asked for with 'prefer-software' first, so a graphics card encoder that failed is not tried again.
  const find = async (enc: Encoding, where: Where): Promise<Omit<Probe, 'hw' | 'why'> | null> => {
    const accels: Accel[] = where === 'hardware' ? ['prefer-hardware'] : ['prefer-software', 'no-preference'];
    for (const accel of accels) {
      for (const codec of codecVariants(enc, s)) {
        for (const layers of [true, false]) {
          try {
            const config = { ...hubConfig(enc, s, layers, accel), codec };
            const r = await VideoEncoder.isConfigSupported(config);
            if (!r.supported) continue;
            const merged: Cfg = { ...config, ...(r.config as Cfg), codec, hardwareAcceleration: accel };
            const t = g.OffscreenCanvas ? await trialEncode(merged) : { why: '', ms: NaN };
            if (!t.why) return { enc, config: merged, layers, ms: t.ms };
            failed.push(`${enc.toUpperCase()} ${codec} (${accel}): ${t.why}`);
            console.warn(`[share] ${enc} ${codec}${layers ? ' with layers' : ''} (${accel}) is listed as supported but did not encode:`, t.why);
          } catch (e) { failed.push(`${enc.toUpperCase()} ${codec}: ${(e as Error).message}`); }
        }
      }
    }
    return null;
  };
  const pick = await pickCodec(order, s.fps, find);
  if (pick) return { ...pick.found, hw: pick.hw, why: pick.why };
  probeWhy = failed.length ? `no encoder worked (${failed.slice(0, 3).join('; ')})` : `this computer cannot encode ${order.map(e => e.toUpperCase()).join(' or ')} in the browser`;
  return null;
}

// What the hub reports (the overlay's numbers); plain data, so it can be sent between a worker and the page
export interface HubStats {
  codec: string; layers: boolean; hw: boolean; why: string;
  kbit: number; fps: number; capFps: number; encodeMs: number;
  step: string | null; stepDowns: number; stepUps: number;
  keys: number; keyAvgKB: number; keyMaxKB: number;
}

export class FrameHub {
  readonly enc: Encoding;
  readonly layers: boolean;
  // On the graphics card, and why this encoder was chosen (for the stats)
  readonly hw: boolean;
  readonly why: string;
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
  // null: the keyframe interval follows the screen (core/stream-timing.ts), a number fixes it
  private keyEveryMs: number | null;
  private maxFps: number;
  // Which of the captured frames are encoded (src/core/frame-pacer.ts)
  private pacer: FramePacer;
  // The newest frame read from the capture, kept until the next one comes. A film that is paused sends no new pictures: this one is
  // sent again once a second, so late joiners get a keyframe and viewers do not take the quiet for a stopped picture. A screen
  // needs the same: a capture that sends a frame only when something changed would otherwise send nothing at all, and the viewers'
  // stall timer would end the stream.
  private lastFrame: VideoFrame | null = null;
  private lastRead = Date.now();
  // The newest frame was not encoded (it came before its slot, or the encoder was behind): it is sent when its turn comes, unless a
  // newer frame takes the slot first. Without it the last change of a screen that then stays still could wait for the keepalive.
  private unsent = false;
  private trail: ReturnType<typeof setTimeout> | null = null;
  private queueSkips = 0;
  private steps: StepDown;
  private timer: ReturnType<typeof setInterval> | null = null;
  // The screen shows nothing new (it is sent at IDLE_FPS), and in how many samples in a row the encoder was hopelessly behind
  private idle = false;
  private overloaded = 0;
  private mark = { at: Date.now(), bytes: 0, frames: 0, captured: 0 };
  private bytes = 0;
  private frames = 0;
  rate = { kbit: 0, fps: 0, capFps: 0, encodeMs: 0 };
  // For the stats: frames read from the capture, the time from reading a frame to its encoded chunk, and the keyframes made
  private captured = 0;
  private encAcc = { sum: 0, n: 0 };
  private keys = { n: 0, bytes: 0, max: 0 };
  // The encoder cannot keep up even at the lowest frame rate, or broke: the swarm should end and viewers go to the direct path
  onOverload: ((why?: string) => void) | null = null;

  // `clock`: the page's clock in ms. A hub that runs in a worker has a clock of its own (performance.now() counts from the start of
  // the worker), and the sound is stamped on the page's, so the worker gives the hub the page's clock to stamp frames with.
  private clock: () => number;

  constructor(probe: Probe, shape: HubShape, track: MediaStreamTrack, onFrame: (f: Frame) => void, keyEveryMs: number | null = null, tuning: Partial<Tuning> = {}, clock: () => number = () => performance.now()) {
    this.clock = clock;
    this.enc = probe.enc;
    this.layers = probe.layers;
    this.hw = probe.hw;
    this.why = probe.why;
    this.config = probe.config;
    this.onFrame = onFrame;
    this.keyEveryMs = keyEveryMs;
    this.maxFps = shape.fps;
    this.pacer = new FramePacer(shape.fps);
    // Only the frame rate steps down here (the floor of the height is the height): resizing frames before encoding is not done
    this.steps = new StepDown({ fps: shape.fps, height: shape.height, codec: probe.enc === 'av1' ? 'video/AV1' : 'video/H264' }, shape.mode, [probe.enc === 'av1' ? 'video/AV1' : 'video/H264'] as Mime[], { minFps: 15, minHeight: shape.height }, 4, tuning);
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
    if (key) { this.keys.n++; this.keys.bytes += data.length; this.keys.max = Math.max(this.keys.max, data.length); }
    // The chunk carries the stamp it was given (performance.now() in microseconds when the frame was encoded)
    const lat = this.clock() - chunk.timestamp / 1000;
    if (lat >= 0 && lat < 5000) { this.encAcc.sum += lat; this.encAcc.n++; }
    this.onFrame({ id, key, layer, ts: Math.round(chunk.timestamp / 1000) >>> 0, dep, data });
  }

  private async read(track: MediaStreamTrack): Promise<void> {
    const P = (globalThis as unknown as { MediaStreamTrackProcessor: new (i: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } }).MediaStreamTrackProcessor;
    this.reader = new P({ track }).readable.getReader();
    try {
      for (;;) {
        const { done, value: frame } = await this.reader.read();
        if (done || !frame) break;
        // A frame that was already on its way when the hub was closed
        if (this.closed) { frame.close(); break; }
        this.lastRead = Date.now();
        this.captured++;
        // The hub owns the frame from here: the newest one is kept (no copy is made of it) and the one before it is let go
        const old = this.lastFrame;
        this.lastFrame = frame;
        try { old?.close(); } catch { /* closed */ }
        this.offer(frame);
      }
    } catch { /* the track ended */ }
  }

  // The encoder has not finished its frames: it is behind and gets no more for now
  private busy(): boolean {
    const enc = this.encoder;
    return !enc || enc.encodeQueueSize > 3;
  }

  // A frame from the capture: encoded when it fills the next slot of the pacer. Dynamic FPS (the idle screen) and the step-down both
  // set the rate of the pacer; the frames over it are dropped before encoding.
  private offer(frame: VideoFrame): void {
    if (this.closed) return;
    const t = this.pacer.observe(frame.timestamp, performance.now());
    if (!this.pacer.isDue(t)) { this.hold(this.pacer.wait(t)); return; }
    // An encoder that has not finished its frames is behind: this one is dropped (the slot stays free for the next)
    if (this.busy()) { this.queueSkips++; this.hold(1000 / this.maxFps); return; }
    this.pacer.take(t);
    this.submit(frame);
  }

  // The newest frame was not encoded. If nothing newer fills its slot, it is sent then.
  private hold(ms: number): void {
    this.unsent = true;
    if (this.trail === null && !this.closed) this.trail = setTimeout(() => this.release(), Math.max(1, Math.ceil(ms)));
  }

  private release(): void {
    this.trail = null;
    const frame = this.lastFrame;
    if (!this.unsent || !frame || this.closed) return;
    if (this.busy()) { this.queueSkips++; this.hold(1000 / this.maxFps); return; }
    this.pacer.takeDue();
    this.submit(frame);
  }

  // Gives one frame to the encoder (whoever calls has decided that it is time)
  private submit(frame: VideoFrame): void {
    const enc = this.encoder;
    if (this.closed || !enc || enc.state !== 'configured') return;
    this.unsent = false;
    if (this.trail !== null) { clearTimeout(this.trail); this.trail = null; }
    const now = Date.now();
    // A keyframe is many times the size of the frames around it. While the screen moves one is made only when asked for; a still
    // screen, where it costs nothing, gets one every few seconds as a safety net
    const every = this.keyEveryMs ?? keyEvery(this.maxFps < this.steps.shape.fps);
    const key = this.needKey || now - this.lastKeyAt >= every;
    if (key) this.lastKeyAt = now;
    // The frame is stamped with the page's clock at the moment it is encoded (ms, as microseconds): the sound is stamped on the same
    // clock (swarm-audio.ts), which is what lets a viewer line the two up (core/swarm-sync.ts)
    let stamped: VideoFrame | null = null;
    try {
      stamped = new VideoFrame(frame, { timestamp: Math.round(this.clock() * 1000) });
      enc.encode(stamped, { keyFrame: key });
    } catch { /* closing */ } finally { try { stamped?.close(); } catch { /* closed */ } }
  }

  // The next frame is a keyframe (the node rate limits how often it is asked for)
  keyFrame(): void { this.needKey = true; }

  setMaxFps(fps: number): void {
    this.maxFps = Math.max(1, fps);
    this.pacer.setFps(this.maxFps);
  }
  get fullFps(): number { return this.steps.shape.fps; }
  // The rate frames are being sent at now (lower than the full rate while the screen is idle)
  get sendFps(): number { return this.maxFps; }

  // Idle screens are sent at a few frames a second (IDLE_FPS); back to the full rate when something moves. The full rate is the one
  // the step-down and step-up keep, so a step taken while the screen is idle shows when it wakes and does not wake it.
  setIdle(idle: boolean): void {
    this.idle = idle;
    this.applyRate();
  }
  private applyRate(): void {
    const full = this.steps.shape.fps;
    this.setMaxFps(this.idle ? Math.min(IDLE_FPS, full) : full);
  }

  setBitrate(bps: number): void {
    if (this.closed || !this.encoder || this.encoder.state !== 'configured') return;
    this.config = { ...this.config, bitrate: Math.round(bps) };
    try { this.encoder.configure(this.config); } catch { /* the encoder is closing */ }
    // [VERIFY] a configure with only the bitrate changed does not restart the stream with a new codec header
  }

  // Every half second: the numbers for the overlay, and the load test (spec R7), which does not end: a game that starts or a
  // laptop that heats up in the middle of a stream is as much a reason to give up some frame rate as a slow start, and the
  // frame rate comes back when the load goes (core/codec-ladder.ts)
  private tick(): void {
    const now = Date.now();
    const dt = Math.max(1, now - this.mark.at) / 1000;
    this.rate = {
      kbit: Math.round((this.bytes - this.mark.bytes) * 8 / dt / 1000), fps: Math.round((this.frames - this.mark.frames) / dt),
      capFps: Math.round((this.captured - this.mark.captured) / dt),
      encodeMs: this.encAcc.n ? Math.round(this.encAcc.sum / this.encAcc.n * 10) / 10 : this.rate.encodeMs
    };
    this.encAcc = { sum: 0, n: 0 };
    this.mark = { at: now, bytes: this.bytes, frames: this.frames, captured: this.captured };
    if (this.lastFrame && now - this.lastRead >= KEEPALIVE_MS && !this.closed && !this.busy()) { this.lastRead = now; this.submit(this.lastFrame); }
    const q = (this.encoder?.encodeQueueSize ?? 0) + this.queueSkips;
    this.queueSkips = 0;
    const next = this.steps.sample(q, this.rate.encodeMs);
    if (next) { this.overloaded = 0; this.applyRate(); return; }
    // Nothing left to give up and still nearly every frame is dropped, for two seconds: the swarm ends. One bad sample does not
    // end it (a window dragged over a 4K capture), and while there is something to give up that is done first.
    if (q > 12 && this.steps.exhausted) { if (++this.overloaded >= 4) this.onOverload?.('the encoder cannot keep up'); } else this.overloaded = 0;
  }

  stats(): HubStats {
    const k = this.keys;
    return {
      codec: this.decoderCodec || this.config.codec, layers: this.layers, hw: this.hw, why: this.why, ...this.rate, step: this.steps.state, stepDowns: this.steps.downs, stepUps: this.steps.ups,
      keys: k.n, keyAvgKB: k.n ? Math.round(k.bytes / k.n / 1024) : 0, keyMaxKB: Math.round(k.max / 1024)
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.trail !== null) { clearTimeout(this.trail); this.trail = null; }
    try { this.reader?.cancel(); } catch { /* closed */ }
    try { this.lastFrame?.close(); } catch { /* closed */ }
    this.lastFrame = null;
    try { if (this.encoder && this.encoder.state !== 'closed') this.encoder.close(); } catch { /* closed */ }
    this.encoder = null;
  }
}
