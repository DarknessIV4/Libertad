// Draws one operation of a Draw Together sketch. The same code on every computer, so all see the same page.
import type { DrawLayer, DrawOp } from '../core/draw-signal.ts';
import { brushStroke } from '../core/brush.ts';

export interface Pt { x: number; y: number }
const SYM_N = 8;

export function copiesOf(p: Pt, sym: string, c: Pt): Pt[] {
  const out = [p];
  if (sym === 'mirror' || sym === 'quad') {
    out.push({ x: 2 * c.x - p.x, y: p.y });
    if (sym === 'quad') out.push({ x: p.x, y: 2 * c.y - p.y }, { x: 2 * c.x - p.x, y: 2 * c.y - p.y });
  } else if (sym === 'radial') {
    const dx = p.x - c.x, dy = p.y - c.y;
    for (let i = 1; i < SYM_N; i++) { const t = 2 * Math.PI * i / SYM_N, co = Math.cos(t), si = Math.sin(t); out.push({ x: c.x + dx * co - dy * si, y: c.y + dx * si + dy * co }); }
  }
  return out;
}

export function drawShape(c: CanvasRenderingContext2D, id: string, a: Pt, b: Pt, equal: boolean, size: number) {
  let x1 = b.x, y1 = b.y;
  if (equal) { const m = Math.max(Math.abs(x1 - a.x), Math.abs(y1 - a.y)); x1 = a.x + (x1 < a.x ? -m : m); y1 = a.y + (y1 < a.y ? -m : m); }
  const L = Math.min(a.x, x1), T = Math.min(a.y, y1), w = Math.abs(x1 - a.x), h = Math.abs(y1 - a.y);
  const r = Math.hypot(b.x - a.x, b.y - a.y), ang = Math.atan2(b.y - a.y, b.x - a.x);
  c.beginPath();
  switch (id) {
    case 'square': c.rect(L, T, w, h); break;
    case 'rounded': c.roundRect(L, T, w, h, Math.min(w, h) * 0.22); break;
    case 'ellipse': c.ellipse(L + w / 2, T + h / 2, Math.max(0.5, w / 2), Math.max(0.5, h / 2), 0, 0, Math.PI * 2); break;
    case 'circle': c.arc(a.x, a.y, Math.max(0.5, r), 0, Math.PI * 2); break;
    case 'hexagon':
      for (let i = 0; i < 6; i++) { const t = ang + i * Math.PI / 3, x = a.x + Math.cos(t) * r, y = a.y + Math.sin(t) * r; if (i) c.lineTo(x, y); else c.moveTo(x, y); }
      c.closePath(); break;
    case 'arrow': {
      const hl = Math.min(r * 0.5, Math.max(14, size * 3.5));
      c.moveTo(a.x, a.y); c.lineTo(b.x, b.y);
      for (const t of [ang + Math.PI - 0.52, ang + Math.PI + 0.52]) { c.moveTo(b.x, b.y); c.lineTo(b.x + Math.cos(t) * hl, b.y + Math.sin(t) * hl); }
      break;
    }
    case 'curve': c.moveTo(a.x, a.y); c.bezierCurveTo((a.x + b.x) / 2, a.y, (a.x + b.x) / 2, b.y, b.x, b.y); break;
    case 'bubble': {
      const cx = L + w / 2, cy = T + h / 2, rx = Math.max(0.5, w / 2), ry = Math.max(0.5, h / 2);
      const t1 = 105 * Math.PI / 180, t2 = 140 * Math.PI / 180;
      c.moveTo(cx + rx * Math.cos(t2), cy + ry * Math.sin(t2));
      c.ellipse(cx, cy, rx, ry, 0, t2, t1 + Math.PI * 2);
      c.lineTo(cx - rx * 0.85, cy + ry * 1.55);
      c.closePath(); break;
    }
    default: c.moveTo(a.x, a.y); c.lineTo(b.x, b.y);
  }
  c.stroke();
}

const rgbOf = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

const pen = (c: CanvasRenderingContext2D, color: string, size: number) => { c.lineCap = 'round'; c.lineJoin = 'round'; c.lineWidth = size; c.strokeStyle = c.fillStyle = color; };

// A freehand stroke (and its mirrors): curves through the middles of the points; the brush stamps along straight pieces
function freehand(c: CanvasRenderingContext2D, op: DrawOp, pts: Pt[]) {
  const sc = { x: op.sc?.[0] ?? 0, y: op.sc?.[1] ?? 0 };
  const tracks = pts.map(p => copiesOf(p, op.sym ?? 'off', sc));
  for (let m = 0; m < tracks[0].length; m++) {
    const line = tracks.map(t => t[m]);
    pen(c, op.c, op.s);
    c.beginPath(); c.arc(line[0].x, line[0].y, Math.max(0.5, op.s / 2), 0, Math.PI * 2); c.fill();
    c.beginPath(); c.moveTo(line[0].x, line[0].y);
    for (let i = 1; i < line.length; i++) c.quadraticCurveTo(line[i - 1].x, line[i - 1].y, (line[i - 1].x + line[i].x) / 2, (line[i - 1].y + line[i].y) / 2);
    c.lineTo(line[line.length - 1].x, line[line.length - 1].y);
    c.stroke();
  }
}

function region(src: Uint8ClampedArray, sx: number, sy: number, tol: number, W: number, H: number): Uint8Array {
  const o = (sy * W + sx) * 4, tr = src[o], tg = src[o + 1], tb = src[o + 2];
  const mask = new Uint8Array(W * H);
  const like = (i: number) => { const q = i * 4; return Math.abs(src[q] - tr) + Math.abs(src[q + 1] - tg) + Math.abs(src[q + 2] - tb) <= tol; };
  const stack = [sy * W + sx];
  while (stack.length) {
    const i = stack.pop()!, y = (i / W) | 0, x = i - y * W;
    if (mask[i] || !like(i)) continue;
    let l = x, r = x;
    while (l > 0 && !mask[y * W + l - 1] && like(y * W + l - 1)) l--;
    while (r < W - 1 && !mask[y * W + r + 1] && like(y * W + r + 1)) r++;
    for (let xx = l; xx <= r; xx++) mask[y * W + xx] = 1;
    for (const ny of [y - 1, y + 1]) {
      if (ny < 0 || ny >= H) continue;
      let run = false;
      for (let xx = l; xx <= r; xx++) {
        const j = ny * W + xx, ok = !mask[j] && like(j);
        if (ok && !run) { stack.push(j); run = true; } else if (!ok) run = false;
      }
    }
  }
  return mask;
}

// What is seen: the visible layers, in order, over the white page
export function flatten(layers: DrawLayer[], canvases: Map<number, HTMLCanvasElement>, W: number, H: number): ImageData {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d', { willReadFrequently: true })!;
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
  for (const l of layers) if (l.visible) { const cv = canvases.get(l.id); if (cv) x.drawImage(cv, 0, 0); }
  return x.getImageData(0, 0, W, H);
}

export interface Box { x: number; y: number; w: number; h: number }
// The part of the page an operation can change. Null: any of it.
export function boundsOf(op: DrawOp, W: number, H: number): Box | null {
  if (!['pencil', 'erase', 'line', 'poly', 'brush'].includes(op.t)) return null;
  // Textured brushes scatter paint well outside the line
  if (op.t === 'brush') return null;
  const sc = { x: op.sc?.[0] ?? 0, y: op.sc?.[1] ?? 0 }, m = op.s + 4;
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  for (let i = 0; i + 1 < op.p.length; i += 2) for (const q of copiesOf({ x: op.p[i], y: op.p[i + 1] }, op.sym ?? 'off', sc)) {
    x0 = Math.min(x0, q.x - m); y0 = Math.min(y0, q.y - m); x1 = Math.max(x1, q.x + m); y1 = Math.max(y1, q.y + m);
  }
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  return { x: x0, y: y0, w: Math.max(0, Math.min(W, Math.ceil(x1)) - x0), h: Math.max(0, Math.min(H, Math.ceil(y1)) - y0) };
}

export function renderOp(op: DrawOp, layers: DrawLayer[], canvases: Map<number, HTMLCanvasElement>, spare: HTMLCanvasElement) {
  const target = canvases.get(op.layer);
  if (!target) return;
  const W = target.width, H = target.height, ctx = target.getContext('2d', { willReadFrequently: true })!;
  const pts: Pt[] = [];
  for (let i = 0; i + 1 < op.p.length; i += 2) pts.push({ x: op.p[i], y: op.p[i + 1] });
  if (op.t === 'clear') { ctx.clearRect(0, 0, W, H); return; }
  if (!pts.length) return;
  if (op.t === 'fill') {
    const x = Math.floor(pts[0].x), y = Math.floor(pts[0].y);
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const mask = region(flatten(layers, canvases, W, H).data, x, y, 60, W, H);
    const img = ctx.getImageData(0, 0, W, H), rgb = rgbOf(op.c), a = Math.round(op.o / 100 * 255);
    // One pixel past the edge as well, so the soft rim of a line is covered
    const at = (i: number) => mask[i] === 1 || (i % W > 0 && mask[i - 1] === 1) || (i % W < W - 1 && mask[i + 1] === 1) || (i >= W && mask[i - W] === 1) || (i < W * (H - 1) && mask[i + W] === 1);
    for (let i = 0; i < W * H; i++) if (at(i)) { const q = i * 4; img.data[q] = rgb[0]; img.data[q + 1] = rgb[1]; img.data[q + 2] = rgb[2]; img.data[q + 3] = a; }
    ctx.putImageData(img, 0, 0);
    return;
  }
  if (op.t === 'brush') {
    const sc = { x: op.sc?.[0] ?? 0, y: op.sc?.[1] ?? 0 };
    const stroke = brushStroke(ctx, { brush: op.br, size: op.s, color: op.c, opacity: op.o, seed: op.id });
    for (const p of pts) stroke.to(copiesOf(p, op.sym ?? 'off', sc));
    return;
  }
  // The whole stroke on a spare canvas first, so it has one opacity
  if (spare.width !== W || spare.height !== H) { spare.width = W; spare.height = H; }
  const c = spare.getContext('2d')!;
  const box = boundsOf(op, W, H) ?? { x: 0, y: 0, w: W, h: H };
  if (!box.w || !box.h) return;
  c.clearRect(box.x, box.y, box.w, box.h);
  if (op.t === 'pencil' || op.t === 'erase') freehand(c, op, pts);
  else {
    pen(c, op.c, op.s);
    const a = pts[0], b = pts[pts.length - 1];
    if (op.t === 'shape') drawShape(c, op.sh ?? 'line', a, b, !!op.eq, op.s);
    else { c.beginPath(); c.moveTo(a.x, a.y); for (const q of pts.slice(1)) c.lineTo(q.x, q.y); c.stroke(); }
  }
  ctx.save();
  if (op.t === 'erase') ctx.globalCompositeOperation = 'destination-out';
  ctx.globalAlpha = op.o / 100;
  ctx.drawImage(spare, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
  ctx.restore();
}
