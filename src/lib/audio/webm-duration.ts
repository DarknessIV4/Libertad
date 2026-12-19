// No imports and no browser objects (test/webm-duration.test.ts).
// A recording made by MediaRecorder is written as it goes, so its header says nothing about how long it is: a player then shows 0:00 and a
// bar that grows while the sound plays. Here the length is written into the header (the Duration of the Segment's Info), so the file
// shows its true length at once. A file that is not laid out as expected is left as it is (null): the player then finds the length itself.

const ID_SEGMENT = 0x18538067, ID_INFO = 0x1549a966, ID_SEEKHEAD = 0x114d9b74, ID_CLUSTER = 0x1f43b675, ID_DURATION = 0x4489, ID_SCALE = 0x2ad7b1;

function readId(b: Uint8Array, p: number): { id: number; len: number } | null {
  const f = b[p];
  if (f === undefined || f === 0) return null;
  const len = Math.clz32(f) - 23;   // 1 to 4 bytes: the number of leading zeros of the first byte, plus one
  if (len > 4 || p + len > b.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
  return { id, len };
}

// A size is 1 to 8 bytes with a marker bit; all ones means "unknown" (the size of a file that is written as it goes)
function readSize(b: Uint8Array, p: number): { size: number; len: number; unknown: boolean } | null {
  const f = b[p];
  if (f === undefined || f === 0) return null;
  const len = Math.clz32(f) - 23;
  if (p + len > b.length) return null;
  let v = f & (0xff >> len), ones = v === (0xff >> len);
  for (let i = 1; i < len; i++) { v = v * 256 + b[p + i]; if (b[p + i] !== 0xff) ones = false; }
  return { size: v, len, unknown: ones };
}

function writeSize(size: number, atLeast: number): Uint8Array {
  let len = atLeast;
  while (len < 8 && size >= 2 ** (7 * len) - 1) len++;
  const out = new Uint8Array(len);
  let v = size;
  for (let i = len - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

export function setWebmDuration(bytes: Uint8Array, ms: number): Uint8Array | null {
  if (!(ms > 0) || !Number.isFinite(ms)) return null;
  let p = 0;
  // The EBML header, then the Segment
  const head = readId(bytes, p);
  if (!head || head.id !== 0x1a45dfa3) return null;
  p += head.len;
  const hs = readSize(bytes, p);
  if (!hs || hs.unknown) return null;
  p += hs.len + hs.size;
  const seg = readId(bytes, p);
  if (!seg || seg.id !== ID_SEGMENT) return null;
  p += seg.len;
  const ss = readSize(bytes, p);
  if (!ss) return null;
  p += ss.len;
  const segEnd = ss.unknown ? bytes.length : Math.min(bytes.length, p + ss.size);
  // The Segment's children up to the first Cluster: the Info is among them. A SeekHead holds positions that would move, so such a file is left alone.
  while (p < segEnd) {
    const id = readId(bytes, p);
    if (!id) return null;
    const sz = readSize(bytes, p + id.len);
    if (!sz || sz.unknown) return null;
    const start = p + id.len + sz.len;
    const end = start + sz.size;
    if (end > bytes.length) return null;
    if (id.id === ID_SEEKHEAD || id.id === ID_CLUSTER) return null;
    if (id.id === ID_INFO) {
      if (!ss.unknown) return null;   // a Segment of known size would have to grow as well
      // The Info's children: the time unit, and a Duration that may be there already
      let scale = 1_000_000, q = start, at = -1, dsize = 0;
      while (q < end) {
        const cid = readId(bytes, q);
        const csz = cid && readSize(bytes, q + cid.len);
        if (!cid || !csz || csz.unknown) return null;
        const cs = q + cid.len + csz.len;
        if (cid.id === ID_SCALE) { scale = 0; for (let i = 0; i < csz.size; i++) scale = scale * 256 + bytes[cs + i]; }
        if (cid.id === ID_DURATION) { at = cs; dsize = csz.size; }
        q = cs + csz.size;
      }
      if (!scale) return null;
      const value = ms * 1_000_000 / scale;
      if (at >= 0 && (dsize === 4 || dsize === 8)) {
        const out = bytes.slice();
        const dv = new DataView(out.buffer);
        if (dsize === 8) dv.setFloat64(at, value); else dv.setFloat32(at, value);
        return out;
      }
      if (at >= 0) return null;
      const dur = new Uint8Array(11);
      dur[0] = 0x44; dur[1] = 0x89; dur[2] = 0x88;
      new DataView(dur.buffer).setFloat64(3, value);
      const size = writeSize(sz.size + dur.length, sz.len);
      const out = new Uint8Array(bytes.length - sz.len + size.length + dur.length);
      let o = 0;
      out.set(bytes.subarray(0, p + id.len), o); o += p + id.len;
      out.set(size, o); o += size.length;
      out.set(bytes.subarray(start, end), o); o += end - start;
      out.set(dur, o); o += dur.length;
      out.set(bytes.subarray(end), o);
      return out;
    }
    p = end;
  }
  return null;
}
