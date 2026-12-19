// Reading the output of nvidia-smi for the performance tests of Settings > Developer. No imports and no browser objects, so it runs in Node
// (test/gpu-sample.test.ts).

// What one graphics chip is doing now; null where the system does not tell
export interface GpuNow {
  name: string;
  vendor: 'nvidia' | 'amd' | 'other';
  util: number | null;        // graphics engine, %
  enc: number | null;         // video encoder engine, %
  dec: number | null;         // video decoder engine, %
  vramUsedMB: number | null;
  vramTotalMB: number | null;
  powerW: number | null;
  tempC: number | null;
}

// `nvidia-smi dmon -s pum -d 1` prints a header, a line of units and then one line per chip per second, repeating the header every so often:
//   # gpu    pwr  gtemp  mtemp     sm    mem    enc    dec    jpg    ofa     fb   bar1   ccpm
//   # Idx      W      C      C      %      %      %      %      %      %     MB     MB     MB
//       0     14     45      -      3      1      0      0      0      0    812      5      0
// The columns differ between drivers, so they are read by name. "-" means the chip does not say.
export class DmonParser {
  private cols: string[] = [];
  readonly rows = new Map<number, Record<string, number>>();

  push(text: string): void {
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith('#')) {
        const words = t.replace(/^#\s*/, '').split(/\s+/);
        // The units line starts with "Idx"; the names line with "gpu"
        if (/^gpu$/i.test(words[0])) this.cols = words.map(w => w.toLowerCase());
        continue;
      }
      const v = t.split(/\s+/);
      if (!this.cols.length || v.length < 2 || !/^\d+$/.test(v[0])) continue;
      const row: Record<string, number> = {};
      this.cols.forEach((c, i) => { const n = Number(v[i]); if (i > 0 && v[i] !== '-' && Number.isFinite(n)) row[c] = n; });
      this.rows.set(Number(v[0]), row);
    }
  }
}

// `nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader,nounits`
export function parseNames(csv: string): Map<number, { name: string; totalMB: number }> {
  const out = new Map<number, { name: string; totalMB: number }>();
  for (const line of csv.split('\n')) {
    const p = line.split(',').map(s => s.trim());
    if (p.length >= 3 && /^\d+$/.test(p[0])) out.set(Number(p[0]), { name: p[1], totalMB: Number(p[2]) || 0 });
  }
  return out;
}

export function nvidiaNow(rows: Map<number, Record<string, number>>, names: Map<number, { name: string; totalMB: number }>): GpuNow[] {
  return [...rows].map(([i, r]) => ({
    name: names.get(i)?.name ?? `NVIDIA GPU ${i}`, vendor: 'nvidia' as const,
    util: r.sm ?? null, enc: r.enc ?? null, dec: r.dec ?? null,
    vramUsedMB: r.fb ?? null, vramTotalMB: names.get(i)?.totalMB || null,
    powerW: r.pwr ?? null, tempC: r.gtemp ?? null
  }));
}
