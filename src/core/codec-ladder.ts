// Which video codec a stream tries, and when to step down. No imports and no browser objects, so it runs in Node
// (test/codec-ladder.test.ts).

export type Mime = 'video/AV1' | 'video/H264' | 'video/VP9' | 'video/VP8';

// AV1 first only when asked for; the rest is the order the app has always used
export function codecOrder(av1: boolean): Mime[] {
  return av1 ? ['video/AV1', 'video/H264', 'video/VP9', 'video/VP8'] : ['video/H264', 'video/VP9', 'video/VP8'];
}

export type Mode = 'fps' | 'quality';
export interface Shape { fps: number; height: number; codec: Mime }
export interface Floors { minFps: number; minHeight: number }

// How a stream gets back what it gave up. The samples are the caller's (the swarm's hub takes one every half second).
export interface Tuning {
  // calm samples in a row before the first step back up (20 s at two samples a second)
  after: number;
  // the most the wait grows to when a step up was taken too early (4 minutes)
  maxAfter: number;
  // a step down within this many samples of a step up means that step up was too early
  window: number;
  // after a step up the encoder may be busy this many milliseconds in every second (frame time x frames a second)
  loadMs: number;
}
export const TUNING: Tuning = { after: 40, maxAfter: 480, window: 20, loadMs: 700 };

// What an encoder that cannot keep up gives up, in this order: "quality" mode reduces the frame rate first, "fps" mode
// the resolution first (as degradationPreference does for WebRTC). When that does not help, the codec moves one rung
// down the ladder. `queue` is the number of frames waiting in the encoder (VideoEncoder.encodeQueueSize, plus the frames it
// made the caller drop), measured by the caller at a steady interval for as long as the stream runs.
//
// It also gives back what it took, so a game that starts and ends, or a laptop that heats up and cools down, does not leave the
// stream at 40 fps for the rest of the evening. The last thing taken is the first given back. That needs a long calm stretch, and
// that the encoder's own frame time says it can afford the step (`costMs`, 0 when not known); a step back up that is followed by a
// step down soon after makes the wait before the next one twice as long, so a stream on the edge does not flap every 20 seconds.
export class StepDown {
  shape: Shape;
  private readonly start: Shape;
  private readonly mode: Mode;
  private readonly ladder: Mime[];
  private readonly floors: Floors;
  private readonly limit: number;
  private readonly t: Tuning;
  // how many times in a row the queue was over the limit
  private strikes = 0;
  // samples taken, calm ones in a row, and how many calm ones are needed now
  private n = 0;
  private calm = 0;
  private calmNeeded: number;
  // the sample at which the last step up was taken (-1: none, or it held)
  private raisedAt = -1;
  // set whenever a step down is taken, so the stats overlay can say what happened
  lastStep: string | null = null;
  // steps taken, for the stats
  downs = 0;
  ups = 0;

  constructor(start: Shape, mode: Mode, ladder: Mime[], floors: Floors = { minFps: 15, minHeight: 540 }, limit = 4, tuning: Partial<Tuning> = {}) {
    this.shape = { ...start };
    this.start = { ...start };
    this.mode = mode;
    this.ladder = ladder;
    this.floors = floors;
    this.limit = limit;
    this.t = { ...TUNING, ...tuning };
    this.calmNeeded = this.t.after;
  }

  private rung(c: Mime): number { return this.ladder.indexOf(c); }

  // Whether something has been given up (and so can be given back)
  get lowered(): boolean {
    const s = this.shape, o = this.start;
    return s.fps < o.fps || s.height < o.height || this.rung(s.codec) > this.rung(o.codec);
  }

  // What is given up now, in words (null: nothing)
  get state(): string | null {
    if (!this.lowered) return null;
    const s = this.shape, o = this.start, out: string[] = [];
    if (s.fps < o.fps) out.push(`frame rate ${s.fps} of ${o.fps}`);
    if (s.height < o.height) out.push(`height ${s.height} of ${o.height}`);
    if (s.codec !== o.codec) out.push(`codec ${s.codec}`);
    return out.join(', ');
  }

  // Nothing is left to give up: the frame rate and height are at their floors and the codec is the last rung
  get exhausted(): boolean {
    const s = this.shape, i = this.rung(s.codec);
    return s.fps <= this.floors.minFps && s.height <= this.floors.minHeight && (i < 0 || i >= this.ladder.length - 1);
  }

  // Returns the new shape when a step was taken (down or up), null when nothing changed. Two bad samples in a row are needed to
  // step down, so a single slow frame (a keyframe, say) does not cost quality.
  sample(queue: number, costMs = 0): Shape | null {
    this.n++;
    if (queue <= this.limit) {
      this.strikes = 0;
      return this.calmSample(costMs);
    }
    this.calm = 0;
    if (++this.strikes < 2) return null;
    this.strikes = 0;
    const s = this.shape;
    const lowerFps = () => {
      if (s.fps <= this.floors.minFps) return false;
      s.fps = Math.max(this.floors.minFps, Math.floor(s.fps * 2 / 3));
      this.lastStep = `frame rate ${s.fps}`;
      return true;
    };
    const lowerHeight = () => {
      if (s.height <= this.floors.minHeight) return false;
      s.height = Math.max(this.floors.minHeight, Math.floor(s.height * 3 / 4 / 2) * 2);
      this.lastStep = `height ${s.height}`;
      return true;
    };
    const lowerCodec = () => {
      const i = this.rung(s.codec);
      if (i < 0 || i >= this.ladder.length - 1) return false;
      s.codec = this.ladder[i + 1];
      this.lastStep = `codec ${s.codec}`;
      return true;
    };
    const order = this.mode === 'quality' ? [lowerFps, lowerHeight, lowerCodec] : [lowerHeight, lowerFps, lowerCodec];
    // The codec is a last resort in both modes. It is tried first only when the cheaper steps are used up.
    for (const step of order) {
      if (!step()) continue;
      this.downs++;
      // A step up that did not hold: the next one waits twice as long
      if (this.raisedAt >= 0 && this.n - this.raisedAt <= this.t.window) this.calmNeeded = Math.min(this.t.maxAfter, this.calmNeeded * 2);
      this.raisedAt = -1;
      return { ...s };
    }
    return null;
  }

  private calmSample(costMs: number): Shape | null {
    // The last step up held: the next one is not made to wait longer for it
    if (this.raisedAt >= 0 && this.n - this.raisedAt > this.t.window) { this.raisedAt = -1; this.calmNeeded = this.t.after; }
    if (!this.lowered) { this.calm = 0; return null; }
    if (++this.calm < this.calmNeeded) return null;
    if (!this.raise(costMs)) { this.calm = this.calmNeeded; return null; }
    this.calm = 0;
    this.ups++;
    this.raisedAt = this.n;
    return { ...this.shape };
  }

  // One step back up, the reverse of the order of the steps down. A step is only taken when the encoder's frame time says it fits.
  private raise(costMs: number): boolean {
    const s = this.shape, o = this.start;
    const fits = (frameMs: number, fps: number) => !(costMs > 0) || frameMs * fps <= this.t.loadMs;
    const raiseFps = () => {
      if (s.fps >= o.fps) return false;
      const fps = Math.min(o.fps, Math.ceil(s.fps * 3 / 2));
      if (!fits(costMs, fps)) return false;
      s.fps = fps;
      return true;
    };
    const raiseHeight = () => {
      if (s.height >= o.height) return false;
      const height = Math.min(o.height, Math.ceil(s.height * 4 / 3 / 2) * 2);
      // The work grows with the number of pixels
      if (!fits(costMs * (height / s.height) ** 2, s.fps)) return false;
      s.height = height;
      return true;
    };
    const raiseCodec = () => {
      const i = this.rung(s.codec);
      if (i <= this.rung(o.codec) || i < 1) return false;
      // A better codec costs more of the processor: only when there is a lot of room
      if (!fits(costMs * 3, s.fps)) return false;
      s.codec = this.ladder[i - 1];
      return true;
    };
    const order = this.mode === 'quality' ? [raiseCodec, raiseHeight, raiseFps] : [raiseCodec, raiseFps, raiseHeight];
    for (const step of order) if (step()) return true;
    return false;
  }
}
