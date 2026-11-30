// An Android screen share, sent as the phone's own H.264 over a WebRTC data channel instead of as a video track.
//
// A video track would make the WebView decode what the phone's hardware encoder just made, draw it on a canvas and encode it
// again: three jobs for a processor that is also running the app. Here the encoded frames go to the viewer as they are
// (androidVideo in android-capture.ts), and the viewer decodes them with WebCodecs, so the phone only has to encode, in hardware.
//
//   phone:  encoder -> androidVideo -> RawSender -> data channel -> RawReceiver -> VideoDecoder -> a video track on the viewer
//
// What WebRTC's video machinery would have done is done here: the sender measures how much the connection carries (what is
// piling up in the channel, what the viewer says it lost) and lowers or raises the encoder's bitrate, drops frames it cannot
// send in time, and has the encoder make a keyframe when a viewer needs to start or recover (see raw-frames.ts for the format).
// Viewers that cannot decode H.264 with WebCodecs, or ask for a capped picture, get the ordinary video track instead; the
// sound always goes as an ordinary audio track.

import { androidVideo, h264Sps, type CaptureFrame } from './android-capture.ts';
import { RAW_LABEL, FrameAssembler, splitFrame, keyRequest, report, parseReport, T_KEYREQ, T_REPORT } from './raw-frames.ts';

export { RAW_LABEL };
export type Row = [string, string];

// Whether this device can show such a stream: an H.264 decoder in WebCodecs
let decodable: Promise<boolean> | null = null;
export function rawDecodable(): Promise<boolean> {
  return decodable ??= (async () => {
    try {
      if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') return false;
      const r = await VideoDecoder.isConfigSupported({ codec: 'avc1.42E01F', optimizeForLatency: true });
      return !!r.supported;
    } catch {
      return false;
    }
  })();
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const mbit = (bps: number) => `${(bps / 1e6).toFixed(1)} Mbit/s`;

// ─── Sending ────────────────────────────────────────────────────────────────

export type Hub = Pick<typeof androidVideo, 'subscribe' | 'keyFrame' | 'setBitrate'>;
const senders = new Set<RawSender>();
let timer: ReturnType<typeof setInterval> | null = null;
let applied = 0;
let lastHub: Hub = androidVideo;

// One encoder serves every viewer, so it follows the one with the least room
function applyBitrate(): void {
  if (!senders.size) {
    if (applied) lastHub.setBitrate(0);
    applied = 0;
    return;
  }
  const want = Math.min(...[...senders].map(s => s.target));
  if (Math.abs(want - applied) / want > 0.03) {
    applied = want;
    lastHub.setBitrate(want);
  }
}

function tick(): void {
  for (const s of senders) s.adapt();
  applyBitrate();
  if (!senders.size && timer) { clearInterval(timer); timer = null; }
}

export class RawSender {
  // The bitrate this viewer's connection is thought to carry
  target: number;
  private dc: RTCDataChannel;
  private hub: Hub;
  private readonly maxBps: number;
  private readonly minBps: number;
  private needKey = true;
  private frameId = 0;
  private lastAsk = 0;
  private dropped = 0;
  private calmSince = Date.now();
  private reportedLoss = 0;
  private off: (() => void) | null = null;
  private closed = false;
  private sentBytes = 0;
  private sentFrames = 0;
  private droppedTotal = 0;
  private mark = { at: Date.now(), bytes: 0, frames: 0 };
  private rate = { kbit: 0, fps: 0 };

  // maxBps: the sharer's own limit for the stream
  constructor(dc: RTCDataChannel, maxBps: number, hub: Hub = androidVideo) {
    this.dc = dc;
    this.hub = hub;
    lastHub = hub;
    dc.binaryType = 'arraybuffer';
    this.maxBps = Math.max(500_000, maxBps);
    this.minBps = Math.min(this.maxBps, 1_000_000);
    this.target = clamp(Math.round(this.maxBps * 0.6), Math.min(this.maxBps, 1_500_000), Math.min(this.maxBps, 8_000_000));
    dc.addEventListener('open', () => this.begin());
    dc.addEventListener('close', () => this.close());
    dc.addEventListener('error', () => this.close());
    dc.addEventListener('message', e => this.message(e.data));
    senders.add(this);
    if (!timer) timer = setInterval(tick, 1000);
    applyBitrate();
    if (dc.readyState === 'open') this.begin();
  }

  private begin(): void {
    if (this.off || this.closed) return;
    this.off = this.hub.subscribe(f => this.frame(f));
    this.askKey();
  }

  // How much may wait in the channel: about a third of a second of the stream, never less than a few frames
  private high(): number {
    return Math.max(200_000, (this.target / 8) * 0.3);
  }

  private askKey(): void {
    const now = Date.now();
    if (now - this.lastAsk < 600) return;
    this.lastAsk = now;
    this.hub.keyFrame();
  }

  private lose(): void {
    this.dropped++;
    this.droppedTotal++;
    this.needKey = true;
    this.askKey();
  }

  private frame(f: CaptureFrame): void {
    if (this.closed || this.dc.readyState !== 'open') return;
    const buffered = this.dc.bufferedAmount;
    if (f.key) {
      // A keyframe is several times a normal frame; sent into a clogged channel it only makes things worse
      if (buffered > this.high() * 3) { this.lose(); return; }
      this.needKey = false;
    } else if (this.needKey) {
      this.askKey();
      return;
    } else if (buffered > this.high()) {
      // What is already waiting is late enough: this frame is dropped and the ones after it are useless without a fresh keyframe
      this.lose();
      return;
    }
    try {
      for (const m of splitFrame(this.frameId, f.key, Math.round(f.ts / 1000), f.data)) this.dc.send(m as Uint8Array<ArrayBuffer>);
    } catch {
      this.close();
      return;
    }
    this.frameId = (this.frameId + 1) >>> 0;
    this.sentBytes += f.data.length;
    this.sentFrames++;
  }

  private message(data: unknown): void {
    if (!(data instanceof ArrayBuffer)) return;
    const m = new Uint8Array(data);
    if (m[0] === T_KEYREQ) this.askKey();
    else if (m[0] === T_REPORT) {
      const r = parseReport(m);
      if (r) this.reportedLoss = r.lost / Math.max(1, r.lost + r.got);
    }
  }

  // Once a second: lower the rate quickly when the connection is overloaded, raise it slowly when it keeps up
  adapt(now = Date.now()): void {
    if (this.closed) return;
    const bad = this.dropped > 0 || this.reportedLoss > 0.03 || this.dc.bufferedAmount > this.high();
    if (bad) {
      this.target = Math.max(this.minBps, Math.round(this.target * 0.8));
      this.calmSince = now;
    } else if (now - this.calmSince > 2500) {
      this.target = Math.min(this.maxBps, Math.round(this.target * 1.1));
    }
    this.dropped = 0;
    this.reportedLoss = 0;
    const dt = Math.max(1, now - this.mark.at) / 1000;
    this.rate = { kbit: Math.round(((this.sentBytes - this.mark.bytes) * 8) / dt / 1000), fps: Math.round((this.sentFrames - this.mark.frames) / dt) };
    this.mark = { at: now, bytes: this.sentBytes, frames: this.sentFrames };
  }

  rows(): Row[] {
    return [
      ['Video', 'phone encoder (H.264), sent as it is'],
      ['Video bitrate', `${this.rate.kbit} kbit/s at ${this.rate.fps} fps`],
      ['Encoder target', `${mbit(this.target)} (limit ${mbit(this.maxBps)})`],
      ['Waiting to be sent', `${Math.round(this.dc.bufferedAmount / 1000)} kB`],
      ['Frames dropped', String(this.droppedTotal)]
    ];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.off?.();
    this.off = null;
    senders.delete(this);
    applyBitrate();
    if (!senders.size && timer) { clearInterval(timer); timer = null; }
    try { this.dc.close(); } catch { /* closed already */ }
  }
}

// ─── Receiving ──────────────────────────────────────────────────────────────

export interface RawHandlers {
  // The first picture is on screen
  first(): void;
  // The stream cannot be shown here (the decoder failed): the watcher asks for the ordinary video track
  fail(why: string): void;
}

export class RawReceiver {
  // What the page shows
  readonly track: MediaStreamTrack;
  private dc: RTCDataChannel;
  private handlers: RawHandlers;
  private asm = new FrameAssembler();
  private decoder: VideoDecoder | null = null;
  private spsKey = '';
  private writer: WritableStreamDefaultWriter<VideoFrame> | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private timer: ReturnType<typeof setInterval>;
  private ticks = 0;
  private lastAsk = 0;
  private gotFirst = false;
  private closed = false;
  private lastPicture = Date.now();
  private bytes = 0;
  private shown = 0;
  private lostTotal = 0;
  private size = { w: 0, h: 0 };
  private mark = { at: Date.now(), bytes: 0, shown: 0, completed: 0, lost: 0 };
  private rate = { kbit: 0, fps: 0 };

  constructor(dc: RTCDataChannel, handlers: RawHandlers) {
    this.dc = dc;
    this.handlers = handlers;
    dc.binaryType = 'arraybuffer';
    // A track the decoder writes frames into, without a canvas in between; a canvas where that is not available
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
    dc.addEventListener('message', e => this.message(e.data));
    dc.addEventListener('open', () => this.askKey(true));
    dc.addEventListener('close', () => { if (!this.closed && !this.gotFirst) this.fail('closed'); });
    this.timer = setInterval(() => this.tick(), 500);
    if (dc.readyState === 'open') this.askKey(true);
  }

  private askKey(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastAsk < 300) return;
    this.lastAsk = now;
    if (this.dc.readyState === 'open') { try { this.dc.send(keyRequest() as Uint8Array<ArrayBuffer>); } catch { /* closing */ } }
  }

  private message(data: unknown): void {
    if (this.closed || !(data instanceof ArrayBuffer)) return;
    this.bytes += data.byteLength;
    const r = this.asm.push(new Uint8Array(data));
    if (r.wantKey) this.askKey();
    if (r.frame) this.decode(r.frame.key, r.frame.ts, r.frame.data);
  }

  private decode(key: boolean, ts: number, data: Uint8Array): void {
    const sps = key ? h264Sps(data) : null;
    if (!this.decoder) {
      if (!key || !sps) { this.asm.needKey = true; this.askKey(); return; }
      this.spsKey = sps.key;
      this.decoder = new VideoDecoder({
        output: frame => this.show(frame),
        error: e => this.fail(`decoder: ${e.message}`)
      });
      this.decoder.configure({ codec: sps.codec, optimizeForLatency: true });
    } else if (sps && sps.key !== this.spsKey && this.decoder.state === 'configured') {
      // The phone turned and started a new encoder: another size, another parameter set
      this.spsKey = sps.key;
      this.decoder.configure({ codec: sps.codec, optimizeForLatency: true });
    }
    if (this.decoder.state !== 'configured') return;
    if (!key && this.decoder.decodeQueueSize > 8) {
      // A decoder that cannot keep up only adds delay: skip to the next keyframe
      this.asm.needKey = true;
      this.askKey();
      return;
    }
    try {
      this.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts * 1000, data }));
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
      // Not taken yet means the page is behind: this one is not worth waiting for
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
    if (!this.gotFirst) {
      this.gotFirst = true;
      this.handlers.first();
    }
  }

  private tick(): void {
    if (this.closed) return;
    this.ticks++;
    // Until there is a picture, and whenever it stopped, keep asking for a keyframe
    if (!this.gotFirst || Date.now() - this.lastPicture > 2500) this.askKey();
    if (this.ticks % 2) return;
    const now = Date.now();
    const lost = this.asm.lost, completed = this.asm.completed;
    if (this.dc.readyState === 'open') {
      try { this.dc.send(report(lost - this.mark.lost, completed - this.mark.completed) as Uint8Array<ArrayBuffer>); } catch { /* closing */ }
    }
    this.lostTotal = lost;
    const dt = Math.max(1, now - this.mark.at) / 1000;
    this.rate = { kbit: Math.round(((this.bytes - this.mark.bytes) * 8) / dt / 1000), fps: Math.round((this.shown - this.mark.shown) / dt) };
    this.mark = { at: now, bytes: this.bytes, shown: this.shown, completed, lost };
  }

  rows(): Row[] {
    return [
      ['Video', 'phone encoder (H.264), decoded here'],
      ['Picture', this.size.w ? `${this.size.w}x${this.size.h}, ${this.rate.fps} fps` : 'waiting'],
      ['Video bitrate', `${this.rate.kbit} kbit/s`],
      ['Frames lost', String(this.lostTotal)]
    ];
  }

  private fail(why: string): void {
    if (this.closed) return;
    this.close();
    this.handlers.fail(why);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); } catch { /* closed already */ }
    this.decoder = null;
    try { this.writer?.releaseLock(); } catch { /* in use */ }
    this.track.stop();
    try { this.dc.close(); } catch { /* closed already */ }
  }
}
