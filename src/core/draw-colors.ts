// The color palette of Draw Together (DrawPage.svelte): the common colors, and the last ones this person drew with.

export const PALETTE: readonly [hex: string, name: string][] = [
  ['#000000', 'Black'], ['#808080', 'Gray'], ['#c0c0c0', 'Light gray'], ['#ffffff', 'White'],
  ['#e53935', 'Red'], ['#fb8c00', 'Orange'], ['#fdd835', 'Yellow'], ['#8d5524', 'Brown'],
  ['#43a047', 'Green'], ['#8bc34a', 'Lime'], ['#009688', 'Teal'], ['#29b6f6', 'Sky blue'],
  ['#1e63d6', 'Blue'], ['#1a237e', 'Navy'], ['#8e24aa', 'Purple'], ['#f06292', 'Pink']
];
export const RECENT_MAX = 4;

// The list after drawing with `color`: it goes first, once, and the oldest falls off
export const addRecent = (list: readonly string[], color: string): string[] => [color, ...list.filter(c => c !== color)].slice(0, RECENT_MAX);

// What was saved, without anything that is not a color
export function cleanRecent(v: unknown): string[] {
  const list = Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/.test(c)) : [];
  return [...new Set(list)].slice(0, RECENT_MAX);
}
