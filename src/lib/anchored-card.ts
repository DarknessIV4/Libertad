// Puts a profile card beside what was clicked, as the server's profile card does (ProfileCard.svelte): on the side toward the middle of the
// window, its top level with the row and moved up only as far as the window needs; a wide anchor low in the window opens it above; a narrow
// window shows it as a sheet at the bottom. Nothing is dimmed (except behind a sheet), a click outside closes it and the click still reaches
// what is under the pointer, and it follows the row when the list scrolls.
export interface Box { left: number; top: number; right: number; bottom: number }
export interface CardAnchor { box: Box; el?: Element }
export interface Placement { x: number; y: number; side: 'right' | 'left' | 'above'; sheet: boolean }

const GAP = 8, SIDE_GAP = 16, EDGE = 8, SHEET_BELOW = 560;

// The anchor of a click: the element that was clicked, or a point (from a menu)
export function anchorOf(at: Element | { x: number; y: number }): CardAnchor {
  const r = at instanceof Element ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y };
  return { box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom }, el: at instanceof Element ? at : undefined };
}

function measure(node: Element): number {
  const range = document.createRange();
  range.selectNodeContents(node);
  return range.getBoundingClientRect().width;
}

// What the card points at. A row as wide as the window leaves no room beside it, so the card goes beside the name in it, level with the row.
function boxOf(a: CardAnchor): Box {
  if (!a.el?.isConnected) return a.box;
  const row = a.el.getBoundingClientRect();
  if (row.width <= 360) return row;
  const name = a.el.querySelector('.label, .name, .pname, strong');
  const label = name?.getBoundingClientRect();
  if (!name || !label?.width) return row;
  return { left: label.left, right: label.left + Math.min(label.width, measure(name)), top: row.top, bottom: row.bottom };
}

export function anchoredCard(node: HTMLElement, opts: { at: CardAnchor; onplace: (p: Placement) => void; onclose: () => void }) {
  const place = () => {
    const vw = window.innerWidth, vh = window.innerHeight;
    if (vw < SHEET_BELOW) return opts.onplace({ x: 0, y: 0, side: 'right', sheet: true });
    const a = boxOf(opts.at), w = node.offsetWidth, h = node.offsetHeight;
    // The row scrolled out of sight: nothing left to point at
    if (opts.at.el?.isConnected && (a.bottom < 0 || a.top > vh)) return opts.onclose();
    let x: number, y: number, side: Placement['side'];
    if (a.right - a.left >= 160 && a.top > vh * 0.6) {
      side = 'above'; x = a.left; y = a.top - GAP - h;
    } else {
      const right = (a.left + a.right) / 2 < vw / 2;
      side = right ? 'right' : 'left';
      x = right ? a.right + SIDE_GAP : a.left - SIDE_GAP - w;
      if (right && x + w > vw - EDGE && a.left - SIDE_GAP - w >= EDGE) { x = a.left - SIDE_GAP - w; side = 'left'; }
      if (!right && x < EDGE && a.right + SIDE_GAP + w <= vw - EDGE) { x = a.right + SIDE_GAP; side = 'right'; }
      y = a.top;
    }
    opts.onplace({ x: Math.max(EDGE, Math.min(x, vw - w - EDGE)), y: Math.max(EDGE, Math.min(y, vh - h - EDGE)), side, sheet: false });
  };
  place();
  const ro = new ResizeObserver(place);
  ro.observe(node);
  // Scrolling anywhere but inside the card moves the row; follow it
  const scrolled = (e: Event) => { if (!node.contains(e.target as Node)) place(); };
  // Outside the card closes it; the click still reaches what is under the pointer
  const outside = (e: MouseEvent) => { if (!node.contains(e.target as Node)) opts.onclose(); };
  document.addEventListener('scroll', scrolled, true);
  window.addEventListener('resize', place);
  window.addEventListener('mousedown', outside, true);
  return {
    destroy() {
      ro.disconnect();
      document.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('mousedown', outside, true);
    }
  };
}
