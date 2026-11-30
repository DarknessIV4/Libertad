import qrcode from 'qrcode-generator';

// A QR code as rows of dark/light modules. Error correction M: a screen shown to a phone camera needs little, and a lower level
// keeps the code (a private key is a lot of data) as coarse, and so as easy to read, as it can be.
export function qrMatrix(text: string): boolean[][] {
  const q = qrcode(0, 'M');
  q.addData(text, 'Byte');
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}

// Draws it black on white with the four-module quiet zone scanners need, whatever the theme is. `px` is the size of the
// picture; modules are whole pixels (a blurred edge makes a dense code unreadable).
export function drawQr(canvas: HTMLCanvasElement, text: string, px: number): void {
  const m = qrMatrix(text);
  const quiet = 4;
  const cell = Math.max(2, Math.floor(px / (m.length + quiet * 2)));
  const size = cell * (m.length + quiet * 2);
  const dpr = Math.max(1, Math.floor(globalThis.devicePixelRatio || 1));
  canvas.width = size * dpr;
  canvas.height = size * dpr;
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#000';
  const c = cell * dpr;
  for (let r = 0; r < m.length; r++) for (let k = 0; k < m.length; k++) if (m[r][k]) g.fillRect((k + quiet) * c, (r + quiet) * c, c, c);
}

// ─── Parts ─────────────────────────────────────────────────────────────────
// An identity is about 1,400 characters: one code for it is 140 modules wide, which a phone camera pointed at a screen can not
// read reliably. So it is shown as a few small codes in turn (about 70 modules wide), each carrying a numbered piece, and the
// phone collects the pieces in any order. A piece reads: LBTD:<id of this showing>:<number>/<count>:<data>
const PART = /^LBTD:([0-9a-z]{4}):(\d{1,2})\/(\d{1,2}):([\x21-\x7e]+)$/;

export function splitParts(text: string, size = 380): string[] {
  const count = Math.max(1, Math.ceil(text.length / size));
  const per = Math.ceil(text.length / count);
  const id = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return Array.from({ length: count }, (_, i) => `LBTD:${id}:${i + 1}/${count}:${text.slice(i * per, (i + 1) * per)}`);
}

// Collects pieces until the whole text is there. add() returns the text once complete, else null; `have`/`total` say how far it is.
export class PartCollector {
  private id = '';
  private parts = new Map<number, string>();
  total = 0;
  get have(): number { return this.parts.size; }

  add(piece: string): string | null {
    const m = PART.exec(piece);
    if (!m) return null;
    const [, id, i, n, data] = m;
    const index = Number(i), count = Number(n);
    if (index < 1 || index > count || count > 40) return null;
    // Another code (or the same one shown again, with a new id) starts over
    if (id !== this.id || count !== this.total) { this.id = id; this.total = count; this.parts.clear(); }
    this.parts.set(index, data);
    if (this.parts.size < count) return null;
    return Array.from({ length: count }, (_, k) => this.parts.get(k + 1)).join('');
  }
}

// ─── The WebRTC code ───────────────────────────────────────────────────────────
// With "Create and connect WebRTC to share additional data" on, the desktop shows one more code after the identity's own: the
// meeting point the phone sets the WebRTC connection up through (see lib/pair.ts). It reads LBTW:<key>:<token> and is small enough
// for one code. After the key and the token it can carry the computer's address on the local network (:<port>:<ip>,<ip>), which the
// phone tries first. The phone only looks for it once the identity is complete.
const PAIR_TEXT = /^LBTW:([0-9a-f]{64}:[0-9a-f]{32}(?::\d{1,5}:(?:\d{1,3}\.){3}\d{1,3}(?:,(?:\d{1,3}\.){3}\d{1,3}){0,3})?)$/;
export const pairCodeText = (code: string): string => `LBTW:${code}`;
export const parsePairCode = (text: string): string | null => PAIR_TEXT.exec(text.trim())?.[1] ?? null;
