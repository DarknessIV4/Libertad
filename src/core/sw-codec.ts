// The codec of a direct screen share on a computer that has no video encoder in its graphics card. Without one WebRTC takes its
// default (VP8), which is the cheapest to encode and the heaviest on the wire. AV1 and VP9 give a better picture for the same
// bits, but only when this processor keeps up with them (a short trial on the machine says how long a frame takes) and only when
// the viewer can decode them without trouble (the viewer says which in its SHARE.watch caps). Both have to hold, for each viewer
// on its own: the choice is made for the connection to that viewer. No imports from the browser, so it runs in Node
// (test/sw-codec.test.ts).
import type { DecodeCodec } from './swarm-caps.ts';

export type SoftCodec = Extract<DecodeCodec, 'av1' | 'vp9'>;
// Better compression first
export const SOFT_ORDER: readonly SoftCodec[] = ['av1', 'vp9'];

export const MIME: Record<DecodeCodec, string> = { av1: 'video/AV1', vp9: 'video/VP9', h264: 'video/H264', vp8: 'video/VP8' };
export const LABEL: Record<DecodeCodec, string> = { av1: 'AV1', vp9: 'VP9', h264: 'H.264', vp8: 'VP8' };

// What a frame took in the trial, in milliseconds (NaN or missing: the codec did not encode, or the trial was not run)
export type Trial = { codec: SoftCodec; ms: number };

// The share of a frame's time the processor may spend encoding, per codec. The rest is for the game or the work that is being
// shown. AV1 is held to less than VP9 because it is the one that can run away when the picture gets busy (the trial picture is
// busier than a desktop but not than a game).
export const SHARE_OF_FRAME: Record<SoftCodec, number> = { av1: 0.45, vp9: 0.55 };

// How much of the machine's time a frame takes when `encodes` connections each encode it themselves
export const cost = (ms: number, encodes: number): number => ms * Math.max(1, encodes);

export function keepsUp(codec: SoftCodec, ms: number, fps: number, encodes: number): boolean {
  return Number.isFinite(ms) && ms > 0 && cost(ms, encodes) <= (1000 / Math.max(1, fps)) * SHARE_OF_FRAME[codec];
}

export interface Pick { codec: SoftCodec | null; why: string }

// The best codec that this processor keeps up with and this viewer decodes; null keeps the default order. `encodes` counts the
// connections that encode on their own, this one included. AV1 only when the person turned it on (Settings: AV1).
export function pickSoftware(o: { trials: readonly Trial[]; fps: number; encodes: number; viewer: readonly DecodeCodec[]; av1: boolean }): Pick {
  if (!o.viewer.length) return { codec: null, why: 'the viewer did not say what it decodes' };
  const why: string[] = [];
  for (const codec of SOFT_ORDER) {
    const name = LABEL[codec];
    if (codec === 'av1' && !o.av1) { why.push('AV1 is off in the settings'); continue; }
    if (!o.viewer.includes(codec)) { why.push(`${name} is not decoded smoothly by the viewer`); continue; }
    const t = o.trials.find(x => x.codec === codec);
    if (!t || !Number.isFinite(t.ms)) { why.push(`${name} did not encode here`); continue; }
    if (!keepsUp(codec, t.ms, o.fps, o.encodes)) { why.push(`${name} takes ${t.ms.toFixed(1)} ms a frame${o.encodes > 1 ? ` (x${o.encodes} viewers)` : ''}, too long for ${o.fps} fps`); continue; }
    return { codec, why: `${name} in software, ${t.ms.toFixed(1)} ms a frame${why.length ? `; ${why.join('; ')}` : ''}` };
  }
  return { codec: null, why: `VP8 (default): ${why.join('; ')}` };
}

// What a viewer says it can decode, from what the browser reports for a 1440p60 picture. Hardware decoding is always welcome.
// A software decoder is accepted only where the processor is likely to manage it: VP9 with 4 or more threads, AV1 with 8 or more
// (a laptop on 4 threads decoding AV1 at 1440p60 in software is what the choice must not do to a viewer). VP8 and H.264 are taken
// when the browser says they are smooth.
export interface DecodeInfo { supported: boolean; smooth: boolean; powerEfficient: boolean }
export function decodesWell(codec: DecodeCodec, info: DecodeInfo | null | undefined, threads: number): boolean {
  if (!info || !info.supported || !info.smooth) return false;
  if (info.powerEfficient) return true;
  if (codec === 'av1') return threads >= 8;
  if (codec === 'vp9') return threads >= 4;
  return true;
}
