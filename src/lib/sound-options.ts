// What the screen share's sound can be captured from, and the list the Share dialog and the screen button's menu show for it.
// (Kept apart from share-sound.ts, which needs the desktop app, so it can be tested alone.)

export type SoundKind = 'pipewire' | 'system' | 'loopback' | 'android' | 'browser' | 'none';
export interface SoundInfo { audio: SoundKind; micLabel: string }

// What can be picked, for the list shown next to the sound switch ('' means no sound)
export function soundOptions(kind: SoundKind, apps: string[]): { value: string; label: string }[] {
  const none = { value: '', label: 'No sound' };
  switch (kind) {
    case 'pipewire': return [none, { value: 'all', label: 'Everything except Libertad' }, ...apps.map(a => ({ value: `app:${a}`, label: a }))];
    case 'system': return [none, { value: 'all', label: 'Everything except Libertad' }];
    case 'loopback': return [none, { value: 'all', label: 'Whole system (viewers also hear the voice chat again)' }];
    case 'android': return [none, { value: 'all', label: 'Sound of this phone (apps that allow it)' }];
    case 'browser': return [none, { value: 'all', label: 'A tab or screen (the browser asks which)' }];
    default: return [none];
  }
}

