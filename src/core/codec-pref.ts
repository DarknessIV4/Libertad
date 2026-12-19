// The video codec the person chose in the Share dialog (one setting, used by direct screen shares, Watch Together streams and the swarm).
// No imports from the browser, so it runs in Node (test/codec-pref.test.ts).
//   auto  what the app has always done: the graphics card's encoder first (AV1 first when the card has an AV1 encoder), else the
//         processor's best that keeps up
//   h264, av1, vp9, vp8  that codec first, on the graphics card or the processor, whichever this computer has. Viewers that cannot
//         decode it still get another codec (the offer keeps the others behind it; the swarm falls back to its next codec).
import type { Mime } from './codec-ladder.ts';
import type { Encoding } from './swarm-caps.ts';

export const CODEC_PREFS = ['auto', 'h264', 'av1', 'vp9', 'vp8'] as const;
export type CodecPref = typeof CODEC_PREFS[number];
export type ChosenCodec = Exclude<CodecPref, 'auto'>;

export const PREF_MIME: Record<ChosenCodec, Mime> = { h264: 'video/H264', av1: 'video/AV1', vp9: 'video/VP9', vp8: 'video/VP8' };
export const PREF_NAME: Record<CodecPref, string> = { auto: 'Automatic', h264: 'H.264', av1: 'AV1', vp9: 'VP9', vp8: 'VP8' };

// The setting as stored: '' (never chosen), a codec, or something broken. Older versions had a "Use AV1 when supported" checkbox
// (shareAv1): ticked is what Automatic does; unticked meant H.264 first.
export function cleanPref(codec: unknown, av1: unknown): CodecPref {
  if (typeof codec === 'string' && (CODEC_PREFS as readonly string[]).includes(codec)) return codec as CodecPref;
  return av1 === false ? 'h264' : 'auto';
}

// Whether AV1 may be picked on its own (Automatic when the graphics card has an AV1 encoder, or when it was asked for)
export const av1Allowed = (p: CodecPref): boolean => p === 'auto' || p === 'av1';

// The swarm's WebCodecs encoder and decoder carry AV1 and H.264 only. VP9 and VP8 are for direct streams: the swarm then keeps its own order.
export const swarmCarries = (p: CodecPref): boolean => p === 'auto' || p === 'av1' || p === 'h264';
export function swarmOrderFor(p: CodecPref): Encoding[] {
  return p === 'h264' ? ['h264', 'av1'] : ['av1', 'h264'];
}
