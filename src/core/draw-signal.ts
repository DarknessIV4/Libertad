// Draw Together over Mumble plugin data (group calls carry the same). The sketch is a list of operations, not pictures, so a stroke
// is a few hundred bytes. The host decides the order; everyone replays the list.
export const DRAW_DATA_ID = 'libertad.draw';
export const DRAW = { on: 1, off: 2, join: 3, leave: 4, sync: 5, op: 6, undo: 7, layers: 8, live: 9 } as const;
export type DrawType = typeof DRAW[keyof typeof DRAW];
export const DRAW_MAX_POINTS = 2500;

export interface DrawLayer { id: number; name: string; visible: boolean }
export interface DrawOp {
  id: string; layer: number;
  t: 'pencil' | 'brush' | 'erase' | 'line' | 'shape' | 'poly' | 'fill' | 'clear';
  c: string; s: number; o: number;       // color, size, opacity 0..100
  p: number[];                           // x, y, x, y, ...
  br?: string; sh?: string; eq?: boolean; sym?: string; sc?: number[];
}

export function validOp(x: any): x is DrawOp {
  return !!x && typeof x.id === 'string' && x.id.length < 40 && Number.isInteger(x.layer)
    && ['pencil', 'brush', 'erase', 'line', 'shape', 'poly', 'fill', 'clear'].includes(x.t)
    && /^#[0-9a-f]{6}$/i.test(x.c) && x.s > 0 && x.s <= 500 && x.o >= 0 && x.o <= 100
    && Array.isArray(x.p) && x.p.length <= DRAW_MAX_POINTS * 2 && x.p.every(Number.isFinite)
    && (x.sc === undefined || (Array.isArray(x.sc) && x.sc.every(Number.isFinite)));
}

// Puts an operation at the end of the list. True when that changed the order of what was already there.
export function placeOp(log: DrawOp[], op: DrawOp): boolean {
  const i = log.findIndex(o => o.id === op.id);
  if (i < 0) { log.push(op); return false; }
  if (i === log.length - 1) return false;
  log.splice(i, 1);
  log.push(op);
  return true;
}

// A long stroke keeps every n-th point, and its last
export function thin(p: number[]): number[] {
  const n = p.length / 2;
  if (n <= DRAW_MAX_POINTS) return p;
  const step = Math.ceil(n / (DRAW_MAX_POINTS - 1)), out: number[] = [];
  for (let i = 0; i < n - 1; i += step) out.push(p[i * 2]!, p[i * 2 + 1]!);
  out.push(p[p.length - 2]!, p[p.length - 1]!);
  return out;
}

// One change to the layers (the first in the list is the bottom one). Sent as a change, not as the whole list, so that two
// people changing the layers at once both get what they did. Applying a change twice does nothing more.
export type LayerChange = { k: string } & (
  | { a: 'add'; id: number; after: number }        // above the layer `after`
  | { a: 'remove'; id: number }
  | { a: 'move'; id: number; to: number }
  | { a: 'show'; id: number; visible: boolean });
export const MAX_LAYERS = 64;

export function validChange(x: any): x is LayerChange {
  if (!x || typeof x.k !== 'string' || x.k.length > 40 || !Number.isInteger(x.id)) return false;
  return x.a === 'remove' || (x.a === 'add' && Number.isInteger(x.after)) || (x.a === 'move' && Number.isInteger(x.to)) || (x.a === 'show' && typeof x.visible === 'boolean');
}

export function applyLayer(layers: DrawLayer[], c: LayerChange): DrawLayer[] {
  const i = layers.findIndex(l => l.id === c.id), next = [...layers];
  if (c.a === 'add') {
    if (i >= 0 || next.length >= MAX_LAYERS) return layers;
    const n = 1 + Math.max(0, ...layers.map(l => Number(/\d+$/.exec(l.name)?.[0] ?? 0)));
    const at = layers.findIndex(l => l.id === c.after);
    next.splice(at < 0 ? next.length : at + 1, 0, { id: c.id, name: `Layer ${n}`, visible: true });
  } else if (i < 0) return layers;
  else if (c.a === 'remove') { if (next.length === 1) return layers; next.splice(i, 1); }
  else if (c.a === 'move') { const [l] = next.splice(i, 1); next.splice(Math.max(0, Math.min(next.length, c.to)), 0, l!); }
  else next[i] = { ...next[i]!, visible: c.visible };
  return next;
}

// A stroke while it is being drawn: the operation so far, its points starting at point `from`. No points: it was given up.
export type LiveStroke = DrawOp & { from: number };
export const validLive = (x: any): x is LiveStroke => validOp(x) && Number.isInteger((x as any).from) && (x as any).from >= 0;

// The stroke with a piece added. A piece that never came leaves a straight jump, until the finished stroke replaces it all.
export function mergeLive(had: DrawOp | undefined, piece: LiveStroke): DrawOp {
  const { from, ...op } = piece;
  return { ...op, p: [...(had?.p.slice(0, from * 2) ?? []), ...op.p].slice(0, DRAW_MAX_POINTS * 2) };
}
