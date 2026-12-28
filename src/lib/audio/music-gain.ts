// The music volume slider (0 to 1) as the gain that is heard. A linear slider is far too loud at the bottom (0.1 is only -20 dB) and
// music at full scale is much hotter than a voice, so the slider is taken through a cubic (about -60 dB at the bottom, ears hear the
// steps as even) and its top is a gain of MUSIC_MAX: the slider's 100% is a normal level, not full scale.
export const MUSIC_MAX = 0.5;
// Where the slider stands for someone else's music until I move it (my own choice is kept for that person)
export const MUSIC_DEFAULT = 0.5;
export function musicGain(slider: number): number {
  const v = Math.max(0, Math.min(1, slider));
  return v * v * v * MUSIC_MAX;
}
