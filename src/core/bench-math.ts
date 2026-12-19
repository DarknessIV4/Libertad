// The arithmetic behind Settings > Developer > Screen sharing and video > tests. No imports and no browser objects, so it runs in Node
// (test/bench-math.test.ts).

export interface Summary { n: number; avg: number; min: number; p50: number; p95: number; p99: number; max: number }
export const EMPTY_SUMMARY: Summary = { n: 0, avg: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 };

export const round = (v: number, digits = 1): number => { const k = 10 ** digits; return Math.round(v * k) / k; };

// Nearest-rank percentiles; values that are not numbers (a division by zero frames) are left out
export function summarize(xs: readonly number[], digits = 2): Summary {
  const a = xs.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return { ...EMPTY_SUMMARY };
  const at = (p: number) => a[Math.max(0, Math.ceil(p / 100 * a.length) - 1)];
  const sum = a.reduce((s, v) => s + v, 0);
  return { n: a.length, avg: round(sum / a.length, digits), min: round(a[0], digits), p50: round(at(50), digits), p95: round(at(95), digits), p99: round(at(99), digits), max: round(a[a.length - 1], digits) };
}

export const mean = (xs: readonly number[]): number => { const a = xs.filter(Number.isFinite); return a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0; };
export const median = (xs: readonly number[]): number => summarize(xs, 4).p50;

// ─── Latency from two brightness signals ───
// The sender knows what it shows (the pulsing panel of the screen test, or the frames of the player in the file test) and the viewer
// reads the same thing off the frames that arrived. Both are the average brightness of the picture over time. The delay is the shift of
// one against the other that makes them agree best (Pearson correlation), so no clock is shared and no marker has to be found in the
// picture: it works wherever on the screen the signal is, and it counts everything between what was shown and what was shown again
// (capture, encode, packets, jitter buffer, decode, drawing).
export interface Series { t: number[]; v: number[] } // t in ms, ascending

export interface Lag { ms: number; r: number; margin: number }

// Pearson r of rcv[from, to) against src shifted by `lag`, source values by linear interpolation. NaN when there is too little to compare.
function pearson(src: Series, rcv: Series, from: number, to: number, lag: number, minStd: number): number {
  const first = src.t[0], last = src.t[src.t.length - 1];
  let i = 0, n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let j = from; j < to; j++) {
    const t = rcv.t[j] - lag;
    if (t < first || t > last) continue;
    while (i < src.t.length - 2 && src.t[i + 1] < t) i++;
    const t0 = src.t[i], t1 = src.t[i + 1];
    const f = t1 > t0 ? Math.min(1, Math.max(0, (t - t0) / (t1 - t0))) : 0;
    const x = src.v[i] + (src.v[i + 1] - src.v[i]) * f, y = rcv.v[j];
    n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
  }
  if (n < 20) return NaN;
  const vx = sxx - sx * sx / n, vy = syy - sy * sy / n;
  // Flat signals (a still picture, a black one) agree with everything: the spread must be real, in brightness levels (0 to 255)
  if (Math.sqrt(vx / n) < minStd || Math.sqrt(vy / n) < minStd) return NaN;
  return (sxy - sx * sy / n) / Math.sqrt(vx * vy);
}

export interface LagOptions { minMs?: number; maxMs?: number; stepMs?: number; minStd?: number }

// The shift of `src` that best explains rcv[from, to). margin: how much better the best shift is than the best one far from it
// (a signal that repeats makes several shifts fit; a small margin means the answer is not certain).
export function bestLag(src: Series, rcv: Series, from: number, to: number, o: LagOptions = {}): Lag | null {
  const lo = o.minMs ?? 0, hi = o.maxMs ?? 1500, step = o.stepMs ?? 4, minStd = o.minStd ?? 1;
  if (src.t.length < 3 || to - from < 20) return null;
  const rs: number[] = [];
  for (let l = lo; l <= hi; l += step) rs.push(pearson(src, rcv, from, to, l, minStd));
  let k = -1;
  for (let i = 0; i < rs.length; i++) if (Number.isFinite(rs[i]) && (k < 0 || rs[i] > rs[k])) k = i;
  if (k < 0) return null;
  // The best fit away from the winner (more than 150 ms on either side)
  let other = -1;
  for (let i = 0; i < rs.length; i++) if (Math.abs(i - k) * step > 150 && Number.isFinite(rs[i]) && rs[i] > other) other = rs[i];
  // A parabola through the winner and its neighbours puts the answer between the steps
  let shift = 0;
  if (k > 0 && k < rs.length - 1 && Number.isFinite(rs[k - 1]) && Number.isFinite(rs[k + 1])) {
    const d = rs[k - 1] - 2 * rs[k] + rs[k + 1];
    if (d < 0) shift = Math.max(-0.5, Math.min(0.5, 0.5 * (rs[k - 1] - rs[k + 1]) / d)) * step;
  }
  return { ms: lo + k * step + shift, r: rs[k], margin: rs[k] - (other < -1 ? -1 : other) };
}

export interface LatencyResult {
  ms: Summary;       // over the windows that were certain
  r: number;         // average correlation of those windows
  windows: number;   // all windows tried
  accepted: number;  // windows with a clear answer
  series: { at: number; ms: number; r: number }[];
}

// The delay in windows of the viewer's samples, so that its changes over time show (a median alone hides a stream that sometimes lags)
export function latencyWindows(src: Series, rcv: Series, o: LagOptions & { windowMs?: number; hopMs?: number; minR?: number; minMargin?: number } = {}): LatencyResult | null {
  const win = o.windowMs ?? 8000, hop = o.hopMs ?? 4000, minR = o.minR ?? 0.7, minMargin = o.minMargin ?? 0.05;
  if (rcv.t.length < 20) return null;
  const t0 = rcv.t[0], t1 = rcv.t[rcv.t.length - 1];
  const found: { at: number; ms: number; r: number }[] = [];
  let windows = 0;
  // One window when the run is shorter than a window
  for (let start = t0; start === t0 || start + win <= t1 + 1; start += hop) {
    const end = Math.min(t1 + 1, start + win);
    let from = 0; while (from < rcv.t.length && rcv.t[from] < start) from++;
    let to = from; while (to < rcv.t.length && rcv.t[to] < end) to++;
    windows++;
    const lag = bestLag(src, rcv, from, to, o);
    if (lag && lag.r >= minR && lag.margin >= minMargin) found.push({ at: round((start - t0) / 1000, 1), ms: round(lag.ms, 1), r: round(lag.r, 3) });
    if (end >= t1) break;
  }
  if (!found.length) return null;
  return { ms: summarize(found.map(f => f.ms), 1), r: round(mean(found.map(f => f.r)), 3), windows, accepted: found.length, series: found };
}

// The brightness the screen test paints at time t (ms): three slow waves that never line up again within the search range, so one shift
// fits and the others do not. Slow and smooth on purpose (no flashing: at most 1.4 changes of direction per second, and a mild range).
export function pulseLevel(tMs: number): number {
  const s = tMs / 1000;
  const f = 0.5 + 0.20 * Math.sin(2 * Math.PI * s / 2.3) + 0.17 * Math.sin(2 * Math.PI * s / 1.1 + 1.3) + 0.12 * Math.sin(2 * Math.PI * s / 0.71 + 2.1);
  return Math.round(40 + 175 * Math.max(0, Math.min(1, f)));
}

// What the screen test needs of the numbers of one phase of the run, from the samples taken once a second
export interface FrameStats { fps: number; frameMs: Summary; janks: number }
export function frameStats(intervals: readonly number[], vsyncMs: number): FrameStats {
  const avg = intervals.length ? intervals.reduce((s, v) => s + v, 0) / intervals.length : 0;
  return { fps: avg ? round(1000 / avg, 1) : 0, frameMs: summarize(intervals), janks: vsyncMs ? intervals.filter(v => v > vsyncMs * 1.5).length : 0 };
}
