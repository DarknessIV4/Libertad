// Which encoder the swarm's hub uses. No browser objects, so it runs in Node (test/codec-pick.test.ts): what is asked of the browser
// (is there a hardware encoder for this codec, how long does a frame take) is passed in as `find`.
//
// The hub used to take the first codec of the list that could encode at all. A computer with a hardware H.264 encoder and only a
// software AV1 one, asked for AV1 first, therefore ended up encoding 1440p AV1 on the processor. The rule now is:
//   1. A codec that a graphics-card encoder can do, the first of the list that has one (as long as it keeps up).
//   2. Otherwise the processor: the first codec of the list whose measured speed keeps up with the frame rate, and when none does,
//      the fastest one. The list is the person's wish (AV1 first when it is turned on) and the viewers' ability, so the order
//      decides whenever the codecs are equal.
import type { Encoding } from './swarm-caps.ts';

export type Where = 'hardware' | 'software';

// What the browser found out about one working encoder; `ms` is the time it took for a frame (NaN when it was not measured)
export interface Found { ms: number }

export interface Choice<T extends Found> { enc: Encoding; hw: boolean; found: T; why: string }

// The time a frame may take. A graphics-card encoder is not the processor's, so it only has to keep up with the frame rate; the
// processor also runs the page, the capture and the game that is being shared, so an encoder there may use 60% of the interval.
export const budgetMs = (fps: number, hw: boolean): number => 1000 / Math.max(1, fps) * (hw ? 1 : 0.6);

// An encoder whose speed was not measured is given the benefit of the doubt
export const keepsUp = (ms: number, fps: number, hw: boolean): boolean => !(ms > budgetMs(fps, hw));

const name = (e: Encoding): string => (e === 'h264' ? 'H.264' : e.toUpperCase());
const speed = (ms: number): string => (Number.isFinite(ms) ? `${Math.round(ms * 10) / 10} ms a frame` : 'speed not measured');
const list = (es: Encoding[]): string => es.map(name).join(' and ');

export async function pickCodec<T extends Found>(order: Encoding[], fps: number, find: (enc: Encoding, where: Where) => Promise<T | null>): Promise<Choice<T> | null> {
  const noHardware: Encoding[] = [];
  const tooSlow: string[] = [];
  for (const enc of order) {
    const found = await find(enc, 'hardware');
    if (!found) { noHardware.push(enc); continue; }
    if (keepsUp(found.ms, fps, true)) {
      const skipped = noHardware.length ? `; ${list(noHardware)} has no hardware encoder here` : '';
      return { enc, hw: true, found, why: `${name(enc)} on the graphics card, ${speed(found.ms)}${skipped}` };
    }
    tooSlow.push(`${name(enc)} on the graphics card took ${speed(found.ms)}`);
  }
  let best: { enc: Encoding; found: T } | null = null;
  const slow: { enc: Encoding; ms: number }[] = [];
  for (const enc of order) {
    const found = await find(enc, 'software');
    if (!found) continue;
    if (keepsUp(found.ms, fps, false)) { best = { enc, found }; break; }
    // Not fast enough: kept only until a codec that keeps up is found, and otherwise the fastest of the slow ones is used
    slow.push({ enc, ms: found.ms });
    if (!best || found.ms < best.found.ms) best = { enc, found };
  }
  if (!best) return null;
  const notes = [
    `${name(best.enc)} on the processor, ${speed(best.found.ms)}`,
    ...(noHardware.length ? [`no hardware encoder for ${list(noHardware)}`] : []),
    ...tooSlow,
    ...slow.filter(x => x.enc !== best!.enc).map(x => `${name(x.enc)} on the processor took ${speed(x.ms)}, too slow`)
  ];
  return { enc: best.enc, hw: false, found: best.found, why: notes.join('; ') };
}
