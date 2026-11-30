// Wire format of the native H.264 stream that an Android screen share sends over a WebRTC data channel (raw-video.ts).
// No imports and no browser objects, so it can be tested in Node (test/raw-frames.test.ts).
//
// The channel is ordered but gives up on a message instead of resending it (maxRetransmits 0), like RTP does: a late
// frame is worth nothing. A frame is cut into messages of at most PAYLOAD bytes, which arrive in order, so a hole is
// seen as soon as the next frame (or the next piece) shows up. After a hole the picture cannot continue until a
// keyframe: the viewer says so (KEYREQ) and the sender asks the encoder for one.
//
//   sender -> viewer  FRAME   [1][flags: bit0 = keyframe][id u32][piece u16][pieces u16][ms u32][data...]   (big endian)
//   viewer -> sender  KEYREQ  [2]
//   viewer -> sender  REPORT  [4][lost u16][got u16]    frames lost / frames completed in the last second

export const RAW_LABEL = 'lv-video';
export const T_FRAME = 1;
export const T_KEYREQ = 2;
export const T_REPORT = 4;
export const HEADER = 14;
// Small enough for every browser's data channel (older ones allow 16 KiB per message)
export const PAYLOAD = 16000;

export interface RawFrame {
  id: number;
  key: boolean;
  // milliseconds, the encoder's clock
  ts: number;
  data: Uint8Array;
}

export function splitFrame(id: number, key: boolean, ts: number, data: Uint8Array): Uint8Array[] {
  const pieces = Math.max(1, Math.ceil(data.length / PAYLOAD));
  const out: Uint8Array[] = [];
  for (let i = 0; i < pieces; i++) {
    const part = data.subarray(i * PAYLOAD, (i + 1) * PAYLOAD);
    const m = new Uint8Array(HEADER + part.length);
    const v = new DataView(m.buffer);
    v.setUint8(0, T_FRAME);
    v.setUint8(1, key ? 1 : 0);
    v.setUint32(2, id >>> 0);
    v.setUint16(6, i);
    v.setUint16(8, pieces);
    v.setUint32(10, ts >>> 0);
    m.set(part, HEADER);
    out.push(m);
  }
  return out;
}

export const keyRequest = (): Uint8Array => new Uint8Array([T_KEYREQ]);

export function report(lost: number, got: number): Uint8Array {
  const m = new Uint8Array(5);
  const v = new DataView(m.buffer);
  v.setUint8(0, T_REPORT);
  v.setUint16(1, Math.min(65535, lost));
  v.setUint16(3, Math.min(65535, got));
  return m;
}

export function parseReport(m: Uint8Array): { lost: number; got: number } | null {
  if (m.length < 5 || m[0] !== T_REPORT) return null;
  const v = new DataView(m.buffer, m.byteOffset, m.byteLength);
  return { lost: v.getUint16(1), got: v.getUint16(3) };
}

// Frame ids count up and wrap at 2^32
const after = (a: number, b: number): boolean => a !== b && ((a - b) >>> 0) < 0x80000000;

// Puts the pieces back together on the viewer's side and says when the picture cannot go on without a keyframe.
export class FrameAssembler {
  // The next frame handed out must be a keyframe: at the start, and after anything was lost
  needKey = true;
  // Frames known lost, and frames completed, since the counters were last read
  lost = 0;
  completed = 0;
  private cur: { id: number; key: boolean; ts: number; count: number; parts: Uint8Array[]; got: number } | null = null;
  // The newest frame accounted for, whole or lost: anything not newer than it is ignored
  private last: number | null = null;

  // A frame that cannot be completed: it and the whole frames missing before it are counted once, and the picture waits for a keyframe
  private drop(id: number): void {
    this.lost += (this.last === null ? 0 : (id - this.last - 1) >>> 0) + 1;
    this.last = id;
    this.needKey = true;
    this.cur = null;
  }

  // frame: a whole frame that the decoder can take. wantKey: ask the sender for a keyframe now.
  push(msg: Uint8Array): { frame: RawFrame | null; wantKey: boolean } {
    const none = { frame: null, wantKey: false };
    if (msg.length < HEADER || msg[0] !== T_FRAME) return none;
    const v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    const key = (v.getUint8(1) & 1) === 1;
    const id = v.getUint32(2);
    const index = v.getUint16(6);
    const count = v.getUint16(8);
    const ts = v.getUint32(10);
    if (count === 0 || index >= count) return none;
    if (this.last !== null && !after(id, this.last)) return none; // a frame we already passed
    let wantKey = false;
    if (this.cur && this.cur.id !== id) {
      // The frame before never finished
      if (!after(id, this.cur.id)) return none;
      this.drop(this.cur.id);
      wantKey = true;
    }
    if (!this.cur) {
      if (index !== 0) {
        // The start of this frame was lost
        this.drop(id);
        return { frame: null, wantKey: true };
      }
      this.cur = { id, key, ts, count, parts: [], got: 0 };
    }
    const cur = this.cur;
    if (index !== cur.got || count !== cur.count) {
      // A piece in the middle is missing
      this.drop(id);
      return { frame: null, wantKey: true };
    }
    cur.parts.push(msg.subarray(HEADER));
    cur.got++;
    if (cur.got < cur.count) return { frame: null, wantKey };
    this.cur = null;
    if (this.last !== null && id !== ((this.last + 1) >>> 0)) {
      // Whole frames went missing between
      this.lost += (id - this.last - 1) >>> 0;
      this.needKey = true;
    }
    this.last = id;
    this.completed++;
    if (key) this.needKey = false;
    if (this.needKey) return { frame: null, wantKey: true };
    const size = cur.parts.reduce((n, p) => n + p.length, 0);
    const data = new Uint8Array(size);
    let at = 0;
    for (const p of cur.parts) { data.set(p, at); at += p.length; }
    return { frame: { id, key, ts, data }, wantKey };
  }
}
