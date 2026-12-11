// Who is writing in a group, as one device sees it. Pure: no clock of its own (the caller passes the time) and no network, so it is tested
// with made-up times. A person is counted from the moment they say they are writing until they say they stopped, send their message, drop out,
// or TTL milliseconds pass without them saying it again, whichever is first.
import { MAX_TYPERS, TYPING_REFRESH_MS, TYPING_TTL_MS } from './group-wire.ts';

export class TypingTracker {
  // key -> when the hint runs out; the Map keeps the order in which people started, which is the order they are named in
  private until = new Map<string, number>();
  private ttl: number;
  private max: number;
  constructor(ttl = TYPING_TTL_MS, max = MAX_TYPERS) { this.ttl = ttl; this.max = max; }

  // Returns whether the list of people writing changed
  set(key: string, on: boolean, now: number): boolean {
    if (!on) return this.until.delete(key);
    const had = this.until.has(key);
    if (!had && this.until.size >= this.max) return false;
    // Said again: the time runs from now, the place in the order stays
    this.until.set(key, now + this.ttl);
    return !had;
  }

  drop(key: string): boolean { return this.until.delete(key); }

  // Takes out those whose time has run out; whether anyone went
  expire(now: number): boolean {
    let changed = false;
    for (const [k, t] of this.until) if (t <= now) { this.until.delete(k); changed = true; }
    return changed;
  }

  keys(now: number): string[] { this.expire(now); return [...this.until.keys()]; }
  // When the next hint runs out (null: nobody is writing)
  nextExpiry(): number | null { let m: number | null = null; for (const t of this.until.values()) if (m === null || t < m) m = t; return m; }
  clear(): boolean { const had = this.until.size > 0; this.until.clear(); return had; }
  get size(): number { return this.until.size; }
}

// The writer's side: what to say, and when, as a person types. Says "writing" when they start and again every `refresh` ms while they go on,
// says "stopped" when the box is empty, the message is sent or they leave it. `send` is told only the changes and the refreshes.
export class TypingSender {
  private on = false;
  private last = 0;
  private send: (on: boolean) => void;
  private now: () => number;
  private refresh: number;
  constructor(send: (on: boolean) => void, now: () => number, refresh = TYPING_REFRESH_MS) { this.send = send; this.now = now; this.refresh = refresh; }

  // The box changed: hasText is whether there is anything in it
  input(hasText: boolean): void {
    if (!hasText) return this.stop();
    const t = this.now();
    if (this.on && t - this.last < this.refresh) return;
    this.on = true; this.last = t;
    this.send(true);
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    this.send(false);
  }

  get active(): boolean { return this.on; }
}
