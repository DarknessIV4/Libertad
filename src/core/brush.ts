// The brushes: MyPaint presets (brush-presets.ts) painted by the libmypaint port. The same points, size, color and seed give
// the same paint, so every computer replaying a shared sketch sees the same stroke.
import { BrushEngine, CompiledBrush, TiledSurface, TILE_SIZE, libMyPaintPigmentMixer as mixer, parseMyb, resolveBrush, tileKey } from '../vendor/mypaint-engine.js';
import { MYB } from './brush-presets.ts';

export const BRUSHES = [
  { id: 'round', label: 'Round' }, { id: 'calligraphy', label: 'Calligraphy' }, { id: 'marker', label: 'Marker' },
  { id: 'oil', label: 'Oil' }, { id: 'watercolor', label: 'Watercolor' }, { id: 'charcoal', label: 'Charcoal' }
] as const;
export type BrushId = typeof BRUSHES[number]['id'];

interface P { x: number; y: number }
const FIX = 32768;

export interface StrokeOptions { brush?: string; size: number; color: string; opacity: number; seed: string }

// One stroke (with its mirrors) painted onto a layer's canvas. The engine reads the layer too, which smudging brushes need.
export function brushStroke(ctx: CanvasRenderingContext2D, o: StrokeOptions) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const json = MYB[(o.brush ?? 'round') as BrushId] ?? MYB.round;
  const brush = new CompiledBrush(resolveBrush({
    brush: parseMyb(json).brush, color: [1, 3, 5].map(i => parseInt(o.color.slice(i, i + 2), 16) / 255),
    eraser: false, size: Math.max(1, o.size * 2), opacity: o.opacity / 100
  }));
  let seed = 7;
  for (const ch of o.seed) seed = (Math.imul(seed, 31) + ch.charCodeAt(0)) >>> 0;

  // The layer as the engine's tiles (premultiplied, 15 bit), read when first touched
  const tiles = new Map<unknown, Uint16Array>(), places = new Map<unknown, P>();
  const surface = new TiledSurface({
    get(key) {
      let t = tiles.get(key);
      const at = places.get(key);
      if (!t && at) {
        const d = ctx.getImageData(at.x, at.y, TILE_SIZE, TILE_SIZE).data;
        t = new Uint16Array(d.length);
        for (let i = 0; i < d.length; i += 4) {
          const a = d[i + 3]! / 255;
          for (let c = 0; c < 3; c++) t[i + c] = Math.round(d[i + c]! / 255 * a * FIX);
          t[i + 3] = Math.round(a * FIX);
        }
        tiles.set(key, t);
      }
      return t;
    }
  }, { mixer, bounds: { x: 0, y: 0, width: W, height: H }, clip: null, alphaLocked: false });
  for (let ty = 0; ty * TILE_SIZE < H; ty++) for (let tx = 0; tx * TILE_SIZE < W; tx++) places.set(tileKey(tx, ty), { x: tx * TILE_SIZE, y: ty * TILE_SIZE });

  const engines: { e: BrushEngine; last: P }[] = [];
  const flush = () => {
    for (const key of surface.takeDirty()) {
      const t = surface.readTile(key), at = places.get(key);
      if (!t || !at) continue;
      const img = ctx.createImageData(TILE_SIZE, TILE_SIZE);
      for (let i = 0; i < t.length; i += 4) {
        const a = t[i + 3]!;
        if (!a) continue;
        for (let c = 0; c < 3; c++) img.data[i + c] = Math.round(t[i + c]! / a * 255);
        img.data[i + 3] = Math.round(a / FIX * 255);
      }
      ctx.putImageData(img, at.x, at.y);
    }
  };
  return {
    flush,   // puts what was painted on the canvas; once for many points is enough
    // Where the pointer is now, one point for each mirror of the stroke
    to(points: P[]) {
      points.forEach((p, n) => {
        let s = engines[n];
        if (!s) {
          s = engines[n] = { e: new BrushEngine(brush, mixer, seed + n), last: p };
          s.e.strokeTo(surface, p.x, p.y, 0, 0, 0, 10, 1, 0, 0);         // the pen arrives
          s.e.strokeTo(surface, p.x + 0.5, p.y, 0.7, 0, 0, 0.02, 1, 0, 0);   // and touches: a click leaves a mark
          return;
        }
        // A mouse has no pressure or clock worth sharing: steady pressure, and time by distance
        const d = Math.hypot(p.x - s.last.x, p.y - s.last.y), steps = Math.max(1, Math.ceil(d / 16));
        for (let i = 1; i <= steps; i++) {
          s.e.strokeTo(surface, s.last.x + (p.x - s.last.x) * i / steps, s.last.y + (p.y - s.last.y) * i / steps, 0.7, 0, 0, Math.max(0.004, d / steps / 800), 1, 0, 0);
        }
        s.last = p;
      });
    }
  };
}
