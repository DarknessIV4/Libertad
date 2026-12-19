// The bitrate suggested next to the Bitrate limit slider of the Share dialog, from the Quality (picture height) and FPS sliders.
// No imports and no browser objects, so it runs in Node (test/share-bitrate.test.ts).
//
// A rule of thumb for screen content in a real-time H.264 / VP9 stream: about 0.08 bit per pixel per frame at 30 fps, and
// a higher frame rate needs more bits but not in proportion (frames are more alike), so the rate grows with fps^0.75.
//   1080p 30 fps -> 5.0 Mbit/s    1080p 60 fps -> 8.4    1440p 60 fps -> 14.9    2160p 60 fps -> 33.5
// It is a starting point, not a measurement: busy video needs more than a mostly still desktop.
const BITS_PER_PIXEL_AT_30 = 0.08;
const FPS_EXPONENT = 0.75;

// The exact figure in Mbit/s, for a 16:9 picture
export function suggestedBitrateExact(height: number, fps: number): number {
  const pixels = height * Math.round(height * 16 / 9);
  return pixels * 30 * BITS_PER_PIXEL_AT_30 * (fps / 30) ** FPS_EXPONENT / 1_000_000;
}

// The value of the slider that is closest to it (on a doubling scale, so 5 is nearer to 4 than to 8)
export function suggestedBitrate(height: number, fps: number, offered: number[]): number {
  const want = suggestedBitrateExact(height, fps);
  return offered.reduce((a, b) => Math.abs(Math.log(b / want)) < Math.abs(Math.log(a / want)) ? b : a);
}

// ─── "No limit" ───
// The Bitrate limit slider has one more step after the last number. It is stored as 0 in the settings, the same as the
// upload limit of Settings > Networking (0: unlimited). A number is still needed wherever the app does arithmetic with
// the bitrate, so a stream without a limit has two:
//  - `bitrate`: the ceiling put on the sender (maxBitrate and the x-google-max-bitrate of the offer). It is out of reach
//    of any connection, so only the connection and the encoder decide how much is used.
//  - `rate`: what the stream is expected to use, for the things that estimate (which codec the graphics card can do,
//    how many viewers the upload carries, the target of the swarm's encoder). That is the suggestion for the picture
//    size and frame rate, never the ceiling: dividing the upload by 200 Mbit/s would leave room for nobody.
export const NO_LIMIT = 0;
export const NO_LIMIT_CEILING_MBIT = 200;

export interface ResolvedBitrate { unlimited: boolean; bitrate: number; rate: number }

// `raw` is what the settings hold. Only the number 0 means no limit; anything else is forced onto the offered values
// (older or edited settings may hold others, and a missing or empty value must not switch the limit off).
export function resolveBitrate(raw: unknown, offered: number[], height: number, fps: number): ResolvedBitrate {
  if (typeof raw === 'number' && raw === NO_LIMIT) {
    return { unlimited: true, bitrate: NO_LIMIT_CEILING_MBIT, rate: suggestedBitrate(height, fps, offered) };
  }
  const v = Number(raw);
  const limit = offered.reduce((a, b) => Math.abs(b - v) < Math.abs(a - v) ? b : a);
  return { unlimited: false, bitrate: limit, rate: limit };
}
