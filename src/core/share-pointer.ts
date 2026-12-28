// A viewer pointing at something on a shared screen (Shift + right mouse button). The pure part: the message and the
// geometry. A position is a fraction of the shared picture (0..1 each way), so it means the same place at any size the
// viewer or the host shows it.
export interface PointerAt { x: number; y: number }

// The data channel of a viewer's own connection that carries it
export const POINT_LABEL = 'point';
// While the button is held still the position is said again this often, so a lost message or a viewer who vanished
// does not leave a pointer behind for good. The Mumble server route is slower (it drops plugin data above 4 a second).
export const POINT_BEAT_MS = 1000;
export const POINT_EXPIRE_MS = 3500;
export const POINT_CHANNEL_MS = 33;
export const POINT_SERVER_MS = 350;

export const encodePoint = (at: PointerAt | null): string =>
  at ? JSON.stringify([Math.round(at.x * 10000) / 10000, Math.round(at.y * 10000) / 10000]) : '[]';

// null: the pointer is gone. undefined: not a pointer message (ignored)
export function parsePoint(text: unknown): PointerAt | null | undefined {
  if (typeof text !== 'string' || text.length > 64) return undefined;
  let j: unknown;
  try { j = JSON.parse(text); } catch { return undefined; }
  if (!Array.isArray(j)) return undefined;
  if (!j.length) return null;
  const [x, y] = j;
  if (j.length !== 2 || typeof x !== 'number' || typeof y !== 'number' || !(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return undefined;
  return { x, y };
}

export interface Box { left: number; top: number; width: number; height: number }

// Where the picture itself is inside its element (object-fit: contain leaves bars around it)
export function pictureBox(el: Box, videoWidth: number, videoHeight: number): Box | null {
  if (!(el.width > 0 && el.height > 0 && videoWidth > 0 && videoHeight > 0)) return null;
  const k = Math.min(el.width / videoWidth, el.height / videoHeight);
  const width = videoWidth * k, height = videoHeight * k;
  return { left: el.left + (el.width - width) / 2, top: el.top + (el.height - height) / 2, width, height };
}

// The fraction of the picture under a point; null on the bars or outside
export function pointIn(box: Box, x: number, y: number): PointerAt | null {
  const fx = (x - box.left) / box.width, fy = (y - box.top) / box.height;
  return fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1 ? { x: fx, y: fy } : null;
}

export type Rgb = [number, number, number];

// Which display's probe square the captured picture shows, from how the middle of the picture changed between the two
// colours. The change keeps its direction however see-through, dimmed or blurred the compositor draws the square (what is
// behind it cancels out), where the colours themselves do not. null: none of them, or more than one
export function probedDisplay(before: Rgb, after: Rgb, marks: { display: number; from: Rgb; to: Rgb }[]): number | null {
  const d = before.map((v, i) => after[i] - v);
  const length = Math.hypot(...d);
  const fits = marks.filter(m => {
    const e = m.from.map((v, i) => m.to[i] - v), full = Math.hypot(...e);
    // At least an eighth of the full change, and the same way
    return full > 0 && length >= full / 8 && (d[0] * e[0] + d[1] * e[1] + d[2] * e[2]) / (length * full) > 0.93;
  });
  return fits.length === 1 ? fits[0].display : null;
}

// A display's size in real pixels, which is the size a capture of the whole of it has
export interface DisplaySize { id: number; width: number; height: number }

// The one display of the captured picture's size; 0: none, or more than one. A pixel or two is allowed for the rounding of
// a scaled display
export function displayBySize(width: number, height: number, displays: DisplaySize[]): number {
  const fits = displays.filter(d => Math.abs(d.width - width) <= 2 && Math.abs(d.height - height) <= 2);
  return fits.length === 1 ? fits[0].id : 0;
}
