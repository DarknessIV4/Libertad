<script lang="ts">
  import { onMount, untrack, onDestroy } from 'svelte';
  import { clampSide } from '../lib/draw-size.ts';
  import { drawRoom } from '../lib/draw-room.svelte.ts';
  import { composePage, savePage, sendPage } from '../lib/draw-export.ts';
  import { boundsOf, copiesOf, drawShape, flatten as flat, renderOp } from '../lib/draw-render.ts';
  import { BRUSHES, brushStroke, type BrushId } from '../core/brush.ts';
  import { DRAW_MAX_POINTS, thin, type DrawOp } from '../core/draw-signal.ts';
  import { PALETTE, RECENT_MAX, addRecent, cleanRecent } from '../core/draw-colors.ts';

  // Draw Together: one white page to draw on, over the whole window, shared with everyone who joined it (draw-room.svelte.ts). The page has the size the host chose (width x height in pixels), so a point on it means the same place whatever the window
  // is; it opens scaled to fit the window. Ctrl + wheel zooms the view (the page itself keeps its size), and what lies outside the page is
  // black and cannot be drawn on. A wheel without Ctrl, the middle button, or Ctrl or Space + drag moves the view.
  //   - left: color picker, opacity and size, and under them the palette (the last colors used, then the common ones)
  //       - bottom: pencil, brush, line, shapes, rulers, erase, bucket, eyedrop      - bottom right: layers
  //   - shapes: a menu of shapes; one is chosen, then dragged out on the page (a polyline is clicked point by point: double-click or Enter ends it)
  //   - rulers: guides drawn over the page with handles to move them. With one on, a stroke of the pencil, brush or eraser takes its shape where
  //     it begins (parallel lines, circles around the centre, ...), and a symmetry ruler draws the mirrors of every stroke as well
  //   - every layer is a canvas of its own; a stroke is drawn on a spare canvas above the layer and put onto the layer when it ends, so the
  //     opacity is one for the whole stroke (a stroke crossing itself does not get darker)
  let { onclose, width = 1920, height = 1080 }: { onclose: () => void; width?: number; height?: number } = $props();

  // The size is the host's choice when the page opens and does not change while it is open
  const W = untrack(() => clampSide(width)), H = untrack(() => clampSide(height, 1080));
  const ZOOM_MAX = 32;   // the page's pixels at most this big on screen
  type Tool = 'pencil' | 'brush' | 'line' | 'shape' | 'erase' | 'bucket' | 'eyedrop';
  type ShapeId = 'line' | 'square' | 'circle' | 'hexagon' | 'arrow' | 'ellipse' | 'rounded' | 'curve' | 'polyline' | 'bubble';
  type RulerId = 'off' | 'line' | 'circle' | 'ellipse' | 'radial';
  type SymId = 'off' | 'mirror' | 'quad' | 'radial';
  type Layer = (typeof drawRoom.layers)[number];
  interface Pt { x: number; y: number }

  const TOOLS: { id: Tool; label: string; key: string; d: string }[] = [
    { id: 'pencil', label: 'Pencil', key: 'P', d: 'M4 20l1-4L16 5l3 3L8 19l-4 1zM14 7l3 3' },
    { id: 'brush', label: 'Brush', key: 'B', d: 'M19 4c-5 3-8 6-9 9l2 2c3-1 6-4 9-9l-2-2zM9.5 14.5C7 14.5 6 16 6 17.5c0 1-.8 2-2 2.5 3 .8 6-.2 6-3.2' },
    { id: 'line', label: 'Line', key: 'L', d: 'M5 19L19 5' },
    { id: 'erase', label: 'Erase', key: 'E', d: 'M3 15l9-9 8 8-6 6H8zM9 9l8 8M12 20h9' },
    { id: 'bucket', label: 'Bucket', key: 'G', d: 'M5 11l7-7 7 7-6.5 6.5a2 2 0 0 1-2.8 0L5 13.8zM5 11h14M20 15c1 1.5 1.5 2.5 1.5 3.3a1.5 1.5 0 0 1-3 0c0-.8.5-1.8 1.5-3.3z' },
    { id: 'eyedrop', label: 'Eyedropper', key: 'I', d: 'M20 4a2.5 2.5 0 0 0-3.5 0L13 7.5 11.5 6 10 7.5l1.5 1.5L5 15.5V19h3.5L15 12.5l1.5 1.5 1.5-1.5-1.5-1.5L20 7.5a2.5 2.5 0 0 0 0-3.5z' }
  ];

  const TOOLS_A = TOOLS.slice(0, 3), TOOLS_B = TOOLS.slice(3);   // the shape and ruler buttons sit between them
  const SHAPES: { id: ShapeId; label: string; d: string }[] = [
    { id: 'line', label: 'Line', d: 'M5 19L19 5' },
    { id: 'square', label: 'Square', d: 'M5 5h14v14H5z' },
    { id: 'circle', label: 'Circle', d: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z' },
    { id: 'hexagon', label: 'Hexagon', d: 'M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z' },
    { id: 'arrow', label: 'Arrow', d: 'M5 19L19 5M10 5h9v9' },
    { id: 'ellipse', label: 'Ellipse', d: 'M12 6c5 0 9 2.7 9 6s-4 6-9 6-9-2.7-9-6 4-6 9-6z' },
    { id: 'rounded', label: 'Rounded square', d: 'M8 4h8a4 4 0 0 1 4 4v8a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z' },
    { id: 'curve', label: 'Curve', d: 'M4 19c0-9 16-5 16-14' },
    { id: 'polyline', label: 'Polyline', d: 'M4 19l6-9 4 5 6-10' },
    { id: 'bubble', label: 'Speech bubble', d: 'M12 4c4.7 0 8 2.7 8 6.2s-3.3 6.3-8 6.3c-1 0-2-.1-2.8-.4L5 19l1-3.6C4.7 14.2 4 12.3 4 10.2 4 6.7 7.3 4 12 4z' }
  ];
  const RULERS: { id: Exclude<RulerId, 'off'>; label: string; d: string }[] = [
    { id: 'line', label: 'Line ruler', d: 'M4 17L17 4l3 3L7 20z' },
    { id: 'circle', label: 'Circle ruler', d: 'M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 9.5v5M9.5 12h5' },
    { id: 'ellipse', label: 'Ellipse ruler', d: 'M12 5c5 0 9 3 9 7s-4 7-9 7-9-3-9-7 4-7 9-7zM12 10v4M10 12h4' },
    { id: 'radial', label: 'Radial ruler', d: 'M12 12V3M12 12l6.4-6.4M12 12h9M12 12l6.4 6.4M12 12v9M12 12l-6.4 6.4M12 12H3M12 12L5.6 5.6' }
  ];
  const SYMS: { id: Exclude<SymId, 'off'>; label: string; d: string }[] = [
    { id: 'mirror', label: 'Mirror', d: 'M4 7l5 5-5 5zM20 7l-5 5 5 5zM12 3v18' },
    { id: 'quad', label: 'Four-way mirror', d: 'M12 3v18M3 12h18M6 6l4 4M18 6l-4 4M6 18l4-4M18 18l-4-4' },
    { id: 'radial', label: 'Radial symmetry', d: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4' }
  ];

  // ─── State ──────────────────────────────────────────────────────────────────
  let root = $state<HTMLDivElement>();
  let stage = $state<HTMLDivElement>();
  let live = $state<HTMLCanvasElement>();
  let hexEl = $state<HTMLInputElement>();
  const canvases = new Map<number, HTMLCanvasElement>();

  let tool = $state<Tool>('pencil');
  let before: Tool = 'pencil';
  let size = $state(8);
  let opacity = $state(100);
  let h = $state(220), s = $state(0.85), v = $state(0.85);
  let hexText = $state('');
  let layersOpen = $state(false);
  let notice = $state('');
  let dirty = $state(false);
  let armed = $state(false);
  let shape = $state<ShapeId | 'off'>('off');
  let menu = $state<'' | 'brush' | 'shape' | 'ruler'>('');
  let brush = $state<BrushId>('round');
  // The size at its real size on the page, beside the slider while the pointer (or the keyboard) is on it
  let sizeAt = $state<{ x: number; y: number } | null>(null);
  let sizeHeld = false;
  function showSize(e: Event) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect(), o = root!.getBoundingClientRect();
    sizeAt = { x: r.right - o.left + 18, y: r.top + r.height / 2 - o.top };
  }
  function holdSize(e: PointerEvent) {
    sizeHeld = true;
    showSize(e);
    const slider = e.currentTarget as HTMLElement;
    const release = (ev: PointerEvent) => {
      sizeHeld = false;
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      // Let go off the slider, or a finger lifted: it goes
      const r = slider.getBoundingClientRect();
      if (ev.pointerType !== 'mouse' || ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) sizeAt = null;
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
  }
  // The brush paints straight onto its layer while dragged; the layer is copied afresh when the pen lifts
  let painting: ReturnType<typeof brushStroke> | null = null;
  let ruler = $state<RulerId>('off');
  let sym = $state<SymId>('off');
  const SYM_N = 8;   // the turns of the radial symmetry

  const layers = $derived(drawRoom.layers);
  let activeId = $state(1);
  $effect(() => { if (!layers.some(l => l.id === activeId)) activeId = layers[layers.length - 1].id; });
  const activeIndex = $derived(Math.max(0, layers.findIndex(l => l.id === activeId)));
  // The panel lists the top layer first
  const listed = $derived([...layers].reverse());

  // The view: the page is scaled to fit the room (scale), times the zoom (1 = fit), and moved from the middle by (ox, oy)
  let box = $state({ w: window.innerWidth, h: window.innerHeight });
  const scale = $derived(Math.max(0.01, Math.min(box.w / W, box.h / H)));
  let zoom = $state(1), ox = $state(0), oy = $state(0);
  // The panels, the tools and the buttons shrink with the window (full size from about 1400 x 760 up), so a small window is not all menu
  const ui = $derived(Math.min(1, Math.max(0.45, Math.min(box.w / 1400, box.h / 760))));
  const k = $derived(scale * zoom);
  let spaceDown = $state(false);
  let panning = false;
  let panAt: Pt = { x: 0, y: 0 };
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  // The page never leaves the window altogether: a corner of it stays in view
  function keepInView() {
    const mx = Math.max(0, (W * k + box.w) / 2 - 80), my = Math.max(0, (H * k + box.h) / 2 - 80);
    ox = clamp(ox, -mx, mx); oy = clamp(oy, -my, my);
  }
  function zoomAt(cx: number, cy: number, factor: number) {
    const r = root!.getBoundingClientRect();
    // The point under the pointer stays under it (measured from the middle of the window)
    const px = cx - r.left - box.w / 2, py = cy - r.top - box.h / 2;
    const next = clamp(zoom * factor, 0.1, ZOOM_MAX / scale);
    const f = next / zoom;
    ox = px - (px - ox) * f; oy = py - (py - oy) * f;
    zoom = next;
    keepInView();
  }
  function zoomMiddle(factor: number) { const r = root!.getBoundingClientRect(); zoomAt(r.left + box.w / 2, r.top + box.h / 2, factor); }
  function resetView() { zoom = 1; ox = 0; oy = 0; }
  function startPan(e: PointerEvent, el: Element) {
    el.setPointerCapture(e.pointerId);
    panning = true;
    panAt = { x: e.clientX, y: e.clientY };
  }

  // ─── Color ──────────────────────────────────────────────────────────────────
  const hsvToRgb = (hh: number, ss: number, vv: number): [number, number, number] => {
    const f = (n: number) => { const k = (n + hh / 60) % 6; return vv - vv * ss * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [f(5), f(3), f(1)].map(x => Math.round(x * 255)) as [number, number, number];
  };
  const rgbToHsv = (r: number, g: number, b: number): [number, number, number] => {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let hh = 0;
    if (d) hh = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [hh * 60, max ? d / max : 0, max];
  };
  const rgb = $derived(hsvToRgb(h, s, v));
  const hex = $derived('#' + rgb.map(x => x.toString(16).padStart(2, '0')).join(''));
  const css = (a = 1) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;
  // The text field follows the picker, except while it is being typed in
  $effect(() => { const x = hex; if (document.activeElement !== hexEl) hexText = x; });
  function typeHex(text: string) {
    hexText = text;
    const m = /^#?([0-9a-f]{6})$/i.exec(text.trim());
    if (m) { const n = parseInt(m[1], 16); [h, s, v] = rgbToHsv((n >> 16) & 255, (n >> 8) & 255, n & 255); }
  }
  // The last colors I drew with, kept on this device between sketches
  const RECENT_KEY = 'libertad.draw.recent';
  function loadRecent(): string[] {
    try { return cleanRecent(JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')); } catch { return []; }
  }
  let recent = $state(loadRecent());
  function usedColor(c: string) {
    if (recent[0] === c) return;
    recent = addRecent(recent, c);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(recent)); } catch { /* not kept: the list lasts as long as this page */ }
  }
  function dragSquare(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    const move = (ev: PointerEvent) => {
      const r = el.getBoundingClientRect();
      s = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
      v = 1 - Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height));
    };
    el.setPointerCapture(e.pointerId);
    move(e);
    el.onpointermove = move;
    el.onpointerup = el.onpointercancel = () => { el.onpointermove = null; el.onpointerup = null; el.onpointercancel = null; };
  }

  // ─── Layers ─────────────────────────────────────────────────────────────────
  function reg(node: HTMLCanvasElement, id: number) {
    canvases.set(id, node);
    return { destroy() { canvases.delete(id); } };
  }
  const ctxOf = (id: number) => canvases.get(id)!.getContext('2d', { willReadFrequently: true })!;
  const liveCtx = () => live!.getContext('2d')!;
  let changes = 0;
  const key = () => `${me}-l${++changes}`;
  function addLayer() {
    // A random number, so two people adding at once do not make the same layer
    const id = 2 + Math.floor(Math.random() * 1e9);
    drawRoom.changeLayer({ k: key(), a: 'add', id, after: activeId });
    activeId = id;
    layersOpen = true;
  }
  function removeLayer(id: number) {
    if (layers.length === 1) { emit('clear', id, []); return; }
    const i = layers.findIndex(l => l.id === id);
    if (activeId === id) activeId = layers[i ? i - 1 : 1].id;
    drawRoom.changeLayer({ k: key(), a: 'remove', id });
  }
  const moveLayer = (id: number, to: number) => drawRoom.changeLayer({ k: key(), a: 'move', id, to });
  const toggleLayer = (id: number) => drawRoom.changeLayer({ k: key(), a: 'show', id, visible: !layers.find(l => l.id === id)?.visible });

  // Hold a layer in the list and drag it up or down. `at` is its place counted from the top of the list.
  let drag = $state<{ id: number; at: number } | null>(null);
  let dragEnded = 0;
  const shownList = $derived.by(() => {
    const d = drag, out = [...listed];
    const i = d ? out.findIndex(l => l.id === d.id) : -1;
    if (d && i >= 0) out.splice(d.at, 0, ...out.splice(i, 1));
    return out;
  });
  function dragLayer(e: PointerEvent, id: number) {
    if (e.button !== 0 || (e.target as Element).closest('.dp-btn')) return;
    const ul = (e.currentTarget as HTMLElement).parentElement!, y0 = e.clientY;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId || (!drag && Math.abs(ev.clientY - y0) < 5)) return;
      const box = ul.getBoundingClientRect();
      if (ev.clientY < box.top + 20) ul.scrollTop -= 8;
      else if (ev.clientY > box.bottom - 20) ul.scrollTop += 8;
      // The place is the number of other rows whose middle is above the pointer
      const at = [...ul.children].filter(li => { const r = li.getBoundingClientRect(); return (li as HTMLElement).dataset.layer !== String(id) && r.top + r.height / 2 < ev.clientY; }).length;
      drag = { id, at };
    };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      if (!drag) return;
      const to = layers.length - 1 - drag.at;
      drag = null;
      dragEnded = Date.now();
      if (ev.type === 'pointerup' && layers.findIndex(l => l.id === id) !== to) moveLayer(id, to);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }
  // The keyboard's way: Alt + arrow up or down on a layer's name
  function layerKey(e: KeyboardEvent, id: number) {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault(); e.stopPropagation();
    moveLayer(id, layers.findIndex(l => l.id === id) + (e.key === 'ArrowUp' ? 1 : -1));
  }

  // ─── The shared list and undo ───────────────────────────────────────────────
  // Undo takes back my own operations only, never what somebody else drew
  const me = Math.random().toString(36).slice(2, 8);
  let count = 0;
  const mine = (o: DrawOp) => o.id.startsWith(me);
  const undoN = $derived((drawRoom.version, drawRoom.log.filter(mine).length));
  let redoStack = $state<DrawOp[]>([]);
  const redoN = $derived(redoStack.length);
  function undo() { const o = [...drawRoom.log].reverse().find(mine); if (o) { drawRoom.undo(o.id); redoStack = [...redoStack, o]; dirty = true; } }
  function redo() { const o = redoStack[redoStack.length - 1]; if (o) { redoStack = redoStack.slice(0, -1); drawRoom.add(o); dirty = true; } }
  // Empties the layer I am on, for everybody in the sketch; other layers are left as they are
  function clearLayer() {
    if (drawing) return;
    finishPoly();
    // Nothing on it: no step to undo
    const top = drawRoom.log.filter(x => x.layer === activeId).pop();
    if (top && top.t !== 'clear') emit('clear', activeId, []);
  }
  function emit(t: DrawOp['t'], layer: number, pts: Pt[], extra: Partial<DrawOp> = {}) {
    redoStack = [];
    dirty = true;
    // A color counts as used when it lands on the page (the eraser and clearing a layer use none)
    if (t !== 'erase' && t !== 'clear') usedColor(hex);
    drawRoom.add({ id: newId(), layer, t, c: hex, s: size, o: opacity, p: thin(pts.flatMap(p => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10])), ...extra });
  }

  // Finished strokes are painted on hidden canvases, one a layer. What is seen is a copy of those, plus the strokes others are
  // still drawing.
  const spare = document.createElement('canvas');
  const bases = new Map<number, HTMLCanvasElement>();
  let applied: DrawOp[] = [], shown = '';   // what is on the hidden canvases, in order
  const stale = new Set<number>();   // layers whose visible canvas must be copied again
  const previews = new Map<string, { op: DrawOp; stroke: ReturnType<typeof brushStroke> | null; fed: number }>();
  // Saved pictures of the hidden canvases, so an undo does not paint the whole sketch again (about 200 MB at most)
  let saved: { ops: DrawOp[]; layers: Map<number, HTMLCanvasElement> }[] = [];
  let job: { op: DrawOp; stroke: ReturnType<typeof brushStroke>; fed: number } | null = null;   // a long brush stroke, part done
  let frame = 0;
  const behind = () => !!job || applied.length !== drawRoom.log.length;

  // Two operations whose order matters
  function touch(a: DrawOp, b: DrawOp) {
    if (a.t === 'fill' || b.t === 'fill') return true;
    if (a.layer !== b.layer) return false;
    const x = boundsOf(a, W, H), y = boundsOf(b, W, H);
    return !x || !y || (x.x < y.x + y.w && y.x < x.x + x.w && x.y < y.y + y.h && y.y < x.y + x.h);
  }
  // Goes back to the latest saved picture that still agrees with the list
  function rewind(keep: number) {
    job = null;
    saved = saved.filter(s => s.ops.length <= keep && s.ops.every((o, i) => drawRoom.log[i]?.id === o.id));
    const from = saved[saved.length - 1];
    for (const [id, c] of bases) {
      const x = c.getContext('2d')!, was = from?.layers.get(id);
      x.clearRect(0, 0, W, H);
      if (was) x.drawImage(was, 0, 0);
    }
    applied = from ? [...from.ops] : [];
    for (const id of canvases.keys()) stale.add(id);
  }
  function save() {
    const room = Math.min(4, Math.floor(200_000_000 / (W * H * 4 * Math.max(1, bases.size))));
    if (!room || applied.length % 20) return;
    const layers = new Map<number, HTMLCanvasElement>();
    for (const [id, c] of bases) {
      const copy = document.createElement('canvas');
      copy.width = W; copy.height = H;
      copy.getContext('2d', { willReadFrequently: true })!.drawImage(c, 0, 0);
      layers.set(id, copy);
    }
    saved.push({ ops: [...applied], layers });
    while (saved.length > room) saved.shift();
  }
  // The list moved under what is painted: does anything have to be painted again?
  function check() {
    const log = drawRoom.log;
    let same = 0;
    while (same < applied.length && applied[same].id === log[same]?.id) same++;
    if (job && (same < applied.length || log[applied.length]?.id !== job.op.id)) return rewind(same);
    if (same === applied.length) return;
    // Operations that only changed places without touching each other need nothing
    const now = log.slice(same, applied.length), at = new Map(now.map((o, i) => [o.id, i]));
    const was = applied.slice(same);
    const harmless = now.length === was.length && was.length < 200 && was.every((a, i) => at.has(a.id) && was.every((b, j) => j <= i || at.get(a.id)! < at.get(b.id)! || !touch(a, b)));
    if (!harmless) return rewind(same);
    applied = log.slice(0, applied.length);
    saved = saved.filter(s => s.ops.length <= same);
  }
  function paint() {
    const ids = drawRoom.layers.map(l => l.id).join();
    for (const l of drawRoom.layers) if (!bases.has(l.id)) { const c = document.createElement('canvas'); c.width = W; c.height = H; c.getContext('2d', { willReadFrequently: true }); bases.set(l.id, c); }
    if (shown !== ids) {
      const before = shown.split(',');
      // A new layer that already had strokes waiting, or a changed order under a fill: from the start
      if (shown && (applied.some(o => o.t === 'fill') || applied.some(o => !before.includes(String(o.layer))))) { saved = []; rewind(0); }
      for (const id of canvases.keys()) stale.add(id);
      shown = ids;
    }
    check();
    const until = performance.now() + 12;
    while (applied.length < drawRoom.log.length && performance.now() < until) {
      const o = drawRoom.log[applied.length], base = bases.get(o.layer);
      if (o.t === 'brush' && base) {
        job ??= { op: o, fed: 0, stroke: brushStroke(base.getContext('2d')!, { brush: o.br, size: o.s, color: o.c, opacity: o.o, seed: o.id }) };
        for (; job.fed + 1 < o.p.length && performance.now() < until; job.fed += 2) feed(job.stroke, o, job.fed);
        job.stroke.flush();
        if (job.fed + 1 < o.p.length) break;
        job = null;
      } else renderOp(o, drawRoom.layers, bases, spare);
      applied.push(o);
      stale.add(o.layer);
      save();
    }
    // Not finished: the rest in the next frame, so the window stays usable. What is seen changes when it is done.
    cancelAnimationFrame(frame);
    if (behind()) frame = requestAnimationFrame(paint);
    else show();
  }
  const feed = (stroke: ReturnType<typeof brushStroke>, o: DrawOp, i: number) =>
    stroke.to(copiesOf({ x: o.p[i], y: o.p[i + 1] }, o.sym ?? 'off', { x: o.sc?.[0] ?? 0, y: o.sc?.[1] ?? 0 }));

  function show() {
    if (behind()) return;
    for (const [id, v] of previews) if (!drawRoom.live.has(id)) { stale.add(v.op.layer); previews.delete(id); }
    for (const [id, { op }] of drawRoom.live) {
      const v = previews.get(id);
      // A brush goes on where it was; anything else is drawn again from a clean copy
      if (v && v.op !== op && (!v.stroke || v.op.layer !== op.layer)) stale.add(v.op.layer);
      if (!v) stale.add(op.layer);
    }
    const busy = drawing && (tool === 'brush' || tool === 'erase') ? strokeLayer : null;   // my own stroke is on that one
    for (const [id, canvas] of canvases) {
      const here = [...drawRoom.live].filter(([, l]) => l.op.layer === id);
      if (id === busy) continue;
      const again = stale.delete(id);
      if (again) {
        const c = canvas.getContext('2d', { willReadFrequently: true })!;
        c.clearRect(0, 0, W, H);
        const base = bases.get(id);
        if (base) c.drawImage(base, 0, 0);
      }
      for (const [key, { op }] of here) {
        let v = previews.get(key);
        if (again || !v) {
          v = { op, fed: 0, stroke: op.t === 'brush' ? brushStroke(canvas.getContext('2d')!, { brush: op.br, size: op.s, color: op.c, opacity: op.o, seed: op.id }) : null };
          previews.set(key, v);
          if (!v.stroke) renderOp(op, drawRoom.layers, canvases, spare);
        }
        v.op = op;
        for (; v.stroke && v.fed + 1 < op.p.length; v.fed += 2) feed(v.stroke, op, v.fed);
        v.stroke?.flush();
      }
    }
  }

  // My stroke, sent in pieces while it is drawn
  let strokeId = '', sent = 0, sentAt = 0, ticking: ReturnType<typeof setInterval> | undefined;
  const newId = () => `${me}-${++count}`;
  const tenth = (p: Pt) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 });
  const round = (pts: Pt[]) => pts.flatMap(p => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]);
  function sendPiece(id: string, t: DrawOp['t'], layer: number, pts: Pt[], extra: Partial<DrawOp> = {}, from = 0) {
    return drawRoom.stroke({ id, layer, t, c: hex, s: size, o: opacity, from, p: round(pts.slice(from)), ...extra });
  }
  function tick() {
    if (!drawing || Date.now() - sentAt < (drawRoom.isFast() ? 60 : 300) || trail.length > DRAW_MAX_POINTS) return;
    let ok = false;
    if (tool === 'pencil' || tool === 'brush' || tool === 'erase') {
      if (trail.length === sent) return;
      ok = sendPiece(strokeId, tool, strokeLayer, trail, { sym, sc: [sC.x, sC.y], br: tool === 'brush' ? brush : undefined }, sent);
      if (ok) sent = trail.length;
    } else if (tool === 'line') ok = sendPiece(strokeId, 'line', strokeLayer, [start, last]);
    else if (tool === 'shape') ok = sendPiece(strokeId, 'shape', strokeLayer, [start, last], { sh: shape, eq: shiftDown });
    if (ok) sentAt = Date.now();
  }
  onDestroy(() => { clearInterval(ticking); cancelAnimationFrame(frame); cancelAnimationFrame(flushing); });

  // My brush reaches the screen once a frame, however many points the mouse gave
  let flushing = 0, clean = false;
  function flushSoon() { flushing ||= requestAnimationFrame(() => { flushing = 0; painting?.flush(); }); }
  // What I just painted is exactly what replaying it would paint: keep it rather than paint it twice
  function keep(id: number) {
    const base = bases.get(id), canvas = canvases.get(id), op = drawRoom.log[drawRoom.log.length - 1];
    if (!base || !canvas || !op || op.id !== strokeId || job || applied.length !== drawRoom.log.length - 1) return;
    const x = base.getContext('2d')!;
    x.clearRect(0, 0, W, H);
    x.drawImage(canvas, 0, 0);
    applied.push(op);
    stale.delete(id);
    save();
  }

  $effect(() => { drawRoom.version; untrack(paint); });
  $effect(() => { drawRoom.liveVersion; untrack(show); });

  // ─── Drawing ────────────────────────────────────────────────────────────────
  let drawing = false;
  let strokeLayer = 0;
  // The pencil, the brush and the eraser keep the last points of the stroke and of each mirror of it (symmetry)
  let lasts: Pt[] = [];
  let mids: Pt[] = [];
  let last: Pt = { x: 0, y: 0 };
  let start: Pt = { x: 0, y: 0 };
  let rawLast: Pt = { x: 0, y: 0 };
  let ruled: ((p: Pt) => Pt) | null = null;   // set when the stroke began on a ruler: it puts each point onto the ruler
  let ruledFine = false;
  let shiftDown = false;
  let trail: Pt[] = [];   // the stroke's points, as they will be sent
  let poly: Pt[] = [];
  let polyLayer = 0;
  const FREE = (t: Tool) => t === 'pencil' || t === 'brush' || t === 'erase';
  let noticeTimer = 0;
  function say(text: string) { notice = text; clearTimeout(noticeTimer); noticeTimer = window.setTimeout(() => (notice = ''), 2200); }

  const pt = (e: PointerEvent): Pt => {
    const r = stage!.getBoundingClientRect();
    return { x: (e.clientX - r.left) * W / r.width, y: (e.clientY - r.top) * H / r.height };
  };
  const inside = (p: Pt) => p.x >= 0 && p.y >= 0 && p.x < W && p.y < H;

  function dot(c: CanvasRenderingContext2D, p: Pt) {
    c.beginPath(); c.arc(p.x, p.y, Math.max(0.5, size / 2), 0, Math.PI * 2); c.fill();
  }
  // The pencil's and the eraser's line: a curve through the middles of the points, so a quick hand does not make corners
  function curve(c: CanvasRenderingContext2D, from: Pt, control: Pt, to: Pt) {
    c.beginPath(); c.moveTo(from.x, from.y); c.quadraticCurveTo(control.x, control.y, to.x, to.y); c.stroke();
  }
  function setup(c: CanvasRenderingContext2D, erase: boolean) {
    c.lineCap = 'round'; c.lineJoin = 'round'; c.lineWidth = size;
    c.strokeStyle = erase ? '#000' : css(); c.fillStyle = erase ? '#000' : css();
  }

  function down(e: PointerEvent) {
    if (e.pointerType === 'mouse' && (e.button === 1 || (e.button === 0 && (spaceDown || e.ctrlKey)))) { e.preventDefault(); startPan(e, e.currentTarget as Element); return; }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    menu = '';
    shiftDown = e.shiftKey;
    const p = pt(e);
    if (tool === 'eyedrop') { pick(p); return; }
    const layer = layers.find(l => l.id === activeId);
    if (!layer || !live) return;
    if (!layer.visible) { say('This layer is hidden. Show it to draw on it.'); return; }
    if (tool === 'bucket') { if (inside(p)) fill(p); return; }
    if (tool === 'shape' && shape === 'polyline') { polyDown(e, p); return; }
    stage!.setPointerCapture(e.pointerId);
    strokeLayer = activeId;
    strokeId = newId(); sent = 0; sentAt = 0;
    clearInterval(ticking);
    ticking = setInterval(tick, 60);
    const ctx = ctxOf(activeId);
    drawing = true;
    start = rawLast = p;
    let p0 = p;
    ruled = null;
    if (FREE(tool)) { ruled = ruleFor(p); if (ruled) p0 = ruled(p); }
    if (tool === 'brush') p0 = tenth(p0);
    last = p0;
    trail = [p0];
    const ps = FREE(tool) ? copies(p0) : [p0];
    lasts = ps; mids = ps.slice();
    if (tool === 'erase') {
      ctx.save(); ctx.globalCompositeOperation = 'destination-out'; ctx.globalAlpha = opacity / 100; setup(ctx, true); for (const q of ps) dot(ctx, q); ctx.restore();
    } else if (tool === 'brush') {
      painting = brushStroke(ctx, { brush, size, color: hex, opacity, seed: strokeId });
      painting.to(ps);
      painting.flush();
      // Only a layer that is up to date, with no one else's unfinished stroke on it, can be kept afterwards
      clean = !behind() && !stale.has(activeId) && ![...drawRoom.live.values()].some(l => l.op.layer === activeId);
    }
    else if (tool === 'pencil') { const c = liveCtx(); setup(c, false); for (const q of ps) dot(c, q); }
  }
  function step(p: Pt) {
    if (tool === 'brush') p = tenth(p);
    if (FREE(tool)) trail.push(p);
    if (FREE(tool)) {
      const ps = copies(p);
      if (tool === 'brush') {
        { painting?.to(ps); flushSoon(); }
      } else {
        const erase = tool === 'erase';
        if (erase && !canvases.has(strokeLayer)) return;
        const c = erase ? ctxOf(strokeLayer) : liveCtx();
        c.save();
        if (erase) { c.globalCompositeOperation = 'destination-out'; c.globalAlpha = opacity / 100; }
        setup(c, erase);
        ps.forEach((q, i) => {
          const m = { x: (lasts[i].x + q.x) / 2, y: (lasts[i].y + q.y) / 2 };
          curve(c, mids[i], lasts[i], m);
          mids[i] = m; lasts[i] = q;
        });
        c.restore();
      }
      last = p;
    } else if (tool === 'line') {
      const c = liveCtx();
      c.clearRect(0, 0, W, H); setup(c, false);
      c.beginPath(); c.moveTo(start.x, start.y); c.lineTo(p.x, p.y); c.stroke();
      if (start.x === p.x && start.y === p.y) dot(c, p);
      last = p;
    } else if (tool === 'shape') {
      const c = liveCtx();
      c.clearRect(0, 0, W, H); setup(c, false);
      drawShape(c, shape, start, p, shiftDown, size);
      last = p;
    }
  }
  function move(e: PointerEvent) {
    if (!drawing) { if (poly.length) polyPreview(pt(e)); return; }
    shiftDown = e.shiftKey;
    const list = e.getCoalescedEvents?.() ?? [];
    for (const ev of list.length ? list : [e]) {
      const q = pt(ev);
      if (ruled) {
        // Along the ruler, in small steps, so a stroke around a circle stays round
        const d = Math.hypot(q.x - rawLast.x, q.y - rawLast.y), n = ruledFine ? Math.max(1, Math.ceil(d / 4)) : 1;
        for (let i = 1; i <= n; i++) step(ruled({ x: rawLast.x + (q.x - rawLast.x) * i / n, y: rawLast.y + (q.y - rawLast.y) * i / n }));
        rawLast = q;
      } else step(q);
    }
  }
  // The stroke becomes an operation, drawn from the list like everybody else's
  function up() {
    if (!drawing) return;
    drawing = false;
    const id = strokeLayer;
    liveCtx().clearRect(0, 0, W, H);
    clearInterval(ticking);
    // A shape that was only clicked is not a shape
    if (tool === 'shape' && Math.hypot(last.x - start.x, last.y - start.y) < 2) { sendPiece(strokeId, 'shape', id, []); show(); return; }
    // The eraser worked on the layer itself: that preview is replaced by the replay
    // The eraser and the brush worked on the visible layer itself: copy it afresh
    if (tool === 'erase' || tool === 'brush') stale.add(id);
    const adopt = tool === 'brush' && clean && trail.length <= DRAW_MAX_POINTS && !drawRoom.live.size;
    painting?.flush(); painting = null;
    if (tool === 'pencil' || tool === 'brush' || tool === 'erase') emit(tool, id, trail, { id: strokeId, sym, sc: [sC.x, sC.y], br: tool === 'brush' ? brush : undefined });
    else if (tool === 'line') emit('line', id, [start, last], { id: strokeId });
    else if (tool === 'shape') emit('shape', id, [start, last], { id: strokeId, sh: shape, eq: shiftDown });
    if (adopt) keep(id);
  }

  // The polyline is clicked point by point; the line to the pointer is shown until it ends (double-click, Enter, or choosing something else)
  function polyDown(e: PointerEvent, p: Pt) {
    if (!poly.length) { polyLayer = activeId; strokeId = newId(); poly = [p]; }
    else if (e.detail >= 2) { finishPoly(); return; }
    else poly.push(p);
    polyPreview(p);
  }
  function polyPath(c: CanvasRenderingContext2D, pts: Pt[]) {
    c.clearRect(0, 0, W, H); setup(c, false);
    c.beginPath(); c.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) c.lineTo(pts[i].x, pts[i].y);
    c.stroke();
  }
  function polyPreview(p: Pt) {
    polyPath(liveCtx(), [...poly, p]);
    if (Date.now() - sentAt > (drawRoom.isFast() ? 60 : 300) && sendPiece(strokeId, 'poly', polyLayer, [...poly, p])) sentAt = Date.now();
  }
  function finishPoly() {
    if (!poly.length) return;
    const pts = poly;
    poly = [];
    liveCtx().clearRect(0, 0, W, H);
    if (pts.length > 1) emit('poly', polyLayer, pts, { id: strokeId });
    else sendPiece(strokeId, 'poly', polyLayer, []);
  }
  function cancelPoly() { if (poly.length) sendPiece(strokeId, 'poly', polyLayer, []); poly = []; liveCtx().clearRect(0, 0, W, H); }

  // ─── Rulers and symmetry ────────────────────────────────────────────────────
  // The guides are in page pixels. While a ruler is on, every stroke of the pencil, brush or eraser takes the ruler's shape wherever it begins
  // (see ruleFor); a symmetry ruler adds the mirrors of every such stroke.
  const mid0 = { x: W / 2, y: H / 2 };   // the rulers begin in the middle of the page
  const defLine = () => ({ a: { x: W * 0.35, y: mid0.y }, b: { x: W * 0.65, y: mid0.y } });
  const defCirc = () => ({ c: { ...mid0 }, r: Math.min(W, H) * 0.22, ang: Math.PI / 4 });
  const defEll = () => ({ c: { ...mid0 }, rx: Math.min(W, H) * 0.32, ry: Math.min(W, H) * 0.18, rot: 0 });
  const defRad = () => ({ c: { ...mid0 } });
  let rLine = $state(defLine());
  let rCirc = $state(defCirc());
  let rEll = $state(defEll());
  let rRad = $state(defRad());
  let showLines = $state(false);   // the guide lines parallel to the ruler (or the rays of the radial ruler)
  const SCREEN_STEP = 80;          // screen pixels between them: zoom in and they get closer on the page, zoom out and they get further apart
  // The ruler in use goes back to where it began
  function resetRuler() {
    if (ruler === 'line') rLine = defLine();
    else if (ruler === 'circle') rCirc = defCirc();
    else if (ruler === 'ellipse') rEll = defEll();
    else if (ruler === 'radial') rRad = defRad();
  }
  let sC = $state({ x: W / 2, y: H / 2 });
  let rulerColor = $state('#e5483f'), symColor = $state('#3b8bf5');
  const hr = $derived(11 / k);        // a handle's radius on the page: the same size on screen at any zoom
  const far = W + H;
  const SPOKES = Array.from({ length: SYM_N }, (_, i) => 2 * Math.PI * i / SYM_N);
  const RAYS = Array.from({ length: 18 }, (_, i) => Math.PI * i / 18);
  const lineStep = $derived(SCREEN_STEP / k);   // page pixels between the guide lines

  const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
  function onLine(p: Pt, a: Pt, b: Pt): Pt {
    const dx = b.x - a.x, dy = b.y - a.y, t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1);
    return { x: a.x + dx * t, y: a.y + dy * t };
  }
  function onCircle(p: Pt, c: Pt, r: number): Pt {
    const d = dist(p, c) || 1;
    return { x: c.x + (p.x - c.x) / d * r, y: c.y + (p.y - c.y) / d * r };
  }
  function onEllipse(p: Pt, c: Pt, rx: number, ry: number, rot: number): Pt {
    const co = Math.cos(rot), si = Math.sin(rot), dx = p.x - c.x, dy = p.y - c.y;
    const u = (dx * co + dy * si) / rx, v = (-dx * si + dy * co) / ry, n = Math.hypot(u, v) || 1;
    const lx = u / n * rx, ly = v / n * ry;
    return { x: c.x + lx * co - ly * si, y: c.y + lx * si + ly * co };
  }
  // The function that puts each point of a stroke onto the ruler's shape, through the point the stroke began at: a line ruler makes lines
  // parallel to it, a circle ruler circles around the same centre, an ellipse ruler ellipses of the same shape, a radial ruler rays from the centre
  function ruleFor(p: Pt): ((q: Pt) => Pt) | null {
    ruledFine = false;
    if (ruler === 'line') {
      const a = { ...rLine.a }, b = { ...rLine.b };
      if (dist(a, b) < 1) return null;
      const o = { x: p.x + (b.x - a.x), y: p.y + (b.y - a.y) };
      return q => onLine(q, p, o);
    }
    if (ruler === 'circle') {
      const c = { ...rCirc.c }, r = dist(p, c);
      if (r < 2) return null;
      ruledFine = true;
      return q => onCircle(q, c, r);
    }
    if (ruler === 'ellipse') {
      const c = { ...rEll.c }, { rx, ry, rot } = rEll;
      // How far out, in the ruler's own proportions, the stroke began: the ellipse through that point
      const co = Math.cos(rot), si = Math.sin(rot), dx = p.x - c.x, dy = p.y - c.y;
      const f = Math.hypot((dx * co + dy * si) / rx, (-dx * si + dy * co) / ry);
      if (f < 0.02) return null;
      ruledFine = true;
      return q => onEllipse(q, c, rx * f, ry * f, rot);
    }
    if (ruler === 'radial') {
      const c = { ...rRad.c };
      if (dist(p, c) > 2) return q => onLine(q, c, p);
    }
    return null;
  }
  // A point and its mirrors, the point first
  function copies(p: Pt): Pt[] {
    const out = [p];
    if (sym === 'off') return out;
    const c = sC;
    if (sym === 'mirror' || sym === 'quad') {
      out.push({ x: 2 * c.x - p.x, y: p.y });
      if (sym === 'quad') out.push({ x: p.x, y: 2 * c.y - p.y }, { x: 2 * c.x - p.x, y: 2 * c.y - p.y });
    } else {
      const dx = p.x - c.x, dy = p.y - c.y;
      for (let i = 1; i < SYM_N; i++) { const t = 2 * Math.PI * i / SYM_N, co = Math.cos(t), si = Math.sin(t); out.push({ x: c.x + dx * co - dy * si, y: c.y + dx * si + dy * co }); }
    }
    return out;
  }
  // A line through two points, long enough to cross the page
  const ext = (a: Pt, b: Pt) => {
    const d = dist(a, b) || 1, ux = (b.x - a.x) / d, uy = (b.y - a.y) / d;
    return { x1: a.x - ux * far * 2, y1: a.y - uy * far * 2, x2: a.x + ux * far * 2, y2: a.y + uy * far * 2 };
  };
  // The circles around a circle ruler and the ellipses like an ellipse ruler are every lineStep from it.
  // Only what is in the window is made (its corners, in page pixels), so a deep zoom does not make thousands of them.
  const seen = $derived.by(() => {
    const l = (box.w - W * k) / 2 + ox, t = (box.h - H * k) / 2 + oy;
    return [[0, 0], [box.w, 0], [0, box.h], [box.w, box.h]].map(([x, y]) => ({ x: (x - l) / k, y: (y - t) / k }));
  });
  // How near and how far the window is from a point (page pixels)
  function reach(c: Pt): [number, number] {
    const xs = seen.map(q => q.x), ys = seen.map(q => q.y);
    const dx = Math.max(Math.min(...xs) - c.x, 0, c.x - Math.max(...xs)), dy = Math.max(Math.min(...ys) - c.y, 0, c.y - Math.max(...ys));
    return [Math.hypot(dx, dy), Math.max(...seen.map(q => dist(q, c)))];
  }
  // A line ruler shows LINE_COUNT lines at any zoom, the ruler being one of them when it is in view: they are spread over the part of the page
  // that is on screen (the guides are cut off at the page's edge), evenly, and in step with the ruler
  const LINE_COUNT = 16;
  const parLines = $derived.by(() => {
    const out: ReturnType<typeof ext>[] = [];
    if (!showLines || ruler !== 'line') return out;
    const { a, b } = rLine, d = dist(a, b) || 1, ux = (b.x - a.x) / d, uy = (b.y - a.y) / d, nx = -uy, ny = ux;
    const xs = seen.map(c => c.x), ys = seen.map(c => c.y);
    const x0 = Math.max(0, Math.min(...xs)), x1 = Math.min(W, Math.max(...xs));
    const y0 = Math.max(0, Math.min(...ys)), y1 = Math.min(H, Math.max(...ys));
    if (x1 <= x0 || y1 <= y0) return out;
    // How far the corners of that part are from the ruler, across it
    const ts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => (x - a.x) * nx + (y - a.y) * ny);
    const lo = Math.min(...ts), hi = Math.max(...ts);
    const st = (hi - lo) / (LINE_COUNT + 1);   // one gap more than lines, so none sits on the very edge
    let first = Math.floor(lo / st + 0.25) + 1;
    if (lo <= 0 && hi >= 0) first = Math.min(0, Math.max(1 - LINE_COUNT, first));   // the ruler in view is one of them
    for (let i = first; i < first + LINE_COUNT; i++) {
      if (!i) continue;   // the ruler itself is drawn apart
      const o = { x: a.x + nx * i * st, y: a.y + ny * i * st };
      out.push(ext(o, { x: o.x + ux, y: o.y + uy }));
    }
    return out;
  });
  const parRings = $derived.by(() => {
    const out: number[] = [];
    if (!showLines || ruler !== 'circle') return out;
    const { c, r } = rCirc, st = lineStep, [lo, hi] = reach(c);
    for (let i = Math.ceil((lo - r) / st); i <= Math.floor((hi - r) / st); i++) { const x = r + i * st; if (i && x > 0.5) out.push(x); }
    return out;
  });
  const parEllipses = $derived.by(() => {
    const out: number[] = [];
    if (!showLines || ruler !== 'ellipse') return out;
    const { c, rx, ry } = rEll, m = Math.min(rx, ry), st = lineStep, [lo, hi] = reach(c);
    const f0 = lo / Math.max(rx, ry) * 0.9, f1 = hi / m * 1.05;
    for (let i = Math.ceil((f0 - 1) * m / st); i <= Math.floor((f1 - 1) * m / st); i++) { const f = 1 + i * st / m; if (i && f > 0.02) out.push(f); }
    return out;
  });
  const ellH = $derived.by(() => {
    const { c, rx, ry, rot } = rEll, ux = Math.cos(rot), uy = Math.sin(rot), tail = ry + 46 / k;
    return { x: { x: c.x + ux * rx, y: c.y + uy * rx }, y: { x: c.x - uy * ry, y: c.y + ux * ry }, r: { x: c.x - uy * tail, y: c.y + ux * tail } };
  });
  // Moving a handle: the pointer is captured by it, so the page under does not draw
  function grab(e: PointerEvent, apply: (q: Pt) => void) {
    if (e.ctrlKey) return;   // Ctrl + drag moves the view: the page under the handle takes it
    e.stopPropagation(); e.preventDefault();
    const el = e.currentTarget as Element;
    el.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => apply(pt(ev));
    const end = () => { el.removeEventListener('pointermove', mv as EventListener); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); };
    el.addEventListener('pointermove', mv as EventListener);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  function grabLine(e: PointerEvent, which: 'a' | 'b') { grab(e, q => { rLine[which] = q; }); }
  function grabLineMid(e: PointerEvent) {
    const s0 = pt(e), a0 = { ...rLine.a }, b0 = { ...rLine.b };
    grab(e, q => { const dx = q.x - s0.x, dy = q.y - s0.y; rLine.a = { x: a0.x + dx, y: a0.y + dy }; rLine.b = { x: b0.x + dx, y: b0.y + dy }; });
  }
  function grabCenter(e: PointerEvent, o: { c: Pt }) {
    const s0 = pt(e), c0 = { ...o.c };
    grab(e, q => { o.c = { x: c0.x + q.x - s0.x, y: c0.y + q.y - s0.y }; });
  }
  function grabSym(e: PointerEvent) {
    const s0 = pt(e), c0 = { ...sC };
    grab(e, q => { sC = { x: c0.x + q.x - s0.x, y: c0.y + q.y - s0.y }; });
  }
  const grabRadius = (e: PointerEvent) => grab(e, q => { rCirc.r = Math.max(10, dist(q, rCirc.c)); rCirc.ang = Math.atan2(q.y - rCirc.c.y, q.x - rCirc.c.x); });
  const grabEllX = (e: PointerEvent) => grab(e, q => { const c = rEll.c; rEll.rx = Math.max(10, (q.x - c.x) * Math.cos(rEll.rot) + (q.y - c.y) * Math.sin(rEll.rot)); });
  const grabEllY = (e: PointerEvent) => grab(e, q => { const c = rEll.c; rEll.ry = Math.max(10, -(q.x - c.x) * Math.sin(rEll.rot) + (q.y - c.y) * Math.cos(rEll.rot)); });
  const grabEllRot = (e: PointerEvent) => grab(e, q => { rEll.rot = Math.atan2(q.y - rEll.c.y, q.x - rEll.c.x) - Math.PI / 2; });

  // ─── Bucket and eyedropper ──────────────────────────────────────────────────
  const flatten = () => flat(layers, canvases, W, H);
  function pick(p: Pt) {
    if (!inside(p)) return;
    const d = flatten().data, i = (Math.floor(p.y) * W + Math.floor(p.x)) * 4;
    [h, s, v] = rgbToHsv(d[i], d[i + 1], d[i + 2]);
    tool = back();
  }
  // The area of like color around the point (what is seen, whatever the layer), found a row at a time
  function fill(p: Pt) { emit('fill', activeId, [p]); }
  // ─── Save and send ──────────────────────────────────────────────────────────
  let exporting = $state(false);
  async function exportPage(to: 'save' | 'chat') {
    if (exporting || drawing) return;
    exporting = true;
    try {
      finishPoly();
      // A long sketch may still be painting: wait, so nothing is missing from the picture
      for (paint(); behind(); paint()) await new Promise(requestAnimationFrame);
      const file = await composePage(layers.filter(l => l.visible).map(l => canvases.get(l.id)).filter(c => !!c), W, H);
      if (to === 'chat') {
        say('Sending...');
        const told = await sendPage(file);
        if (told === 'Sent to the chat.') dirty = false;
        say(told);
      } else if (await savePage(file)) { dirty = false; say('Saved.'); }
    } catch (e) {
      say(to === 'save' ? 'Could not save the picture.' : 'Could not send the picture.');
      console.warn(e);
    } finally { exporting = false; }
  }

  // ─── Window ─────────────────────────────────────────────────────────────────
  function requestClose() {
    if (!dirty || armed) { onclose(); return; }
    armed = true;
    say('Nothing is saved. Press close again to leave.');
    setTimeout(() => (armed = false), 3000);
  }
  // The shape and ruler menus stay open while things are chosen in them; they close on a click or a stroke outside them (or Esc)
  // Where the eyedropper, or turning a shape off, goes back to
  function back(): Tool { return before === 'eyedrop' || (before === 'shape' && shape === 'off') ? 'pencil' : before; }
  function choose(t: Tool) { finishPoly(); menu = ''; if (t !== tool) before = tool; tool = t; }
  function pickBrush(id: BrushId) { brush = id; choose('brush'); }
  // A sample of each brush for its button, painted by the brush itself
  function sample(c: HTMLCanvasElement, id: BrushId) {
    const stroke = brushStroke(c.getContext('2d', { willReadFrequently: true })!, { brush: id, size: 5, color: '#1d1d24', opacity: 100, seed: id });
    for (let i = 0; i <= 24; i++) stroke.to([{ x: 10 + i * 3, y: 18 + Math.cos(i / 24 * Math.PI * 2) * 6 }]);
    stroke.flush();
  }
  const toggleMenu = (m: 'brush' | 'shape' | 'ruler') => { menu = menu === m ? '' : m; };
  function pickShape(id: ShapeId | 'off') {
    finishPoly();
    if (id === 'off') { shape = 'off'; if (tool === 'shape') tool = back(); return; }
    shape = id;
    if (tool !== 'shape') { before = tool; tool = 'shape'; }
  }
  function pickRuler(id: RulerId) {
    ruler = id;
    if (id !== 'off') say(({ line: 'Strokes now run parallel to the ruler.', circle: 'Strokes now draw circles around the ruler\'s centre.', ellipse: 'Strokes now draw ellipses like the ruler\'s.', radial: 'Strokes now run along rays from the centre.' } as Record<string, string>)[id]);
  }
  function pickSym(id: SymId) { sym = id; }

  onMount(() => {
    // Over the whole window, whatever the menu it was opened from is made of
    document.body.appendChild(root!);
    // The page fits the room under the title bar (which is not covered, and goes away in full screen)
    const measure = () => { box = { w: root!.clientWidth, h: root!.clientHeight }; };
    const watch = new ResizeObserver(measure);
    watch.observe(root!);
    measure();
    const wheel = (e: WheelEvent) => {
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomAt(e.clientX, e.clientY, Math.exp(-dy * 0.0015)); return; }
      // Over a panel the wheel is the panel's (the layer list scrolls)
      if ((e.target as Element).closest('.panel, .tools, .dp-btn')) return;
      e.preventDefault();
      ox -= e.deltaX; oy -= dy;
      keepInView();
    };
    // The black around the page is not drawable: a press there moves the view
    const rootDown = (e: PointerEvent) => { if (e.target === root && (e.pointerType !== 'mouse' || e.button === 0 || e.button === 1)) { e.preventDefault(); startPan(e, root!); } };
    const rootMove = (e: PointerEvent) => {
      if (!panning) return;
      ox += e.clientX - panAt.x; oy += e.clientY - panAt.y;
      panAt = { x: e.clientX, y: e.clientY };
      keepInView();
    };
    const rootUp = () => { panning = false; };
    root!.addEventListener('wheel', wheel, { passive: false });
    root!.addEventListener('pointerdown', rootDown);
    root!.addEventListener('pointermove', rootMove);
    root!.addEventListener('pointerup', rootUp);
    root!.addEventListener('pointercancel', rootUp);
    const keyUp = (e: KeyboardEvent) => { if (e.code === 'Space') spaceDown = false; };
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = t?.tagName === 'INPUT' && (t as HTMLInputElement).type === 'text';
      const mod = e.ctrlKey || e.metaKey;
      let handled = true;
      if (e.code === 'Space' && !typing && !(t instanceof HTMLButtonElement)) spaceDown = true;
      else if (e.key === 'Escape') { if (typing) (t as HTMLInputElement).blur(); else if (menu) menu = ''; else if (poly.length) cancelPoly(); else requestClose(); }
      else if (typing) handled = false;
      else if (e.key === 'Enter' && poly.length) finishPoly();
      else if (mod && e.key.toLowerCase() === 'z') { if (e.shiftKey) redo(); else undo(); }
      else if (mod && e.key.toLowerCase() === 'y') redo();
      else if (mod && e.key === '0') resetView();
      else if (mod && (e.key === '=' || e.key === '+')) zoomMiddle(1.25);
      else if (mod && (e.key === '-' || e.key === '_')) zoomMiddle(0.8);
      else if (!mod && !e.altKey) {
        const lower = e.key.toLowerCase();
        const hit = TOOLS.find(x => x.key.toLowerCase() === lower);
        if (hit) choose(hit.id); else if (lower === 's') toggleMenu('shape'); else if (lower === 'r') toggleMenu('ruler'); else handled = false;
      } else handled = false;
      if (handled) { e.preventDefault(); e.stopPropagation(); }
    };
    const outside = (e: PointerEvent) => { if (menu && !(e.target as Element).closest('.menu, .menubtn')) menu = ''; };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('keyup', keyUp, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      watch.disconnect();
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('keyup', keyUp, true);
      clearTimeout(noticeTimer);
      root?.remove();
    };
  });
</script>

{#snippet toolBtn(t: (typeof TOOLS)[number])}
  <button class="dp-btn tool" class:on={tool === t.id} onclick={() => choose(t.id)} aria-pressed={tool === t.id} aria-label={t.label} title="{t.label} ({t.key})">
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={t.d} /></svg>
  </button>
{/snippet}

<!-- A handle of a ruler: a ring (with a cross when it moves the whole ruler) -->
{#snippet handle(x: number, y: number, col: string, plus: boolean, down: (e: PointerEvent) => void)}
  <g class="hd" role="presentation" onpointerdown={down}>
    <circle cx={x} cy={y} r={hr * 1.6} fill="transparent" />
    <circle cx={x} cy={y} r={hr} fill="#fff" stroke={col} stroke-width="2" />
    {#if plus}<path d="M{x - hr * 0.55} {y}h{hr * 1.1}M{x} {y - hr * 0.55}v{hr * 1.1}" stroke={col} stroke-width="2" fill="none" />{/if}
  </g>
{/snippet}

<div class="dp" class:space={spaceDown} style:--u={ui} bind:this={root} role="dialog" aria-modal="true" aria-label="Draw together">
  <div class="stage" bind:this={stage} style:width="{W * k}px" style:height="{H * k}px"
    style:left="{(box.w - W * k) / 2 + ox}px" style:top="{(box.h - H * k) / 2 + oy}px"
    style:image-rendering={k * window.devicePixelRatio > 1 ? 'pixelated' : 'auto'}
    onpointerdown={down} onpointermove={move} onpointerup={up} onpointercancel={up} role="presentation">
    {#each layers as l, i (l.id)}
      <canvas use:reg={l.id} width={W} height={H} style:z-index={i * 2 + 1} style:display={l.visible ? 'block' : 'none'}></canvas>
    {/each}
    <!-- The stroke being drawn, above the layer it is for; its opacity is the stroke's -->
    <canvas bind:this={live} width={W} height={H} style:z-index={activeIndex * 2 + 2} style:opacity={opacity / 100} class="live"></canvas>


    <!-- The rulers: guides over the page, each with handles to move it (they are not part of the picture) -->
    {#if ruler !== 'off' || sym !== 'off'}
      <svg class="guides" viewBox="0 0 {W} {H}" aria-hidden="true">
        {#each parLines as l}<line {...l} stroke={rulerColor} stroke-width="1" stroke-opacity="0.5" />{/each}
        {#each parRings as r}<circle cx={rCirc.c.x} cy={rCirc.c.y} {r} fill="none" stroke={rulerColor} stroke-width="1" stroke-opacity="0.5" />{/each}
        {#each parEllipses as f}<ellipse cx={rEll.c.x} cy={rEll.c.y} rx={rEll.rx * f} ry={rEll.ry * f} transform="rotate({rEll.rot * 180 / Math.PI} {rEll.c.x} {rEll.c.y})" fill="none" stroke={rulerColor} stroke-width="1" stroke-opacity="0.5" />{/each}
        {#if sym !== 'off'}
          {#if sym === 'radial'}
            {#each SPOKES as a}
              <line x1={sC.x} y1={sC.y} x2={sC.x + Math.cos(a) * far * 2} y2={sC.y + Math.sin(a) * far * 2} stroke={symColor} stroke-width="2" stroke-dasharray="10 6" />
            {/each}
          {:else}
            <line x1={sC.x} y1={-far} x2={sC.x} y2={far * 2} stroke={symColor} stroke-width="2" stroke-dasharray="10 6" />
            {#if sym === 'quad'}<line x1={-far} y1={sC.y} x2={far * 2} y2={sC.y} stroke={symColor} stroke-width="2" stroke-dasharray="10 6" />{/if}
          {/if}
          {@render handle(sC.x, sC.y, symColor, true, grabSym)}
        {/if}
        {#if ruler === 'line'}
          {@const l = ext(rLine.a, rLine.b)}
          <line {...l} stroke={rulerColor} stroke-width="2" />
          {@render handle(rLine.a.x, rLine.a.y, rulerColor, false, e => grabLine(e, 'a'))}
          {@render handle(rLine.b.x, rLine.b.y, rulerColor, false, e => grabLine(e, 'b'))}
          {@render handle((rLine.a.x + rLine.b.x) / 2, (rLine.a.y + rLine.b.y) / 2, rulerColor, true, grabLineMid)}
        {:else if ruler === 'circle'}
          <circle cx={rCirc.c.x} cy={rCirc.c.y} r={rCirc.r} fill="none" stroke={rulerColor} stroke-width="2" />
          {@render handle(rCirc.c.x, rCirc.c.y, rulerColor, true, e => grabCenter(e, rCirc))}
          {@render handle(rCirc.c.x + Math.cos(rCirc.ang) * rCirc.r, rCirc.c.y + Math.sin(rCirc.ang) * rCirc.r, rulerColor, false, grabRadius)}
        {:else if ruler === 'ellipse'}
          <ellipse cx={rEll.c.x} cy={rEll.c.y} rx={rEll.rx} ry={rEll.ry} transform="rotate({rEll.rot * 180 / Math.PI} {rEll.c.x} {rEll.c.y})" fill="none" stroke={rulerColor} stroke-width="2" />
          <line x1={ellH.y.x} y1={ellH.y.y} x2={ellH.r.x} y2={ellH.r.y} stroke={rulerColor} stroke-width="2" />
          {@render handle(rEll.c.x, rEll.c.y, rulerColor, true, e => grabCenter(e, rEll))}
          {@render handle(ellH.x.x, ellH.x.y, rulerColor, false, grabEllX)}
          {@render handle(ellH.y.x, ellH.y.y, rulerColor, false, grabEllY)}
          {@render handle(ellH.r.x, ellH.r.y, rulerColor, false, grabEllRot)}
        {:else if ruler === 'radial'}
          {#each showLines ? RAYS : [] as a}
            {@const l = ext(rRad.c, { x: rRad.c.x + Math.cos(a), y: rRad.c.y + Math.sin(a) })}
            <line {...l} stroke={rulerColor} stroke-width="1" stroke-opacity="0.5" />
          {/each}
          {@render handle(rRad.c.x, rRad.c.y, rulerColor, true, e => grabCenter(e, rRad))}
        {/if}
      </svg>
    {/if}
  </div>

  <div class="topbar">
    <button class="dp-btn top" disabled={exporting} title="Send the drawing to the chat, as you (hidden layers are left out)" onclick={() => exportPage('chat')}>Send to chat</button>
    <button class="dp-btn top" disabled={exporting} title="Save the drawing on this device (hidden layers are left out)" onclick={() => exportPage('save')}>Save</button>
    <button class="dp-btn close" onclick={requestClose} aria-label="Close drawing" title="Close (Esc)">
      {armed ? 'Close without saving' : 'Close'}
    </button>
  </div>

  <!-- Left: color, opacity, size; under them the palette -->
  <div class="leftcol">
    <div class="panel left" role="group" aria-label="Color, opacity and size">
      <div class="sq" style:--hue={h} onpointerdown={dragSquare} role="slider" tabindex="0" aria-label="Color saturation and brightness" aria-valuenow={Math.round(s * 100)}>
        <span class="knob" style:left="{s * 100}%" style:top="{(1 - v) * 100}%"></span>
      </div>
      <input class="hue" type="range" min="0" max="360" step="1" bind:value={h} aria-label="Hue" />
      <div class="hexrow">
        <span class="swatch" style:background={hex}></span>
        <input bind:this={hexEl} class="hex" type="text" value={hexText} oninput={e => typeHex(e.currentTarget.value)} maxlength="7" spellcheck="false" autocomplete="off" aria-label="Color as hex" />
      </div>
      <label class="slide"><span>Opacity</span><b>{opacity}%</b>
        <input type="range" min="1" max="100" step="1" bind:value={opacity} />
      </label>
      <label class="slide" onpointerenter={showSize} onpointerleave={() => { if (!sizeHeld) sizeAt = null; }} onpointerdown={holdSize} onfocusin={showSize} onfocusout={() => (sizeAt = null)}><span>Size</span><b>{size}px</b>
        <input type="range" min="1" max="100" step="1" bind:value={size} />
      </label>
    </div>
    <div class="panel palette" role="group" aria-label="Color palette">
      <div class="colors" role="group" aria-label="Last used colors">
        {#each { length: RECENT_MAX } as _, i}
          {@const c = recent[i]}
          {#if c}
            <button class="chip" class:on={hex === c} style:background={c} aria-label="Last used {c}" title={c} onclick={() => typeHex(c)}></button>
          {:else}
            <span class="chip none" title="Colors you draw with show here"></span>
          {/if}
        {/each}
      </div>
      <hr />
      <div class="colors" role="group" aria-label="Common colors">
        {#each PALETTE as [c, name] (c)}
          <button class="chip" class:on={hex === c} style:background={c} aria-label={name} title={name} onclick={() => typeHex(c)}></button>
        {/each}
      </div>
      <button class="dp-btn clearlayer" title="Erase the layer you are on, for everyone (Ctrl+Z brings it back)" onclick={clearLayer}>Clear layer</button>
    </div>
  </div>

  {#if sizeAt}
    <!-- A brush paints twice as wide as the size; `k` is screen pixels for one page pixel, so this follows the zoom -->
    {@const across = Math.max(1, (tool === 'brush' ? size * 2 : size) * k)}
    <div class="sizeview" aria-hidden="true" style:left="{sizeAt.x}px" style:top="{sizeAt.y}px" style:width="{across}px" style:height="{across}px" style:background={tool === 'erase' ? '#fff' : hex}></div>
  {/if}

  <!-- Bottom: tools -->
  <div class="tools" role="toolbar" aria-label="Tools">
    {#each TOOLS_A as t (t.id)}
      {#if t.id !== 'brush'}{@render toolBtn(t)}{:else}
        <!-- Brushes: a menu above the button -->
        <div class="menuwrap">
          <button class="dp-btn tool menubtn" class:on={tool === 'brush'} onclick={() => { const open = menu !== 'brush'; choose('brush'); if (open) menu = 'brush'; }} aria-haspopup="true" aria-expanded={menu === 'brush'} aria-label="Brush" title="Brush (B)">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={t.d} /></svg>
          </button>
          {#if menu === 'brush'}
            <div class="menu" role="group" aria-label="Brushes">
              <b class="mh">Brushes</b>
              <div class="brushes">
                {#each BRUSHES as b (b.id)}
                  <button class="cell brush" class:on={brush === b.id} aria-pressed={brush === b.id} onclick={() => pickBrush(b.id)}>
                    <canvas use:sample={b.id} width="92" height="36" aria-hidden="true"></canvas><span>{b.label}</span>
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      {/if}
    {/each}

    <!-- Shapes: a menu above the button; choosing a shape closes it -->
    <div class="menuwrap">
      <button class="dp-btn tool menubtn" class:on={tool === 'shape'} onclick={() => toggleMenu('shape')} aria-haspopup="true" aria-expanded={menu === 'shape'} aria-label="Shapes" title="Shapes (S)">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 4H4v11h5" /><circle cx="15" cy="15" r="5.5" /></svg>
      </button>
      {#if menu === 'shape'}
        <div class="menu" role="group" aria-label="Shape tool">
          <b class="mh">Shape Tool</b>
          <div class="grid" style:--cols="4">
            <button class="cell txt" class:on={tool !== 'shape'} onclick={() => pickShape('off')}>OFF</button>
            {#each SHAPES as sh (sh.id)}
              <button class="cell" class:on={tool === 'shape' && shape === sh.id} onclick={() => pickShape(sh.id)} aria-label={sh.label} title={sh.label}>
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={sh.d} /></svg>
              </button>
            {/each}
          </div>
        </div>
      {/if}
    </div>

    <!-- Rulers and symmetry rulers -->
    <div class="menuwrap">
      <button class="dp-btn tool menubtn" class:on={ruler !== 'off' || sym !== 'off'} onclick={() => toggleMenu('ruler')} aria-haspopup="true" aria-expanded={menu === 'ruler'} aria-label="Rulers" title="Rulers (R)">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 17.5L17.5 3.5l3 3-14 14z" /><path d="M8 13l2 2M11 10l1.5 1.5M14 7l2 2" /></svg>
      </button>
      {#if menu === 'ruler'}
        <div class="menu" role="group" aria-label="Rulers">
          <b class="mh">Ruler</b>
          <div class="grid" style:--cols="5">
            <button class="cell txt" class:on={ruler === 'off'} onclick={() => pickRuler('off')}>OFF</button>
            {#each RULERS as r (r.id)}
              <button class="cell" class:on={ruler === r.id} onclick={() => pickRuler(r.id)} aria-label={r.label} title={r.label}>
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={r.d} /></svg>
              </button>
            {/each}
          </div>
          {#if ruler !== 'off'}
            <div class="crow">
              <span>Show parallel lines</span>
              <button class="switch" class:on={showLines} role="switch" aria-checked={showLines} aria-label="Show parallel lines" onclick={() => (showLines = !showLines)}><span></span></button>
            </div>
            <button class="dp-btn rbtn" onclick={resetRuler}>Reset</button>
          {/if}
          <b class="mh">Symmetry Ruler</b>
          <div class="grid" style:--cols="5">
            <button class="cell txt" class:on={sym === 'off'} onclick={() => pickSym('off')}>OFF</button>
            {#each SYMS as r (r.id)}
              <button class="cell" class:on={sym === r.id} onclick={() => pickSym(r.id)} aria-label={r.label} title={r.label}>
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={r.d} /></svg>
              </button>
            {/each}
          </div>
          <b class="mh">Ruler Color</b>
          <label class="crow"><span>Ruler</span><input type="color" bind:value={rulerColor} /></label>
          <label class="crow"><span>Symmetry Ruler</span><input type="color" bind:value={symColor} /></label>
        </div>
      {/if}
    </div>

    {#each TOOLS_B as t (t.id)}{@render toolBtn(t)}{/each}
    <span class="sep"></span>
    <button class="dp-btn tool" onclick={undo} disabled={!undoN} aria-label="Undo" title="Undo (Ctrl+Z)">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 7L4 12l5 5M4 12h10a6 6 0 0 1 0 12" transform="translate(0 -3)" /></svg>
    </button>
    <button class="dp-btn tool" onclick={redo} disabled={!redoN} aria-label="Redo" title="Redo (Ctrl+Shift+Z)">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 7l5 5-5 5M20 12H10a6 6 0 0 0 0 12" transform="translate(0 -3)" /></svg>
    </button>
  </div>

  <!-- Bottom left: the zoom (a click puts the page back to fit the window) -->
  <button class="dp-btn pill zoomp" onclick={resetView} aria-label="Reset zoom" title="Reset zoom (Ctrl+0). Ctrl + scroll zooms">{Math.round(k * 100)}%</button>

  <!-- Bottom right: layers -->
  <div class="layers">
    {#if layersOpen}
      <div class="panel list" role="group" aria-label="Layers">
        <div class="lhead">
          <b>Layers</b>
          <button class="dp-btn mini" onclick={addLayer} aria-label="Add a layer" title="Add a layer">+</button>
        </div>
        <ul>
          {#each shownList as l (l.id)}
            <li class:on={l.id === activeId} class:dragging={drag?.id === l.id} data-layer={l.id} onpointerdown={e => dragLayer(e, l.id)}>
              <button class="dp-btn mini eye" class:off={!l.visible} onclick={() => toggleLayer(l.id)} aria-pressed={l.visible} aria-label={l.visible ? `Hide ${l.name}` : `Show ${l.name}`} title={l.visible ? 'Hide' : 'Show'}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />{#if !l.visible}<path d="M4 4l16 16" />{/if}</svg>
              </button>
              <button class="name" title="Drag to reorder" onkeydown={e => layerKey(e, l.id)} onclick={() => { if (Date.now() - dragEnded > 200) activeId = l.id; }} aria-current={l.id === activeId}>{l.name}</button>
              <button class="dp-btn mini" onclick={() => removeLayer(l.id)} aria-label={layers.length === 1 ? `Clear ${l.name}` : `Delete ${l.name}`} title={layers.length === 1 ? 'Clear' : 'Delete'}>&#215;</button>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
    <button class="dp-btn pill" onclick={() => (layersOpen = !layersOpen)} aria-expanded={layersOpen}>Layers</button>
  </div>

  {#if notice}<p class="notice" role="status">{notice}</p>{/if}
</div>

<style>
  /* A white page in any theme: these colors are the page's, not the app's */
  .dp { position: fixed; inset: var(--titlebar-h, 0px) 0 0 0; z-index: 1000; background: #313131; color: #1d1d24; font-size: 13px; overflow: hidden; touch-action: none; user-select: none; -webkit-user-select: none; }
  /* The page itself: its own size in pixels, moved and scaled as the view says. Outside it the window is black. */
  .stage { position: absolute; z-index: 0; isolation: isolate; background: #fff; cursor: crosshair; touch-action: none; }
  .dp.space .stage { cursor: grab; }
  .stage canvas { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .stage canvas.live { display: block; }
  .guides { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 1000; pointer-events: none; overflow: hidden; }
  .guides :global(line), .guides :global(circle), .guides :global(ellipse), .guides :global(path) { vector-effect: non-scaling-stroke; }
  .guides :global(.hd) { pointer-events: all; cursor: move; touch-action: none; }

  .panel { position: absolute; z-index: 10; background: #fff; border: 1px solid #cfcfd8; box-shadow: 0 4px 18px rgb(0 0 0 / 0.14); padding: 10px; }
  .leftcol { position: absolute; z-index: 10; top: 12px; left: 12px; width: 200px; transform: scale(var(--u, 1)); transform-origin: top left; display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
  .leftcol .panel { position: static; pointer-events: auto; }
  .left { display: flex; flex-direction: column; gap: 10px; }
  .palette hr { height: 1px; margin: 8px 0; border: 0; background: #cfcfd8; }
  .colors { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
  .chip { height: 24px; margin: 0; padding: 0; border: 1px solid #cfcfd8; border-radius: 0; cursor: pointer; }
  .chip.on { outline: 2px solid #3b6cf4; outline-offset: 1px; }
  .clearlayer { width: 100%; height: 30px; margin-top: 10px; border-color: #cfcfd8; font-weight: 600; }
  .chip.none { border-style: dashed; background: #f4f4f8; cursor: default; }
  .sq { position: relative; height: 130px; cursor: pointer; touch-action: none; border: 1px solid #cfcfd8;
    background: linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, hsl(var(--hue), 100%, 50%)); }
  .knob { position: absolute; width: 12px; height: 12px; margin: -6px 0 0 -6px; border: 2px solid #fff; box-shadow: 0 0 0 1px #000; border-radius: 50%; pointer-events: none; }
  .hue { -webkit-appearance: none; appearance: none; width: 100%; height: 12px; margin: 0; padding: 0; border: 1px solid #cfcfd8; background: linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00); cursor: pointer; }
  .hue::-webkit-slider-thumb { -webkit-appearance: none; width: 8px; height: 16px; background: #fff; border: 1px solid #000; border-radius: 0; }
  .hue::-moz-range-thumb { width: 8px; height: 16px; background: #fff; border: 1px solid #000; border-radius: 0; }
  .hexrow { display: flex; align-items: center; gap: 8px; }
  .swatch { flex: none; width: 28px; height: 28px; border: 1px solid #cfcfd8; }
  .hex { flex: 1; min-width: 0; width: auto; height: 28px; padding: 0 8px; margin: 0; box-sizing: border-box; font: inherit; color: #1d1d24; background: #f4f4f8; border: 1px solid #cfcfd8; border-radius: 0; }
  .slide { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; font-weight: 600; color: #555560; margin: 0; }
  .slide b { font-weight: 600; color: #1d1d24; font-variant-numeric: tabular-nums; }
  .slide input { grid-column: 1 / -1; width: 100%; margin: 0; padding: 0; accent-color: #3b6cf4; }

  .tools { position: absolute; z-index: 10; left: 50%; bottom: 14px; transform: translateX(-50%) scale(var(--u, 1)); transform-origin: bottom center; display: flex; align-items: center; gap: 4px; padding: 6px; background: #fff; border: 1px solid #cfcfd8; box-shadow: 0 4px 18px rgb(0 0 0 / 0.14); }
  .menuwrap { position: relative; display: flex; }
  .menu { position: absolute; z-index: 20; bottom: calc(100% + 16px); left: 50%; transform: translateX(-50%); display: flex; flex-direction: column; gap: 8px; padding: 10px; white-space: nowrap; background: #fff; border: 1px solid #cfcfd8; box-shadow: 0 4px 18px rgb(0 0 0 / 0.18); }
  .menu::after { content: ''; position: absolute; top: 100%; left: 50%; margin-left: -7px; border: 7px solid transparent; border-top-color: #fff; }
  .mh { font-weight: 600; color: #555560; }
  .grid { display: grid; grid-template-columns: repeat(var(--cols, 4), 46px); gap: 4px; }
  .brushes { display: grid; grid-template-columns: repeat(2, 104px); gap: 4px; }
  .cell.brush { height: auto; flex-direction: column; padding: 4px; font-size: 12px; }
  .cell.brush canvas { background: #fff; }
  .cell { height: 42px; display: inline-flex; align-items: center; justify-content: center; padding: 0; font: inherit; font-weight: 600; color: #1d1d24; background: #f4f4f8; border: 1px solid transparent; border-radius: 0; cursor: pointer; }
  .cell:hover { background: #e8e8f0; }
  .cell.on { background: #3b6cf4; color: #fff; }
  .crow { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin: 0; }
  .rbtn { height: 30px; border-color: #cfcfd8; background: #f4f4f8; }
  /* The same switch as the rest of the app (a button with a knob), in the page's own colors */
  .switch { flex: none; position: relative; width: 40px; height: 22px; padding: 0; border-radius: 11px; background: #c4c4cf; border: 1px solid #c4c4cf; cursor: pointer; }
  .switch span { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / 0.3); transition: transform 120ms; }
  .switch.on { background: #3b6cf4; border-color: #3b6cf4; }
  .switch.on span { transform: translateX(18px); }
  .crow input { width: 44px; height: 26px; padding: 0; border: 1px solid #cfcfd8; background: none; cursor: pointer; }
  .sep { width: 1px; align-self: stretch; margin: 2px 4px; background: #dcdce4; }

  .dp-btn { display: inline-flex; align-items: center; justify-content: center; color: #1d1d24; background: #f4f4f8; border: 1px solid transparent; border-radius: 0; font: inherit; cursor: pointer; }
  .dp-btn:hover:not(:disabled) { background: #e8e8f0; }
  .dp-btn:disabled { opacity: 0.35; cursor: default; }
  .dp-btn.tool { width: 40px; height: 40px; padding: 0; }
  .dp-btn.tool.on { background: #3b6cf4; color: #fff; }
  .topbar { position: absolute; z-index: 10; top: 12px; right: 12px; display: flex; gap: 8px; transform: scale(var(--u, 1)); transform-origin: top right; }
  .top, .close { height: 32px; padding: 0 14px; border-color: #cfcfd8; background: #fff; }
  .top:disabled { opacity: 0.5; cursor: default; }

  .layers { position: absolute; z-index: 10; right: 14px; bottom: 14px; transform: scale(var(--u, 1)); transform-origin: bottom right; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
  .zoomp { position: absolute; z-index: 10; left: 14px; bottom: 14px; min-width: 64px; transform: scale(var(--u, 1)); transform-origin: bottom left; font-variant-numeric: tabular-nums; }
  .pill { height: 34px; padding: 0 18px; border-color: #cfcfd8; background: #fff; box-shadow: 0 4px 18px rgb(0 0 0 / 0.14); }
  .list { position: static; width: 250px; max-height: 300px; display: flex; flex-direction: column; gap: 6px; }
  .lhead { display: flex; align-items: center; justify-content: space-between; }
  .list ul { list-style: none; margin: 0; padding: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
  .list li { display: flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid transparent; }
  .list li.on { background: #e9efff; border-color: #b9c9fb; }
  .name { flex: 1; min-width: 0; padding: 4px 6px; text-align: left; font: inherit; color: inherit; background: none; border: 0; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mini { width: 24px; height: 24px; padding: 0; background: transparent; font-size: 14px; line-height: 1; }
  .eye.off { opacity: 0.45; }

  .notice { position: absolute; z-index: 11; left: 50%; bottom: 76px; transform: translateX(-50%) scale(var(--u, 1)); transform-origin: bottom center; margin: 0; padding: 6px 12px; color: #fff; background: rgb(20 20 28 / 0.88); font-size: 12px; pointer-events: none; }
  .list li { touch-action: none; cursor: grab; }
  .list li.dragging { cursor: grabbing; opacity: 0.7; outline: 2px solid #3b8bf5; }
  .sizeview { position: absolute; z-index: 30; transform: translateY(-50%); border-radius: 50%; box-shadow: 0 0 0 1px #fff, 0 0 0 2px #1d1d24; pointer-events: none; }
</style>
