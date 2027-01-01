// Settings > System > Throttle when hidden is off by default on Windows.
export interface ThrottleSettings { throttleWhenHidden?: boolean; throttleWindowsOff?: boolean }

// What to save at start, or null when nothing changes. On Windows the setting is switched off once, also for someone who
// had it on. The mark stays in system.json, so a choice made after that is kept through every later update.
export function migrateThrottle<T extends ThrottleSettings>(saved: T, platform: string): T | null {
  if (platform !== 'win32' || saved.throttleWindowsOff) return null;
  return { ...saved, throttleWhenHidden: false, throttleWindowsOff: true };
}

export function throttleSetting(saved: ThrottleSettings, platform: string): boolean {
  return saved.throttleWhenHidden ?? platform !== 'win32';
}
