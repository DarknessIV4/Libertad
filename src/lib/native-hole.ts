// The phone's video is a native view. It sits UNDER the page, and the page has a hole where the picture is, so the page can
// draw its controls ON the picture (a native view on top of the page would hide them). This opens and moves that hole:
// the root gets the class `vlc-hole` and the rectangle in CSS variables, and app.css cuts the hole out of #app.
export interface HoleRect { x: number; y: number; w: number; h: number }

const VARS = ['--hole-x', '--hole-y', '--hole-w', '--hole-h'];

// A rectangle opens (or moves) the hole; null closes it
export function setHole(rect: HoleRect | null, doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  const root = doc?.documentElement;
  if (!root) return;
  if (!rect) {
    root.classList.remove('vlc-hole');
    for (const v of VARS) root.style.removeProperty(v);
    return;
  }
  root.style.setProperty('--hole-x', `${Math.round(rect.x)}px`);
  root.style.setProperty('--hole-y', `${Math.round(rect.y)}px`);
  root.style.setProperty('--hole-w', `${Math.round(rect.w)}px`);
  root.style.setProperty('--hole-h', `${Math.round(rect.h)}px`);
  root.classList.add('vlc-hole');
}
