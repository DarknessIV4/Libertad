// What the swarm's decoder may be given, and when it has to start over. No imports and no browser objects, so it runs in Node
// (test/decode-gate.test.ts).
//
// A delta frame is only good when everything it is predicted from went through the decoder. A frame that is skipped (because the
// decoder's queue is long) or a decoder that failed therefore breaks the picture until the next keyframe: decoding the frames in
// between would show blocks and smears. The gate keeps that rule in one place: after a break nothing but a keyframe is let through.
export type GateAction =
  | 'decode'   // give it to the decoder
  | 'restart'  // a keyframe while the decoder is far behind: drop what it holds, then decode this one (the backlog is old picture)
  | 'drop';    // do not decode it: the chain is broken until the next keyframe

export interface GateOptions {
  // the decoder's queue (decodeQueueSize) over which a delta frame is given up
  maxQueue?: number;
  // decoder errors in `windowMs` that are put right by starting over; one more and the stream is given up
  maxErrors?: number;
  windowMs?: number;
}

export class DecodeGate {
  private waiting = true;
  private errors: number[] = [];
  private readonly o: Required<GateOptions>;
  // frames not decoded because the chain was broken, and decoder restarts, for the stats
  skipped = 0;
  restarts = 0;

  constructor(o: GateOptions = {}) {
    this.o = { maxQueue: o.maxQueue ?? 8, maxErrors: o.maxErrors ?? 3, windowMs: o.windowMs ?? 10_000 };
  }

  // True while only a keyframe will be taken (at the start, and after every break)
  get waitingForKey(): boolean { return this.waiting; }

  admit(key: boolean, queue: number): GateAction {
    if (key) {
      this.waiting = false;
      if (queue > this.o.maxQueue) { this.restarts++; return 'restart'; }
      return 'decode';
    }
    if (this.waiting) { this.skipped++; return 'drop'; }
    if (queue > this.o.maxQueue) {
      // This frame is skipped, so the next ones would be predicted from a picture the decoder never made
      this.waiting = true;
      this.skipped++;
      return 'drop';
    }
    return 'decode';
  }

  // The decoder reported an error. True: start over (a new decoder at the next keyframe). False: it keeps failing, give up.
  failed(now: number): boolean {
    this.waiting = true;
    this.errors.push(now);
    this.errors = this.errors.filter(t => now - t <= this.o.windowMs);
    if (this.errors.length > this.o.maxErrors) return false;
    this.restarts++;
    return true;
  }
}
