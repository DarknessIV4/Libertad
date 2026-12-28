// The app's own automatic gain control. The browser's one is not used: it turns a voice down further and further during a
// long call (and can turn down the system's microphone volume), and only opening the microphone again brings it back.
// This one only ever raises a quiet voice: its gain is never below 1, and it follows how loud the voice is now, so a
// shout or a laugh holds the gain down for a few seconds and no longer.

const TARGET_DB = -20;       // dBFS, the speech level aimed for
const MAX_BOOST_DB = 18;
const SPEECH_DB = -50;       // quieter frames are not speech: they change nothing
const FOLLOW = 0.005;        // per 10 ms frame: the speech level is averaged over about 2 s
const UP_DB = 0.03;          // per frame (3 dB/s)
const DOWN_DB = 0.1;         // per frame (10 dB/s)
const CEILING = 0.95;

export class AutoLevel {
  private speechDb: number | null = null;
  private gainDb = 0;
  private last = 1;          // the gain at the end of the frame before

  reset(): void {
    this.speechDb = null;
    this.gainDb = 0;
    this.last = 1;
  }

  // Levels one 10 ms frame in place and returns its new RMS. inputGain is the person's input volume, already in the
  // frame: it is left out of the measurement, so turning the slider down is not undone here.
  process(frame: Float32Array, rms: number, inputGain: number): number {
    if (rms <= 0 || inputGain <= 0) return rms;
    const db = 20 * Math.log10(rms / inputGain);
    if (db > SPEECH_DB) {
      this.speechDb = this.speechDb === null ? db : this.speechDb + (db - this.speechDb) * FOLLOW;
      const wanted = Math.min(MAX_BOOST_DB, Math.max(0, TARGET_DB - this.speechDb));
      this.gainDb += Math.max(-DOWN_DB, Math.min(UP_DB, wanted - this.gainDb));
    }
    let peak = 0;
    for (const v of frame) peak = Math.max(peak, Math.abs(v));
    // The boost never pushes a peak past the ceiling, and holding it back never makes the frame quieter than it came
    const limit = peak > 0 ? Math.max(1, CEILING / peak) : Infinity;
    const to = 10 ** (this.gainDb / 20), from = this.last;
    let energy = 0;
    for (let i = 0; i < frame.length; i++) {
      frame[i] *= Math.min(limit, from + (to - from) * (i + 1) / frame.length);
      energy += frame[i] * frame[i];
    }
    this.last = to;
    return Math.sqrt(energy / frame.length);
  }
}
