// The start, floor and ceiling of a video stream's bitrate, written into the video lines of the offer and the answer.
// No imports and no browser objects, so it runs in Node (test/sdp-rates.test.ts).
//
// A new connection starts guessing its capacity at about 300 kbit/s and climbs slowly from there, so a picture starts blurry and
// stutters for a long time. Chromium takes a start and a floor from the video codec lines of the description; the sharer's choice
// goes into the offer and the viewer repeats it in the answer, which is what the sending side reads.

export interface Rates { start: number; min: number; max: number } // kbit/s

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// The start: half the ceiling, between 1.5 and 8 Mbit/s. A start well above what the link takes is sent anyway for the first
// seconds, so it is lowered when the sender knows its uplink.
const START_LOW = 1500;
const START_HIGH = 8000;
// What the start may be at the lowest when the uplink is known to be small, and how much of the uplink it may use
const START_FLOOR_KNOWN = 800;
const UPLINK_SHARE = 0.6;

// The floor is a promise, not a hint: x-google-min-bitrate makes the sender keep sending at least that much, also when the link
// says it cannot take it, and then it queues and loses packets instead of giving up some quality. It used to be a eighth of the
// ceiling up to 2 Mbit/s, which is more than a weak connection has. It is now what a screen is still worth watching at, so the
// encoder is free to lower the frame rate or the sharpness below it.
const FLOOR_LOW = 300;
const FLOOR_HIGH = 800;

export const floorFor = (maxKbit: number): number => clamp(Math.round(maxKbit / 16), FLOOR_LOW, FLOOR_HIGH);

// `mbit` is the ceiling. `uplinkBps` is what the sender's uplink is known to carry (bit/s), null when it is not known.
export function ratesFor(mbit: number, uplinkBps: number | null = null): Rates {
  const max = Math.max(1, Math.round(mbit * 1000));
  const min = Math.min(floorFor(max), max);
  let start = clamp(Math.round(max / 2), START_LOW, START_HIGH);
  if (uplinkBps != null && Number.isFinite(uplinkBps) && uplinkBps > 0) {
    start = Math.min(start, Math.max(START_FLOOR_KNOWN, Math.round(uplinkBps * UPLINK_SHARE / 1000)));
  }
  return { start: clamp(start, min, max), min, max };
}

// What an offer asks for, read back (the answer repeats it). Null when the description has no such line.
export function ratesOf(sdp: string): Rates | null {
  const get = (k: string) => Number(new RegExp(`x-google-${k}-bitrate=(\\d+)`).exec(sdp)?.[1]);
  const start = get('start'), min = get('min'), max = get('max');
  return start && max ? { start, min: min || floorFor(max), max } : null;
}

export function tuneVideo(sdp: string, r: Rates): string {
  const extra = `x-google-start-bitrate=${r.start};x-google-min-bitrate=${r.min};x-google-max-bitrate=${r.max}`;
  const lines = sdp.split('\r\n');
  const out: string[] = [];
  let video = false;
  // The payload types of the real codecs of the video section (not retransmission or redundancy)
  const pts = new Set<string>();
  lines.forEach(l => {
    if (l.startsWith('m=')) video = l.startsWith('m=video');
    const m = video && /^a=rtpmap:(\d+) (VP8|VP9|H264|AV1|H265)\//.exec(l);
    if (m) pts.add(m[1]);
  });
  video = false;
  const done = new Set<string>();
  for (const l of lines) {
    if (l.startsWith('m=')) video = l.startsWith('m=video');
    const fmtp = video && /^a=fmtp:(\d+) /.exec(l);
    if (fmtp && pts.has(fmtp[1]) && !l.includes('x-google-start-bitrate')) { out.push(`${l};${extra}`); done.add(fmtp[1]); continue; }
    out.push(l);
    const rtp = video && /^a=rtpmap:(\d+) /.exec(l);
    // A codec without a parameter line gets one right after its name
    if (rtp && pts.has(rtp[1]) && !lines.some(x => x.startsWith(`a=fmtp:${rtp[1]} `))) out.push(`a=fmtp:${rtp[1]} ${extra}`);
  }
  return out.join('\r\n');
}
