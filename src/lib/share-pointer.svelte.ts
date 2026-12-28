// The page side of pointing at a shared screen (core/share-pointer.ts): the gesture on a picture someone else shares,
// and the green pointers drawn over our own. Plain DOM, because the same code runs in pop-out windows.
import { share } from './share.svelte.ts';
import { pictureBox, pointIn, type Box, type PointerAt } from '../core/share-pointer.ts';
import { load, save } from './storage.ts';

// session: whose screen the picture is; own: it is ours. null: not a shared screen
export type PointTarget = { session: number; own: boolean } | null;

const STYLE_ID = 'libertad-pointing';
// While pointing, the controls that normally come up under the mouse stay away
const CSS = `.pointing, .pointing * { cursor: crosshair !important; }
.pointing .hud, .pointing .corner, .pointing .yt-hud, .pointing .yt-bar, .pointing .yt-big { opacity: 0 !important; visibility: hidden !important; }`;

function addStyle(d: Document): void {
  if (d.getElementById(STYLE_ID)) return;
  const style = d.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  d.head.appendChild(style);
}

const boxOf = (node: HTMLElement): Box | null => {
  const video = node.querySelector('video');
  return video ? pictureBox(video.getBoundingClientRect(), video.videoWidth, video.videoHeight) : null;
};

// The first time a person watches a shared screen, the picture is dimmed with a note on how to point. Any click on it or
// key press dismisses it for good: one flag for the whole app (calls, groups and servers, pop-out windows too)
const HINT_KEY = 'libertad.pointHintSeen';
const HINT_TEXT = 'Hold Shift and Right Click to Point on the screen';
let hintSeen = load<{ seen?: boolean }>(HINT_KEY, {}).seen === true;
const hints = new Set<{ el: HTMLElement; off: () => void }>();

function dismissHints(): void {
  if (!hintSeen) { hintSeen = true; save(HINT_KEY, { seen: true }); }
  for (const h of [...hints]) h.off();
}

// Shown once the picture has a size (not over "Connecting..."), removed with the gesture
function pointHint(node: HTMLElement): () => void {
  if (hintSeen) return () => {};
  const d = node.ownerDocument, w = d.defaultView!;
  let shown: { el: HTMLElement; off: () => void } | null = null;
  const show = () => {
    const el = d.createElement('div');
    el.dataset.pointHint = '';
    el.setAttribute('role', 'note');
    el.style.cssText = 'position:absolute;inset:0;z-index:5;display:flex;align-items:center;justify-content:center;padding:16px;background:rgb(0 0 0 / 0.6);cursor:pointer';
    const box = d.createElement('span');
    box.textContent = HINT_TEXT;
    box.style.cssText = 'max-width:320px;padding:10px 16px;text-align:center;border-radius:var(--r-menu,0px);background:color-mix(in srgb, var(--bg-2, #1a1b1f) 85%, transparent);border:1px solid var(--line-strong, #3a3c42);color:var(--text, #e6e7ea);font:600 14px/20px var(--font, system-ui, sans-serif);box-shadow:var(--shadow-pop, none)';
    el.appendChild(box);
    // The click is not passed on to the picture under it
    const click = (e: Event) => { e.stopPropagation(); dismissHints(); };
    el.addEventListener('pointerdown', click);
    el.addEventListener('click', e => e.stopPropagation());
    const key = () => dismissHints();
    w.addEventListener('keydown', key, true);
    const off = () => {
      w.removeEventListener('keydown', key, true);
      el.remove();
      hints.delete(entry);
      shown = null;
    };
    const entry = { el, off };
    node.appendChild(el);
    hints.add(entry);
    shown = entry;
  };
  const watch = setInterval(() => {
    if (hintSeen) { clearInterval(watch); return; }
    if (!shown && boxOf(node)) { show(); clearInterval(watch); }
  }, 400);
  return () => { clearInterval(watch); shown?.off(); };
}

// Shift + right button, held: the position goes to the sharer until either is let go
function gesture(node: HTMLElement, session: number): () => void {
  const w = node.ownerDocument.defaultView!;
  addStyle(node.ownerDocument);
  let pointer: number | null = null;
  let endedAt = 0;

  const send = (e: PointerEvent) => {
    const box = boxOf(node), r = node.getBoundingClientRect();
    // A zoomed picture reaches past its panel; only what can be seen can be pointed at
    const seen = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    share.point(session, box && seen ? pointIn(box, e.clientX, e.clientY) : null);
  };
  const end = () => {
    if (pointer === null) return;
    if (node.hasPointerCapture(pointer)) node.releasePointerCapture(pointer);
    pointer = null;
    endedAt = Date.now();
    node.classList.remove('pointing');
    share.point(session, null);
  };
  const down = (e: PointerEvent) => {
    if (e.button !== 2 || !e.shiftKey || e.pointerType === 'touch') return;
    dismissHints();
    // Cancelling the press also keeps the mouse events (which wake the controls) from following it
    e.preventDefault();
    e.stopPropagation();
    pointer = e.pointerId;
    try { node.setPointerCapture(pointer); } catch { /* the pointer is gone */ }
    node.classList.add('pointing');
    send(e);
  };
  const move = (e: PointerEvent) => {
    if (e.pointerId !== pointer) return;
    e.stopPropagation();
    if (!(e.buttons & 2) || !e.shiftKey) end(); else send(e);
  };
  const up = (e: PointerEvent) => { if (e.pointerId === pointer) { e.stopPropagation(); end(); } };
  // The stream's menu must not open. Windows asks for it after the button is let go, when Shift may be up already
  const menu = (e: MouseEvent) => {
    if (!e.shiftKey && pointer === null && Date.now() - endedAt > 300) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const key = (e: KeyboardEvent) => { if (e.key === 'Shift') end(); };

  const stopHint = pointHint(node);
  node.addEventListener('pointerdown', down, true);
  node.addEventListener('pointermove', move, true);
  node.addEventListener('pointerup', up, true);
  node.addEventListener('pointercancel', end, true);
  node.addEventListener('contextmenu', menu, true);
  w.addEventListener('keyup', key, true);
  w.addEventListener('blur', end);
  return () => {
    end();
    stopHint();
    node.removeEventListener('pointerdown', down, true);
    node.removeEventListener('pointermove', move, true);
    node.removeEventListener('pointerup', up, true);
    node.removeEventListener('pointercancel', end, true);
    node.removeEventListener('contextmenu', menu, true);
    w.removeEventListener('keyup', key, true);
    w.removeEventListener('blur', end);
  };
}

const ARROW = '<svg width="18" height="24" viewBox="0 0 18 24" style="display:block"><path d="M1 1v19l5-4.5 3.2 7.5 4-1.7-3.2-7.3H17z" fill="#22c55e" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';

// The viewers' pointers over our own picture, with their names above
function markers(node: HTMLElement): () => void {
  const d = node.ownerDocument;
  const layer = d.createElement('div');
  layer.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:6';
  node.appendChild(layer);
  const made = new Map<number, HTMLElement>();
  let list: { viewer: number; name: string; at: PointerAt }[] = [];

  const draw = () => {
    const box = boxOf(node), r = node.getBoundingClientRect();
    for (const [viewer, el] of made) if (!list.some(p => p.viewer === viewer)) { el.remove(); made.delete(viewer); }
    for (const p of list) {
      let el = made.get(p.viewer);
      if (!el) {
        el = d.createElement('div');
        el.dataset.pointer = String(p.viewer);
        el.style.cssText = 'position:absolute;width:0;height:0';
        el.innerHTML = `<span style="position:absolute;left:-4px;bottom:4px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 8px;border-radius:var(--r-pill,0px);background:#15803d;color:#fff;font:600 12px/16px system-ui,sans-serif"></span>${ARROW}`;
        layer.appendChild(el);
        made.set(p.viewer, el);
      }
      el.firstElementChild!.textContent = p.name;
      el.style.display = box ? '' : 'none';
      if (box) {
        el.style.left = `${box.left - r.left + p.at.x * box.width}px`;
        el.style.top = `${box.top - r.top + p.at.y * box.height}px`;
      }
    }
  };
  const stop = $effect.root(() => { $effect(() => { list = share.pointers; draw(); }); });
  const RO = d.defaultView!.ResizeObserver;
  const ro = new RO(draw);
  ro.observe(node);
  return () => { stop(); ro.disconnect(); layer.remove(); };
}

// Svelte action on the box around a picture (also called directly for a pop-out window's stage)
export function sharePointer(node: HTMLElement, target: PointTarget) {
  let key = '', off: (() => void) | null = null;
  const set = (t: PointTarget) => {
    const next = t ? `${t.own}:${t.session}` : '';
    if (next === key) return;
    off?.();
    off = null;
    key = next;
    if (t) off = t.own ? markers(node) : gesture(node, t.session);
  };
  set(target);
  return { update: set, destroy: () => set(null) };
}
