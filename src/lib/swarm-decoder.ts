// Shows the frames the swarm node delivers: WebCodecs decoder -> a video track (as raw-video.ts does for the Android stream).
// NOT TESTED in a running app. [VERIFY] AV1 decoding in the WebView of Android phones varies by device.
import type { Frame } from '../core/swarm.ts';
import { HoldQueue, type PlayoutSync } from '../core/swarm-sync.ts';
import { DecodeGate } from '../core/decode-gate.ts';

export interface DecoderHandlers {
  // the first picture is on screen
  first(): void;
  // the decoder fell behind or lost its chain: a keyframe is needed
  needKey(): void;
  // the stream cannot be shown here
  fail(why: string): void;
}

// How often the decoder says that it needs a keyframe while it is waiting for one
const ASK_KEY_EVERY_MS = 500;

export async function canDecode(codec: string): Promise<boolean> {
  try {
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') return false;
    return !!(await VideoDecoder.isConfigSupported({ codec, optimizeForLatency: true })).supported;
  } catch { return false; }
}

// The codecs the graphics card turned out not to decode. Asking it anyway fails at the first keyframe, and the picture then waits
// for the next one (up to 2 seconds of black for every stream joined).
const noHardware = new Set<string>();

let decodables: Promise<('av1' | 'h264')[]> | null = null;
// The encodings this device can decode from a swarm, best first (asked once)
export function decodableEncodings(): Promise<('av1' | 'h264')[]> {
  return decodables ??= (async () => {
    const out: ('av1' | 'h264')[] = [];
    if (await canDecode('av01.0.08M.08')) out.push('av1');
    if (await canDecode('avc1.64002A')) out.push('h264');
    return out;
  })();
}

export class SwarmDecoder {
  readonly track: MediaStreamTrack;
  private decoder: VideoDecoder | null = null;
  private writer: WritableStreamDefaultWriter<VideoFrame> | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private codec: string;
  private handlers: DecoderHandlers;
  private closed = false;
  private gotFirst = false;
  private shown = 0;
  private bytes = 0;
  private size = { w: 0, h: 0 };
  private mark = { at: Date.now(), bytes: 0, shown: 0 };
  rate = { kbit: 0, fps: 0 };
  lastPicture = Date.now();
  private sync: PlayoutSync | null;
  private queue = new HoldQueue<Frame>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  // After a skipped frame or a decoder error only a keyframe is taken (src/core/decode-gate.ts)
  private gate = new DecodeGate();
  private lastAsk = -Infinity;
  // The graphics card decodes when it can (the processor is busy with the page, the capture and the game). A decoder that fails with
  // that setting is replaced by one that may use the processor, so a card that cannot do this stream does not end the swarm.
  private accel: NonNullable<VideoDecoderConfig['hardwareAcceleration']> = 'prefer-hardware';

  constructor(codec: string, handlers: DecoderHandlers, sync: PlayoutSync | null = null) {
    this.codec = codec;
    this.sync = sync;
    this.handlers = handlers;
    // Asked now: the answer is there long before the first keyframe
    if (noHardware.has(codec)) this.accel = 'no-preference';
    else void VideoDecoder.isConfigSupported({ codec, hardwareAcceleration: 'prefer-hardware' })
      .then(r => { if (!r.supported) { noHardware.add(codec); this.accel = 'no-preference'; } }).catch(() => {});
    const Generator = (globalThis as unknown as { MediaStreamTrackGenerator?: new (init: { kind: 'video' }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> } }).MediaStreamTrackGenerator;
    if (Generator) {
      const g = new Generator({ kind: 'video' });
      this.writer = g.writable.getWriter();
      this.track = g;
    } else {
      this.canvas = document.createElement('canvas');
      this.context = this.canvas.getContext('2d', { alpha: false });
      this.track = this.canvas.captureStream().getVideoTracks()[0];
    }
  }

  // A frame is held (before decoding, so the decoder's own buffers are not tied up) when the sound is the slower path
  push(f: Frame): void {
    if (this.closed) return;
    const now = performance.now();
    const hold = this.sync ? this.sync.note('video', f.ts, now) : 0;
    if (hold <= 0 && !this.queue.size) { this.decode(f); return; }
    this.queue.push(f, now + hold);
    this.arm();
  }

  private arm(): void {
    if (this.timer || this.closed) return;
    const n = this.queue.next();
    if (n === null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      for (const f of this.queue.take(performance.now())) this.decode(f);
      this.arm();
    }, Math.max(0, n - performance.now()));
  }

  private decode(f: Frame): void {
    if (this.closed) return;
    const queue = this.decoder && this.decoder.state === 'configured' ? this.decoder.decodeQueueSize : 0;
    const action = this.gate.admit(f.key, queue);
    if (action === 'drop') {
      // The chain is broken (a frame was skipped, the decoder failed, or nothing started yet): ask for a keyframe, decode nothing
      // in between (frames predicted from a picture that was never made only show blocks). Every frame until the key comes lands
      // here, 60 a second, and the node answers one request in 2 seconds at most: the asking is paced so it is not a message to
      // the engine for each of them.
      const now = performance.now();
      if (now - this.lastAsk >= ASK_KEY_EVERY_MS) { this.lastAsk = now; this.handlers.needKey(); }
      return;
    }
    if (action === 'restart' && this.decoder && this.decoder.state !== 'closed') {
      // Far behind and a keyframe is here: what the decoder holds is old picture
      try { this.decoder.close(); } catch { /* closing */ }
      this.decoder = null;
    }
    if (!this.decoder || this.decoder.state === 'closed') this.start();
    const d = this.decoder;
    if (!d || d.state !== 'configured') return;
    this.bytes += f.data.length;
    try {
      d.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: f.ts * 1000, data: f.data }));
    } catch (e) {
      this.broke(d, `decode: ${(e as Error).message}`);
    }
  }

  // A new decoder (the first one, after an error, or after a restart); it begins at a keyframe, which the gate has seen to
  private start(): void {
    const d: VideoDecoder = new VideoDecoder({ output: v => this.show(v), error: e => this.broke(d, `decoder: ${e.message}`) });
    this.decoder = d;
    try { d.configure({ codec: this.codec, optimizeForLatency: true, hardwareAcceleration: this.accel }); } catch (e) { this.broke(d, `decoder: ${(e as Error).message}`); }
  }

  // The decoder failed. It is replaced at the next keyframe; only when that keeps failing is the stream given up (the caller then
  // asks the sharer for the direct stream, which costs far more than a keyframe)
  private broke(d: VideoDecoder, why: string): void {
    if (this.closed || d !== this.decoder) return;
    try { if (d.state !== 'closed') d.close(); } catch { /* closed already */ }
    this.decoder = null;
    // The next decoder may use the processor; a card that never showed a picture is not asked again
    if (!this.gotFirst && this.accel === 'prefer-hardware') noHardware.add(this.codec);
    this.accel = 'no-preference';
    if (this.gate.failed(Date.now())) { this.handlers.needKey(); return; }
    this.fail(why);
  }

  // Whether the decoder was asked for the graphics card (false after it failed once)
  get hardware(): boolean { return this.accel === 'prefer-hardware'; }

  // For the stats: frames not decoded because the chain was broken, and how many times the decoder started over
  get skipped(): number { return this.gate.skipped; }
  get restarts(): number { return this.gate.restarts; }

  private show(frame: VideoFrame): void {
    this.lastPicture = Date.now();
    this.shown++;
    this.size = { w: frame.displayWidth, h: frame.displayHeight };
    if (this.closed) { frame.close(); return; }
    if (this.writer) {
      if ((this.writer.desiredSize ?? 1) <= 0) frame.close();
      else this.writer.write(frame).catch(() => { try { frame.close(); } catch { /* closed already */ } });
    } else if (this.canvas) {
      if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
        this.canvas.width = frame.displayWidth;
        this.canvas.height = frame.displayHeight;
      }
      this.context?.drawImage(frame, 0, 0);
      frame.close();
    }
    if (!this.gotFirst) { this.gotFirst = true; this.handlers.first(); }
  }

  private fail(why: string): void {
    if (this.closed) return;
    this.close();
    this.handlers.fail(why);
  }

  // Called about once a second
  measure(): void {
    const now = Date.now();
    const dt = Math.max(1, now - this.mark.at) / 1000;
    this.rate = { kbit: Math.round((this.bytes - this.mark.bytes) * 8 / dt / 1000), fps: Math.round((this.shown - this.mark.shown) / dt) };
    this.mark = { at: now, bytes: this.bytes, shown: this.shown };
  }

  get picture(): string { return this.size.w ? `${this.size.w}x${this.size.h}` : 'waiting'; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.queue.clear();
    try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); } catch { /* closed already */ }
    this.decoder = null;
    try { this.writer?.releaseLock(); } catch { /* in use */ }
    this.track.stop();
  }
}
