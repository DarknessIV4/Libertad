/// <reference path="./worklet-env.d.ts" />
// Mixes decoded voice of all speakers. Each speaker has a queue that starts playing once its buffer target is
// queued (absorbs network jitter), and buffers again after running dry.
//
// What keeps it smooth:
//  - The target of each speaker adapts. It starts at the jitter setting; every time the speaker runs dry in the middle of
//    talking (the audio came late) it grows by 20 ms, up to 200 ms, and it shrinks again by 5 ms after 5 s without a gap. A
//    line that stalls now and then (a relay, Wi-Fi) gets the room it needs; a steady one stays at the setting.
//  - The target also follows the lateness of the arrivals themselves: how unevenly the chunks come (a relay, Wi-Fi, a line that
//    delivers in bursts) is measured all the time, and the target is raised before the speaker runs dry, so the first stall
//    does not have to be heard to make room for the next. (Raising by 20 ms for every gap alone took a gap for each 20 ms.)
//  - Running dry does not cut the sound with a step (heard as a click). The last 10 ms are played backwards and faded out,
//    which covers a short gap; playing again starts from silence with a short fade-in.
//  - Loud sound is limited with a curve that has no corner (a hard switch to tanh at +-1 made a crackle whenever speakers
//    added up past full scale, or somebody was turned up above 100%).

interface Speaker {
  chunks: Float32Array[];
  offset: number;      // read position in chunks[0]
  queued: number;      // samples waiting
  playing: boolean;
  gain: number;
  peak: number;
  fade: number;        // samples played since it started, for the fade-in
  target: number;      // samples to have queued before (re)starting
  calm: number;        // samples played since the last gap, for shrinking the target again
  dryAt: number;       // clock (samples) when it last ran dry in the middle of talking, or -1
  tail: Float32Array;  // the last samples played (a ring), for covering a gap
  tp: number;          // where the next one goes in the ring
  conceal: number;     // samples of cover still to play
  endAt: number;       // clock (samples) when the page said this speaker's transmission ended, or -1
  lastPush: number;    // clock (samples) when the last chunk arrived, or -1
  lastLen: number;     // samples in it
  jitter: number;      // smoothed lateness of arrivals (samples): how far apart chunks came compared with how long they play
}

const TAIL = 480;      // 10 ms at 48 kHz (the cover is the tail played backwards, faded out)
const KNEE = 0.85;     // the limiter leaves everything below this as it is

// Continuous at the knee, with a continuous slope, never reaching 1
export const limit = (v: number): number => {
  const a = v < 0 ? -v : v;
  if (a <= KNEE) return v;
  const y = KNEE + (1 - KNEE) * Math.tanh((a - KNEE) / (1 - KNEE));
  return v < 0 ? -y : y;
};

class PlaybackProcessor extends AudioWorkletProcessor {
  private speakers = new Map<number, Speaker>();
  private report = false;
  private base = Math.round(sampleRate * 0.06);
  private step = Math.round(sampleRate * 0.02);
  private shrink = Math.round(sampleRate * 0.005);
  private maxTarget = Math.round(sampleRate * 0.2);
  private pauseAt = Math.round(sampleRate * 0.5);
  private lateCap = Math.round(sampleRate * 0.08);
  private estCap = Math.round(sampleRate * 0.15);
  private maxQueue = Math.round(sampleRate * 0.4);
  // A gap this soon after running dry counts as the audio having come late (a speaker who stopped talking is not one)
  private lateWithin = Math.round(sampleRate * 0.15);
  private calmFor = Math.round(sampleRate * 5);
  private endWithin = Math.round(sampleRate * 0.5);
  private clock = 0;
  private gains = new Map<number, number>();
  private sinceReport = 0;
  // Playing starts (and resumes after running dry) from silence, not with a step: that step is heard as a tick
  private fadeIn = Math.round(sampleRate * 0.005);

  constructor() {
    super();
    this.port.onmessage = e => {
      const m = e.data;
      if (m.pcm) this.push(m.session, m.pcm);
      else if (m.gain !== undefined) {
        this.gains.set(m.session, m.gain);
        const s = this.speakers.get(m.session);
        if (s) s.gain = m.gain;
      } else if (m.jitterMs !== undefined) {
        this.base = Math.round(sampleRate * m.jitterMs / 1000);
        for (const s of this.speakers.values()) s.target = Math.min(this.maxTarget, Math.max(this.base, s.target));
      } else if (m.drop !== undefined) this.speakers.delete(m.drop);
      else if (m.end !== undefined) { const s = this.speakers.get(m.session); if (s) { s.endAt = this.clock; s.lastPush = -1; } }
      else if (m.clear) this.speakers.clear();
      else if (m.report !== undefined) this.report = !!m.report;
    };
  }

  private push(session: number, pcm: Float32Array) {
    let s = this.speakers.get(session);
    if (!s) {
      s = {
        chunks: [], offset: 0, queued: 0, playing: false, gain: this.gains.get(session) ?? 1, peak: 0, fade: 0,
        target: Math.min(this.maxTarget, this.base), calm: 0, dryAt: -1, tail: new Float32Array(TAIL), tp: 0, conceal: 0, endAt: -1, lastPush: -1, lastLen: 0, jitter: 0
      };
      this.speakers.set(session, s);
    }
    // It ran dry in the middle of talking and this is what comes next: the line was late, so wait a little longer from now on
    if (!s.playing && s.dryAt >= 0) {
      if (this.clock - s.dryAt < this.lateWithin) s.target = Math.min(this.maxTarget, s.target + this.step);
      s.dryAt = -1;
    }
    // How late this chunk is against the pace it should come at: the gap since the last one, less the time that one plays for
    // (A pause of half a second or more is somebody who stopped talking, not a line that is late; and one long stall must not
    // set the target to its limit for minutes, the target only shrinks slowly: what counts is capped.)
    const since = this.clock - s.lastPush;
    if (s.lastPush >= 0 && s.endAt < 0 && since < this.pauseAt) {
      const late = Math.min(this.lateCap, Math.abs(since - s.lastLen));
      // Quick to notice a burst, slow to forget it
      s.jitter += late > s.jitter ? (late - s.jitter) * 0.125 : (late - s.jitter) / 32;
      const want = Math.min(this.estCap, Math.round(this.base * 0.5 + s.jitter * 2.5));
      if (want > s.target) s.target = want;
    }
    s.lastPush = this.clock;
    s.lastLen = pcm.length;
    s.chunks.push(pcm);
    s.queued += pcm.length;
    // Too far behind (e.g. after a stall): drop the oldest audio to catch up
    const cap = Math.max(this.maxQueue, s.target + Math.round(sampleRate * 0.2));
    while (s.queued > cap && s.chunks.length > 1) {
      const c = s.chunks.shift()!;
      s.queued -= c.length - s.offset;
      s.offset = 0;
      // What follows does not continue what was playing: come in from silence
      s.fade = 0;
    }
    if (!s.playing && s.queued >= s.target) { s.playing = true; s.fade = 0; s.conceal = 0; }
  }

  // The cover for a gap: the last 10 ms backwards (it joins the sound that was playing without a step), fading to nothing
  private cover(s: Speaker, mix: Float32Array, from: number, n: number) {
    let i = from;
    while (i < n && s.conceal > 0) {
      const k = TAIL - s.conceal;                       // 0 at the start of the cover
      const at = (s.tp - 1 - k + TAIL * 2) % TAIL;
      mix[i++] += s.tail[at] * (s.conceal / TAIL);
      s.conceal--;
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const n = out[0].length;
    const mix = out[0];
    mix.fill(0);
    for (const s of this.speakers.values()) {
      if (!s.playing) { if (s.conceal > 0) this.cover(s, mix, 0, n); continue; }
      let i = 0;
      while (i < n && s.chunks.length) {
        const c = s.chunks[0];
        const take = Math.min(n - i, c.length - s.offset);
        for (let k = 0; k < take; k++) {
          const v = c[s.offset + k] * s.gain * (s.fade < this.fadeIn ? s.fade++ / this.fadeIn : 1);
          mix[i + k] += v;
          s.tail[s.tp] = v;
          s.tp = s.tp + 1 === TAIL ? 0 : s.tp + 1;
          const a = v < 0 ? -v : v;
          if (a > s.peak) s.peak = a;
        }
        i += take;
        s.offset += take;
        s.queued -= take;
        if (s.offset === c.length) { s.chunks.shift(); s.offset = 0; }
      }
      s.calm += i;
      if (s.calm >= this.calmFor && s.target > this.base) { s.target = Math.max(this.base, s.target - this.shrink); s.calm = 0; }
      if (!s.chunks.length) {
        // Ran dry: buffer again before resuming, and cover what is left of this block
        s.playing = false;
        // Dry because the speaker finished (the page said so a moment ago) is not the line being late
        const finished = s.endAt >= 0 && this.clock + i - s.endAt < this.endWithin;
        s.dryAt = finished ? -1 : this.clock + i;
        s.endAt = -1;
        s.calm = 0;
        s.conceal = TAIL;
        this.cover(s, mix, i, n);
      }
    }
    this.clock += n;
    // Limit so several loud speakers do not distort harshly
    for (let i = 0; i < n; i++) {
      const v = mix[i];
      if (v > KNEE || v < -KNEE) mix[i] = limit(v);
    }
    for (let ch = 1; ch < out.length; ch++) out[ch].set(mix);

    this.sinceReport += n;
    if (this.sinceReport >= sampleRate / 10) {
      // Per-speaker peaks are only sent when somebody asked for them (nothing does by default)
      if (this.report) {
        const levels: Record<number, number> = {};
        for (const [id, s] of this.speakers) { levels[id] = s.peak; s.peak = 0; }
        this.port.postMessage({ levels });
      }
      this.sinceReport = 0;
    }
    return true;
  }
}

registerProcessor('libertad-playback', PlaybackProcessor);
