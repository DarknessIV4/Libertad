// A link between two swarm nodes in one page that behaves like a bad line: delay, jitter, a rate limit and loss. No browser objects
// (the clock and the timer are given), so it runs in Node (test/sim-link.test.ts).
//
// Loss is modelled the way an unreliable data channel loses: a message is cut into packets of `fragment` bytes and one lost packet
// loses the whole message. A 16,000-byte piece is 14 packets, so 1% packet loss loses about 13% of the pieces. This is a model, not
// SCTP: it has no congestion control and does not reorder beyond what the jitter does.
import type { Link } from './swarm.ts';

export interface SimOptions {
  loss: number;        // 0 to 1, per packet
  delayMs: number;     // one way
  jitterMs: number;    // each message is delayed by up to this much more
  rateBps: number;     // 0: no limit
  fragment: number;    // bytes per packet, 0: a message is one packet
  rand: () => number;
  now: () => number;
  later: (fn: () => void, ms: number) => void;
}

export class SimLink implements Link {
  sent = 0; lost = 0; bytes = 0;
  private busyUntil = 0;
  private low: (() => void) | null = null;
  private closed = false;
  // Where what is sent arrives
  deliver: (b: Uint8Array) => void = () => {};

  readonly id: number;
  private o: SimOptions;
  constructor(id: number, o: SimOptions) { this.id = id; this.o = o; }

  // What is still waiting to be sent at the line's rate, as an RTCDataChannel's bufferedAmount would say
  buffered(): number {
    if (!this.o.rateBps) return 0;
    return Math.max(0, Math.round((this.busyUntil - this.o.now()) * this.o.rateBps / 8000));
  }

  onLow(cb: () => void): void { this.low = cb; }

  send(b: Uint8Array): void {
    if (this.closed) return;
    const o = this.o;
    const now = o.now();
    this.sent++; this.bytes += b.length;
    let leaves = now;
    if (o.rateBps) {
      this.busyUntil = Math.max(this.busyUntil, now) + b.length * 8000 / o.rateBps;
      leaves = this.busyUntil;
      // like bufferedamountlow: tell the sender when what waits has gone below 200 kB
      const wait = this.busyUntil - now - 200_000 * 8000 / o.rateBps;
      if (this.low && wait > 0) o.later(() => { if (!this.closed) this.low?.(); }, wait);
    }
    const packets = o.fragment > 0 ? Math.ceil(b.length / o.fragment) : 1;
    const survives = o.loss <= 0 || o.rand() >= 1 - Math.pow(1 - o.loss, packets);
    if (!survives) { this.lost++; return; }
    const at = leaves + o.delayMs + o.rand() * o.jitterMs;
    const copy = b.slice();
    o.later(() => { if (!this.closed) this.deliver(copy); }, Math.max(0, at - now));
  }

  close(): void { this.closed = true; }
}
