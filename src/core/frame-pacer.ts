// Which of the captured frames the encoder is given. No imports and no browser objects, so it runs in Node
// (test/frame-pacer.test.ts).
//
// The capture does not deliver at the stream's frame rate: about 54 a second for a 60 fps share, 144 for a 144 Hz screen, and the
// idle state and the encoder's step-down ask for fewer than the capture gives. The frames over the rate are dropped, and which
// ones decides how even the motion looks. The old rule kept a frame when 0.9 intervals had passed since the last kept one, on the
// page's clock in whole milliseconds: every frame that arrived a little early was dropped and the next one a whole capture
// interval later was kept, so a 60 -> 30 stream alternated between 33 and 50 ms gaps whenever the capture jittered.
//
// Here the frames that are kept sit on a grid: slot n is due at start + n * interval, whatever time the frame that fills it
// arrived. A frame fills the next slot when it is within half a capture interval of it (the frame nearest to the slot wins), so
// jitter moves a frame between neighbouring slots at worst and never stretches the gap. The time of a frame is the capture's own
// timestamp (VideoFrame.timestamp, when the picture was taken) and not when the page got round to reading it, so a busy page
// does not look like a jittery capture. A capture slower than the stream drops nothing.

// A source interval longer than this is a pause, not a rate
const MAX_SOURCE_GAP_MS = 250;
// How fast the estimate of the capture interval follows the frames
const SOURCE_SMOOTHING = 0.2;
// Capture timestamps that do not go forward this many times in a row are not a clock (a source that stamps 0): the page's clock is used
const BAD_STAMPS = 2;

export class FramePacer {
  private interval: number;
  // When the next frame belongs, and the time of the last frame that was taken (the pacer's clock, ms)
  private due = NaN;
  private taken = NaN;
  // The last frame seen, taken or not, and the smoothed time between frames (0 until two have been seen)
  private last = NaN;
  private src = 0;
  private lastStamp = -Infinity;
  private bad = 0;
  private stamped = true;

  constructor(fps: number) {
    this.interval = 1000 / Math.max(1, fps);
  }

  setFps(fps: number): void {
    if (!(fps > 0)) return;
    const interval = 1000 / fps;
    if (interval === this.interval) return;
    this.interval = interval;
    // A new rate counts from the last frame that was taken: going from the idle 5 fps back to 60 must not wait out the 200 ms slot
    // that was set for the old rate
    if (!Number.isNaN(this.taken)) this.due = Math.min(this.due, this.taken + interval);
  }

  // Forget the grid (the capture was restarted, the clock jumped); the next frame starts a new one
  reset(): void {
    this.due = NaN;
    this.taken = NaN;
    this.last = NaN;
  }

  // The time of a frame on the pacer's clock. `stamp` is VideoFrame.timestamp (microseconds), `now` the page's clock (ms).
  // Every frame that arrives has to be passed through here, taken or not: that is what keeps the estimate of the capture interval.
  observe(stamp: number, now: number): number {
    let t: number;
    if (this.stamped && stamp > this.lastStamp) {
      this.bad = 0;
      this.lastStamp = stamp;
      t = stamp / 1000;
    } else if (this.stamped && Number.isFinite(stamp) && ++this.bad <= BAD_STAMPS) {
      // The stamps went back (a seek in a film, a restarted capture): the grid starts again from this frame
      this.lastStamp = stamp;
      this.reset();
      t = stamp / 1000;
    } else {
      if (this.stamped) { this.stamped = false; this.reset(); }
      t = now;
    }
    if (!Number.isNaN(this.last)) {
      const dt = t - this.last;
      if (dt > 0 && dt < MAX_SOURCE_GAP_MS) this.src = this.src ? this.src * (1 - SOURCE_SMOOTHING) + dt * SOURCE_SMOOTHING : dt;
    }
    this.last = t;
    return t;
  }

  // Half of the shorter of the two intervals: the nearest frame to a slot is within that
  private get tolerance(): number {
    return Math.min(this.src || this.interval, this.interval) / 2;
  }

  // Whether the frame observed at time t fills the next slot
  isDue(t: number): boolean {
    return Number.isNaN(this.due) || t >= this.due - this.tolerance;
  }

  // The frame at time t is encoded: the slot is used and the next one is due an interval later. When the capture ran more than an
  // interval behind the grid the grid moves to this frame, so a stall is not followed by a burst that catches up.
  take(t: number): void {
    const slot = Number.isNaN(this.due) ? t : this.due;
    this.taken = t;
    this.due = t - slot > this.interval ? t + this.interval : slot + this.interval;
  }

  // The frame in time t was dropped for being early: how long until its slot, which is when the newest dropped frame is sent if
  // no newer frame has filled it by then (a capture that only delivers when something changed sends nothing after the last change)
  wait(t: number): number {
    return Number.isNaN(this.due) ? 0 : Math.max(0, this.due - t);
  }

  // The held frame is sent at its slot
  takeDue(): void {
    if (!Number.isNaN(this.due)) this.take(this.due);
  }
}
