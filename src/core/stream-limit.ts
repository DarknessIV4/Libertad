// Why the browser's own encoder holds a stream back, in words, for the stats overlay (src/ui/ShareStats.svelte). No imports and no
// browser objects, so it runs in Node (test/stream-limit.test.ts).
//
// The direct (WebRTC) stream adapts by itself: when the processor or the connection is not enough, the browser lowers the frame
// rate or the size and says why in `qualityLimitationReason`. That is only the reason at this moment, and a stream that was held
// back by a game for a minute and is fine now shows nothing. `qualityLimitationDurations` adds up the seconds spent in each reason
// since the stream began, and `qualityLimitationResolutionChanges` counts the size changes it made.

export interface LimitStats {
  reason?: unknown;
  durations?: unknown;
  resolutionChanges?: unknown;
}

const WHY: Record<string, string> = {
  cpu: 'the processor cannot encode at the full rate; lower the frame rate or quality in the Share dialog, or turn hardware acceleration on',
  bandwidth: 'the connection to this viewer cannot carry the bitrate, so the picture is lowered to fit',
  other: 'the encoder lowered the picture for another reason'
};

const seconds = (n: number): string => (n >= 100 ? `${Math.round(n)} s` : `${Math.round(n * 10) / 10} s`);

export function limitRows(s: LimitStats): [string, string][] {
  const rows: [string, string][] = [];
  const reason = typeof s.reason === 'string' ? s.reason : 'none';
  if (reason !== 'none') rows.push(['Held back by', `${reason}: ${WHY[reason] ?? 'unknown reason'}`]);
  const d = s.durations && typeof s.durations === 'object' ? s.durations as Record<string, unknown> : null;
  if (d) {
    const get = (k: string) => { const v = Number(d[k]); return Number.isFinite(v) && v > 0 ? v : 0; };
    const held = ['cpu', 'bandwidth', 'other'].map(k => [k, get(k)] as const).filter(([, v]) => v >= 0.5);
    const total = held.reduce((n, [, v]) => n + v, 0) + get('none');
    if (held.length && total > 0) {
      const part = held.reduce((n, [, v]) => n + v, 0);
      rows.push(['Held back so far', `${held.map(([k, v]) => `${k} ${seconds(v)}`).join(', ')} (${Math.round(part / total * 100)}% of ${seconds(total)})`]);
    }
  }
  const changes = Number(s.resolutionChanges);
  if (Number.isFinite(changes) && changes > 0) rows.push(['Size changes', String(Math.round(changes))]);
  return rows;
}
