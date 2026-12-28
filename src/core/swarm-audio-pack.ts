// Sound in the swarm: Opus packets (20 ms each) are put together in small packs (swarm-audio.ts uses 2, 40 ms), and a pack is one swarm frame
// with FLAG_AUDIO. Pure code, no DOM (test/swarm-audio-pack.test.ts). Strict: anything off is null.
//
//   byte 0: version (1)   byte 1: channels (1 or 2)   bytes 2..5: sample rate   byte 6: packet count (1..10)
//   then per packet: u16 length (1..1500), the packet
export const AUDIO_VERSION = 1;
export const MAX_PACKETS = 10;
export const MAX_PACKET_BYTES = 1500;
const RATES = [8000, 12000, 16000, 24000, 48000];

export interface AudioPack { channels: number; sampleRate: number; packets: Uint8Array[] }

export function packAudio(p: AudioPack): Uint8Array | null {
  if (p.channels < 1 || p.channels > 2 || !RATES.includes(p.sampleRate) || !p.packets.length || p.packets.length > MAX_PACKETS) return null;
  let n = 7;
  for (const x of p.packets) { if (!x.length || x.length > MAX_PACKET_BYTES) return null; n += 2 + x.length; }
  const out = new Uint8Array(n);
  const v = new DataView(out.buffer);
  out[0] = AUDIO_VERSION; out[1] = p.channels; v.setUint32(2, p.sampleRate); out[6] = p.packets.length;
  let at = 7;
  for (const x of p.packets) { v.setUint16(at, x.length); out.set(x, at + 2); at += 2 + x.length; }
  return out;
}

export function unpackAudio(b: Uint8Array): AudioPack | null {
  if (b.length < 10 || b[0] !== AUDIO_VERSION) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const channels = b[1], sampleRate = v.getUint32(2), count = b[6];
  if (channels < 1 || channels > 2 || !RATES.includes(sampleRate) || count < 1 || count > MAX_PACKETS) return null;
  const packets: Uint8Array[] = [];
  let at = 7;
  for (let i = 0; i < count; i++) {
    if (at + 2 > b.length) return null;
    const len = v.getUint16(at);
    if (len < 1 || len > MAX_PACKET_BYTES || at + 2 + len > b.length) return null;
    packets.push(b.slice(at + 2, at + 2 + len));
    at += 2 + len;
  }
  return at === b.length ? { channels, sampleRate, packets } : null;
}
