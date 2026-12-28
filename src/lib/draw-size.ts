// Draw Together: the size of the page the host draws on, in pixels. The menu offers a few usual sizes; "Screen" is the window's own size,
// which is the page that fills the window with nothing left over.
export const DRAW_MIN = 64;
export const DRAW_MAX = 8192;

export interface DrawPreset { value: string; label: string; w: number; h: number }

export const DRAW_PRESETS: DrawPreset[] = [
  { value: '1:1', label: '1:1', w: 1080, h: 1080 },
  { value: '16:9', label: '16:9', w: 1600, h: 900 },
  { value: '9:16', label: '9:16', w: 900, h: 1600 },
  { value: 'hd', label: 'HD', w: 1920, h: 1080 },
  { value: '2k', label: '2K', w: 2560, h: 1440 },
  { value: '4k', label: '4K', w: 3840, h: 2160 }
];

// A side typed in: a whole number between the smallest and the largest page (anything else becomes the fallback)
export function clampSide(n: unknown, fallback = 1920): number {
  const x = Math.round(Number(n));
  if (!Number.isFinite(x) || x <= 0) return fallback;
  return Math.min(DRAW_MAX, Math.max(DRAW_MIN, x));
}

// The room a page has in this window: the whole window, less the title bar
export function screenSize(): { w: number; h: number } {
  const bar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--titlebar-h')) || 0;
  return { w: clampSide(window.innerWidth), h: clampSide(window.innerHeight - bar, 1080) };
}

// Which entry of the drop-down a size is: a preset, the screen, or "custom"
export function presetFor(w: number, h: number): string {
  const hit = DRAW_PRESETS.find(p => p.w === w && p.h === h);
  if (hit) return hit.value;
  const s = screenSize();
  return s.w === w && s.h === h ? 'screen' : 'custom';
}

export function sizeOf(value: string): { w: number; h: number } | null {
  if (value === 'screen') return screenSize();
  const p = DRAW_PRESETS.find(x => x.value === value);
  return p ? { w: p.w, h: p.h } : null;
}
