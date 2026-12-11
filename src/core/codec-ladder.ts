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

// What an encoder that cannot keep up gives up, in this order: "quality" mode reduces the frame rate first, "fps" mode
// the resolution first (as degradationPreference does for WebRTC). When that does not help, the codec moves one rung
// down the ladder. `queue` is the number of frames waiting in the encoder (VideoEncoder.encodeQueueSize), measured by
// the caller once per interval during the first seconds of a stream.
export class StepDown {
  shape: Shape;
  private readonly mode: Mode;
  private readonly ladder: Mime[];
  private readonly floors: Floors;
  private readonly limit: number;
  // how many times in a row the queue was over the limit
  private strikes = 0;
  // set whenever a step is taken, so the stats overlay can say what happened
  lastStep: string | null = null;

  constructor(start: Shape, mode: Mode, ladder: Mime[], floors: Floors = { minFps: 15, minHeight: 540 }, limit = 4) {
    this.shape = { ...start };
    this.mode = mode;
    this.ladder = ladder;
    this.floors = floors;
    this.limit = limit;
  }

  // Returns the new shape when a step was taken, null when nothing changed. Two bad samples in a row are needed, so a
  // single slow frame (a keyframe, say) does not cost quality.
  sample(queue: number): Shape | null {
    if (queue <= this.limit) { this.strikes = 0; return null; }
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
      const i = this.ladder.indexOf(s.codec);
      if (i < 0 || i >= this.ladder.length - 1) return false;
      s.codec = this.ladder[i + 1];
      this.lastStep = `codec ${s.codec}`;
      return true;
    };
    const order = this.mode === 'quality' ? [lowerFps, lowerHeight, lowerCodec] : [lowerHeight, lowerFps, lowerCodec];
    // The codec is a last resort in both modes. It is tried first only when the cheaper steps are used up.
    for (const step of order) if (step()) return { ...s };
    return null;
  }
}
