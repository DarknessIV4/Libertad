import { inflateRawSync } from 'node:zlib';

// The first SubRip or WebVTT file inside a zip (what Podnapisi hands out). Reads the central directory, so archives whose
// sizes sit after the data work too. Stored and deflated entries only, which is all subtitle sites use.
export function isZip(b: Uint8Array): boolean { return b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4; }

export function unzipSubtitle(bytes: Uint8Array, maxBytes = 3 * 1024 * 1024): Uint8Array | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  let best: { name: string; method: number; size: number; usize: number; local: number } | null = null;
  for (let n = 0; n < count && p + 46 <= bytes.length && dv.getUint32(p, true) === 0x02014b50; n++) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (/\.(srt|vtt)$/i.test(name) && usize <= maxBytes && (!best || /\.srt$/i.test(name) && !/\.srt$/i.test(best.name))) best = { name, method, size, usize, local };
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (!best || dv.getUint32(best.local, true) !== 0x04034b50) return null;
  const start = best.local + 30 + dv.getUint16(best.local + 26, true) + dv.getUint16(best.local + 28, true);
  const raw = bytes.subarray(start, start + best.size);
  if (best.method === 0) return raw;
  if (best.method === 8) return new Uint8Array(inflateRawSync(raw, { maxOutputLength: maxBytes }));
  return null;
}
