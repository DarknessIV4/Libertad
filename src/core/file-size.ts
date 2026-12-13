// The largest file that may be sent in a server's chat or in a group (Settings > Networking): written like "100 GB" or "300TB", kept in bytes.
// The units count by 1024 (the same as the sizes shown everywhere in the app). The most that can be set is what the file protocols carry.
export const DEFAULT_MAX_FILE = 100 * 1024 ** 3;
export const ABSOLUTE_MAX_FILE = 5 * 1024 ** 5;
export const MIN_MAX_FILE = 1024 ** 2;

const UNITS: Record<string, number> = { b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4, p: 1024 ** 5, pb: 1024 ** 5 };

// "300TB", "1.5 tb", "100 gb", "2,5 PB", "500 MB"; a bare number is gigabytes. Null when it is not a size.
export function parseSize(text: string): number | null {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*([a-z]*)\s*$/i.exec(text);
  if (!m) return null;
  const unit = m[2] ? UNITS[m[2].toLowerCase()] : UNITS.gb;
  const n = Number(m[1].replace(',', '.'));
  if (!unit || !Number.isFinite(n)) return null;
  return Math.floor(n * unit);
}

// What a typed size becomes: inside what is allowed. clamped says it was changed to fit.
export function limitFrom(text: string): { bytes: number; clamped: boolean } | null {
  const n = parseSize(text);
  if (n === null) return null;
  const bytes = Math.min(ABSOLUTE_MAX_FILE, Math.max(MIN_MAX_FILE, n));
  return { bytes, clamped: bytes !== n };
}

// A stored value that may be missing or damaged
export const cleanLimit = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(ABSOLUTE_MAX_FILE, Math.max(MIN_MAX_FILE, Math.floor(v))) : DEFAULT_MAX_FILE);

// For the box: the shortest exact way to write it ("100 GB", "1.5 TB", "5 PB")
export function formatSize(bytes: number): string {
  for (const [name, size] of [['PB', 1024 ** 5], ['TB', 1024 ** 4], ['GB', 1024 ** 3], ['MB', 1024 ** 2]] as const) {
    if (bytes >= size) {
      const n = bytes / size;
      return `${Number.isInteger(n) ? n : n.toFixed(2).replace(/\.?0+$/, '')} ${name}`;
    }
  }
  return `${bytes} B`;
}
