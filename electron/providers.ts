import { getJson } from './subtitles.ts';
import { normLang, type SubtitleOption } from '../src/core/subtitles.ts';

// More free subtitle sources, none needing an account. Each one is asked on its own and any may be down: a failure is a
// log line and an empty list, never an error for the person.

export interface ProviderQuery { imdb: string | null; title: string; season?: number; episode?: number }

const clean = (x: unknown, n: number) => (typeof x === 'string' ? x.slice(0, n) : '');

// ─── Wyzie Subs: a free aggregator of several subtitle sites ──────────────────
export async function searchWyzie(q: ProviderQuery): Promise<SubtitleOption[]> {
  if (!q.imdb) return [];
  const p = new URLSearchParams({ id: q.imdb, format: 'srt' });
  if (q.episode != null) { p.set('season', String(q.season ?? 1)); p.set('episode', String(q.episode)); }
  const r = await getJson<unknown>(`https://sub.wyzie.ru/search?${p}`, { Accept: 'application/json' }, undefined, 12000);
  const rows = Array.isArray(r) ? (r as Record<string, unknown>[]) : [];
  console.log('[subtitles] wyzie ->', r ? `${rows.length} rows` : 'no answer');
  const out: SubtitleOption[] = [];
  for (const x of rows) {
    const url = clean(x?.url, 2048), lang = clean(x?.language, 12);
    if (!url || !lang) continue;
    out.push({ id: `wyz-${clean(x.id, 40) || out.length}`, url, lang: normLang(lang), source: x.source ? `Wyzie · ${clean(x.source, 30)}` : 'Wyzie' });
  }
  return out;
}

// ─── Podnapisi: an old, large subtitle site with a public search ──────────────
interface PodRow { id?: unknown; language?: unknown; stats?: { downloads?: unknown }; flags?: unknown[] }
export async function searchPodnapisi(q: ProviderQuery): Promise<SubtitleOption[]> {
  if (!q.title) return [];
  const p = new URLSearchParams({ keywords: q.title, sort: 'stats.downloads', order: 'desc' });
  if (q.episode != null) { p.set('seasons', String(q.season ?? 1)); p.set('episodes', String(q.episode)); }
  const r = await getJson<{ data?: PodRow[] }>(`https://www.podnapisi.net/subtitles/search/advanced?${p}`, { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, undefined, 12000);
  const rows = r?.data ?? [];
  console.log('[subtitles] podnapisi ->', r ? `${rows.length} rows` : 'no answer');
  const out: SubtitleOption[] = [];
  for (const x of rows) {
    const id = clean(x?.id, 40), lang = clean(x?.language, 12);
    if (!/^[A-Za-z0-9_-]+$/.test(id) || !lang) continue;
    out.push({ id: `pod-${id}`, url: `https://www.podnapisi.net/subtitles/${id}/download`, lang: normLang(lang), source: 'Podnapisi' });
  }
  return out;
}
