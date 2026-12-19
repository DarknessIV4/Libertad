// Does the shared screen show anything new? A small copy of every few frames is compared with the one before; a screen that shows
// nothing new for IDLE_AFTER_MS is sent at IDLE_FPS (core/stream-timing.ts). The pixels are read and compared in a worker
// (src/workers/motion.worker.ts), because reading them back from the canvas every 66 ms is work for the page's thread that the
// page can do without. No browser objects here: it runs in Node (test/motion.test.ts).

// A small copy of every few frames is compared; it must be large enough that typing a letter shows
export const MOTION_W = 384, MOTION_H = 216;
// How often a frame is looked at. While the screen is idle a change has to be seen quickly (it wakes the stream: at most this much
// is added to the delay of the first new picture). While it moves, the check only has to notice that something still changes, and
// every look is a read-back of the picture from the graphics chip, so it is made a third as often.
export const LOOK_EVERY_MS = 66;
export const LOOK_EVERY_ACTIVE_MS = 200;

export function differs(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return true;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    // Two pixels, so that one flickering pixel (a blinking caret's edge) does not count as motion
    if (d > 16 && ++n >= 2) return true;
  }
  return false;
}

// The idle state of a screen: set after `idleAfterMs` without a change, cleared by the next one. `look` and `tick` return the new
// state when it changed, null when not.
export class IdleTracker {
  idle = false;
  private changedAt: number;
  private prev: Uint8ClampedArray | null = null;
  private lastLook = -Infinity;
  private idleAfterMs: number;

  constructor(idleAfterMs: number, now: number) { this.idleAfterMs = idleAfterMs; this.changedAt = now; }

  // Whether a frame is to be looked at now (the time of the frame on the caller's clock, ms)
  due(now: number): boolean { return now - this.lastLook >= (this.idle ? LOOK_EVERY_MS : LOOK_EVERY_ACTIVE_MS); }

  // The pixels of a frame that was looked at. `wall` is the time for the idle timer (Date.now()).
  look(now: number, wall: number, pixels: Uint8ClampedArray): boolean | null {
    this.lastLook = now;
    const moved = this.prev !== null && differs(this.prev, pixels);
    this.prev = pixels;
    if (!moved) return null;
    this.changedAt = wall;
    if (this.idle) { this.idle = false; return false; }
    return null;
  }

  tick(wall: number): boolean | null {
    if (!this.idle && wall - this.changedAt >= this.idleAfterMs) { this.idle = true; return true; }
    return null;
  }
}
