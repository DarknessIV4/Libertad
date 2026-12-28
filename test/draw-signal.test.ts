import test from 'node:test';
import assert from 'node:assert/strict';
import { brushStroke, BRUSHES } from '../src/core/brush.ts';
import { mergeLive, applyLayer, type LayerChange, placeOp, thin, validOp, DRAW_MAX_POINTS, type DrawOp } from '../src/core/draw-signal.ts';

const op = (id: string): DrawOp => ({ id, layer: 1, t: 'pencil', c: '#000000', s: 4, o: 100, p: [1, 2] });

// Enough of a canvas for the brush engine
function canvas(W = 192, H = 128) {
  const data = new Uint8ClampedArray(W * H * 4);
  const blank = (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
  const rows = (x: number, y: number, w: number, f: (at: number, row: number) => void) => { for (let r = 0; r < 64 && y + r < H; r++) f(((y + r) * W + x) * 4, r * w * 4); };
  const ctx = {
    canvas: { width: W, height: H }, createImageData: blank,
    getImageData(x: number, y: number, w: number, h: number) { const img = blank(w, h); rows(x, y, w, (at, row) => img.data.set(data.subarray(at, at + Math.min(w, W - x) * 4), row)); return img; },
    putImageData(img: { data: Uint8ClampedArray; width: number }, x: number, y: number) { rows(x, y, img.width, (at, row) => data.set(img.data.subarray(row, row + Math.min(img.width, W - x) * 4), at)); }
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, painted: (x: number) => Array.from({ length: H }, (_, y) => data[(y * W + x) * 4 + 3]!).some(a => a > 0), data };
}

for (const { id } of BRUSHES) {
  test(`${id}: a slow drag paints all the way, and the same way twice`, () => {
    const run = () => {
      const c = canvas(), s = brushStroke(c.ctx, { brush: id, size: 8, color: '#2040c0', opacity: 100, seed: 'x' });
      for (let x = 20; x <= 160; x++) s.to([{ x, y: 64 }]);
      s.flush();
      return c;
    };
    const a = run();
    assert.ok([30, 60, 90, 120, 140].every(a.painted));
    assert.deepEqual(a.data, run().data);
  });
}

test('a stroke arrives in pieces, and a lost piece does not stop it', () => {
  const piece = (from: number, p: number[]) => ({ ...op('a'), from, p });
  let s = mergeLive(undefined, piece(0, [1, 1]));
  s = mergeLive(s, piece(1, [2, 2]));
  s = mergeLive(s, piece(1, [2, 2]));
  assert.deepEqual(s.p, [1, 1, 2, 2]);
  assert.deepEqual(mergeLive(s, piece(5, [6, 6])).p, [1, 1, 2, 2, 6, 6]);
});

test('the order the host sends wins', () => {
  const log: DrawOp[] = [];
  assert.equal(placeOp(log, op('a')), false);
  assert.equal(placeOp(log, op('b')), false);
  assert.equal(placeOp(log, op('b')), false);
  assert.equal(placeOp(log, op('a')), true);
  assert.deepEqual(log.map(o => o.id), ['b', 'a']);
});

test('long strokes are thinned and bad operations refused', () => {
  const p = thin(Array.from({ length: 20_000 }, (_, i) => i));
  assert.ok(p.length <= DRAW_MAX_POINTS * 2);
  assert.deepEqual(p.slice(-2), [19998, 19999]);
  assert.ok(validOp(op('a')));
  assert.ok(!validOp({ ...op('a'), c: 'red' }));
});

test('layer changes made at once are all kept, and repeating one changes nothing', () => {
  const start = [{ id: 1, name: 'Layer 1', visible: true }];
  const a: LayerChange = { k: 'a', a: 'add', id: 2, after: 1 }, b: LayerChange = { k: 'b', a: 'add', id: 3, after: 1 };
  const both = [a, b].reduce(applyLayer, start);
  assert.deepEqual(both.map(l => l.id).sort(), [1, 2, 3]);
  assert.equal(new Set(both.map(l => l.name)).size, 3);
  assert.deepEqual(applyLayer(both, a), both);
  assert.deepEqual(applyLayer(both, { k: 'm', a: 'move', id: 1, to: 2 }).map(l => l.id), [3, 2, 1]);
});
