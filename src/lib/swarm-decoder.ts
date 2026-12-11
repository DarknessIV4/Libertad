// Shows the frames the swarm node delivers: WebCodecs decoder -> a video track (as raw-video.ts does for the Android stream).
// NOT TESTED in a running app. [VERIFY] AV1 decoding in the WebView of Android phones varies by device.
import type { Frame } from '../core/swarm.ts';
import { HoldQueue, type PlayoutSync } from '../core/swarm-sync.ts';

export interface DecoderHandlers {
  // the first picture is on screen
  first(): void;
  // the decoder fell behind or lost its chain: a keyframe is needed
  needKey(): void;
  // the stream cannot be shown here
  fail(why: string): void;
}

export async function canDecode(codec: string): Promise<boolean> {
  try {
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') return false;
    return !!(await VideoDecoder.isConfigSupported({ codec, optimizeForLatency: true })).supported;
  } catch { return false; }
}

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

  constructor(codec: string, handlers: DecoderHandlers, sync: PlayoutSync | null = null) {
    this.codec = codec;
    this.sync = sync;
    this.handlers = handlers;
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
    if (!this.decoder) {
      // A decoder starts on a keyframe
      if (!f.key) { this.handlers.needKey(); return; }
      this.decoder = new VideoDecoder({ output: v => this.show(v), error: e => this.fail(`decoder: ${e.message}`) });
      this.decoder.configure({ codec: this.codec, optimizeForLatency: true });
    }
    if (this.decoder.state !== 'configured') return;
    // A decoder that cannot keep up only adds delay: skip to the next keyframe
    if (!f.key && this.decoder.decodeQueueSize > 8) { this.handlers.needKey(); return; }
    this.bytes += f.data.length;
    try {
      this.decoder.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: f.ts * 1000, data: f.data }));
    } catch (e) {
      this.fail(`decode: ${(e as Error).message}`);
    }
  }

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
