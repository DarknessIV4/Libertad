// Small helpers shared by the theme presets (Settings > Appearance) and the profile presets (right-click on the
// profile card): a name the person types, and the id a preset keeps its files under.

export const MAX_PRESET_NAME = 40;

// What was typed, as one tidy line of at most MAX_PRESET_NAME characters ('' when there is nothing)
export const cleanPresetName = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, MAX_PRESET_NAME) : '';

export const newPresetId = (): string => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// "Preset 3": the first number no preset of that name uses yet. Offered when saving, and used when the name is left empty.
export function defaultPresetName(taken: string[], word = 'Preset'): string {
  const used = new Set(taken.map(n => n.toLowerCase()));
  let i = 1;
  while (used.has(`${word} ${i}`.toLowerCase())) i++;
  return `${word} ${i}`;
}
