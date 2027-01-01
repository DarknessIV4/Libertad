// The size limit of the music downloaded from YouTube (Settings > Add-Ons > YT-DLP): what is kept, and which files go when it is passed.

export const DEFAULT_LIMIT_MB = 1024;
// No lower than the largest single download (electron/youtube-audio.ts), so the song just fetched always fits
export const MIN_LIMIT_MB = 150;
export const MAX_LIMIT_MB = 1024 * 1024;

export interface YtLimit { on: boolean; mb: number }

// What was saved or typed, made usable: on unless switched off, and a whole number of MB in range
export function cleanLimit(v: unknown): YtLimit {
  const o = (v && typeof v === 'object' ? v : {}) as { on?: unknown; mb?: unknown };
  const mb = typeof o.mb === 'number' && Number.isFinite(o.mb) && o.mb > 0 ? Math.round(o.mb) : DEFAULT_LIMIT_MB;
  return { on: o.on !== false, mb: Math.min(MAX_LIMIT_MB, Math.max(MIN_LIMIT_MB, mb)) };
}

// The files to delete, oldest first, until the rest fit in `limit` bytes. `keep` (the one just downloaded) never goes.
export function overLimit<T extends { path: string; size: number; time: number }>(files: T[], limit: number, keep = ''): T[] {
  let total = files.reduce((n, f) => n + f.size, 0);
  const out: T[] = [];
  for (const f of [...files].sort((a, b) => a.time - b.time)) {
    if (total <= limit) break;
    if (f.path === keep) continue;
    out.push(f);
    total -= f.size;
  }
  return out;
}
