// Taps on a phone's video, the way YouTube reads them:
//  - a tap while the controls are hidden only shows them;
//  - a tap while they are shown plays or pauses (after a short wait, to see whether a second tap follows);
//  - a double tap on the left or right side jumps back or forward; more taps in a row on that side keep jumping.
// Pure: the page feeds it taps and it says what to do, so the rules can be tested without a screen.
export type TapAction =
  | { kind: 'reveal' }
  | { kind: 'toggle' }
  | { kind: 'seek'; dir: -1 | 1; taps: number } // `taps` counts the jumps in this run (1 for the first double tap)
  | { kind: 'none' };

export interface TapTimers {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(id: unknown): void;
}

const realTimers: TapTimers = { now: () => Date.now(), set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id as ReturnType<typeof setTimeout>) };

export const DOUBLE_MS = 280; // a second tap this soon is a double tap
export const RUN_MS = 650;    // taps this soon after a jump are more jumps on the same side

export class TapGestures {
  private last = 0;          // time of the previous tap, 0 when none counts
  private lastSide: -1 | 0 | 1 = 0;
  private pending: unknown = null;
  private runUntil = 0;
  private runSide: -1 | 0 | 1 = 0;
  private runTaps = 0;

  private act: (a: TapAction) => void;
  private shown: () => boolean;
  private t: TapTimers;
  constructor(act: (a: TapAction) => void, shown: () => boolean, t: TapTimers = realTimers) {
    this.act = act;
    this.shown = shown;
    this.t = t;
  }

  // `x` is how far across the picture the tap was, 0 (left edge) to 1 (right edge)
  static side(x: number): -1 | 0 | 1 { return x < 0.4 ? -1 : x > 0.6 ? 1 : 0; }

  tap(x: number): void {
    const now = this.t.now();
    const side = TapGestures.side(x);

    // Already jumping: every tap on that side is one more jump
    if (side !== 0 && side === this.runSide && now < this.runUntil) {
      this.cancelPending();
      this.jump(side, now);
      this.last = 0;
      return;
    }

    // The second tap of a double tap, on the same side of the picture
    if (this.last && now - this.last <= DOUBLE_MS && side !== 0 && side === this.lastSide) {
      this.cancelPending();
      this.runTaps = 0;
      this.jump(side, now);
      this.last = 0;
      return;
    }

    // A first tap. With the controls hidden it only shows them (at once); with them shown it plays or pauses, a moment
    // later, in case this is the start of a double tap.
    this.last = now;
    this.lastSide = side;
    this.runSide = 0;
    this.cancelPending();
    if (!this.shown()) {
      this.act({ kind: 'reveal' });
      return;
    }
    this.pending = this.t.set(() => {
      this.pending = null;
      this.last = 0;
      this.act({ kind: 'toggle' });
    }, DOUBLE_MS);
  }

  private jump(side: -1 | 1, now: number) {
    this.runSide = side;
    this.runUntil = now + RUN_MS;
    this.runTaps++;
    this.act({ kind: 'seek', dir: side, taps: this.runTaps });
  }

  private cancelPending() {
    if (this.pending !== null) { this.t.clear(this.pending); this.pending = null; }
  }

  dispose(): void { this.cancelPending(); }
}
