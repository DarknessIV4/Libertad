import { ui } from './ui.svelte.ts';

// Right-click (or hold, on a phone) on a screen button opens the sound menu of the share, while the screen is being shared.
// Without a share running nothing happens here, and the system's own menu is left alone.
export function soundMenu(e: MouseEvent, sharingScreen: boolean): void {
  if (!sharingScreen) return;
  e.preventDefault();
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  ui.shareSound = { x: r.left + r.width / 2, y: r.top };
}
