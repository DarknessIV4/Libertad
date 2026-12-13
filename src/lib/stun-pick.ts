// Tests a STUN server when it is chosen in Settings: does it answer on this network, and with which public address. With backups on, a
// server that does not answer is replaced by the fastest public one that does. Every server is asked on its own (one connection each):
// asked all together, a router that gives every destination its own port can leave the connection with no public address at all.
import { PUBLIC_STUN, normalizeStun, fastestAnswer } from '../core/ice-diagnose.ts';
import { askAlone } from './dev-stats.ts';

export interface StunCheck { url: string; name: string; ok: boolean; ip?: string; ms?: number; why?: string }

const nameOf = (url: string) => PUBLIC_STUN.find(p => p.url === url.replace(/^stuns?:/i, ''))?.name ?? url.replace(/^stuns?:/i, '');

export async function checkStun(server: string, ms = 3000): Promise<StunCheck> {
  const url = normalizeStun(server);
  const bare = url.replace(/^stuns?:/i, '');
  try {
    const r = await askAlone(url, ms);
    if ('mapped' in r) return { url: bare, name: nameOf(url), ok: true, ip: r.mapped.replace(/:\d+$/, ''), ms: r.ms };
    return { url: bare, name: nameOf(url), ok: false, why: r.code && r.code !== 701 ? `${r.text || 'error'} (code ${r.code})` : 'no answer (UDP blocked, wrong address or port, or the server is down)' };
  } catch (e) {
    return { url: bare, name: nameOf(url), ok: false, why: String((e as Error)?.message ?? e) };
  }
}

// Every server asked on its own at the same time, the chosen one first: how each does on this network right now
export async function rateStun(chosen: string): Promise<{ current: StunCheck; others: StunCheck[] }> {
  const cur = normalizeStun(chosen).replace(/^stuns?:/i, '');
  const rows = await Promise.all([cur, ...PUBLIC_STUN.filter(p => p.url !== cur).map(p => p.url)].map(u => checkStun(u)));
  return { current: rows[0], others: rows.slice(1) };
}

// All the public servers rated, for "Test all servers, choose the fastest" in Settings
export function rateAllStun(): Promise<StunCheck[]> {
  return Promise.all(PUBLIC_STUN.map(p => checkStun(p.url)));
}

// switched: the chosen server did not answer and `used` is the fastest backup that did. used.ok false: nothing answered.
export async function pickStun(chosen: string, backup: boolean): Promise<{ used: StunCheck; switched: boolean; first: StunCheck }> {
  const first = await checkStun(chosen);
  if (first.ok || !backup) return { used: first, switched: false, first };
  const others = await Promise.all(PUBLIC_STUN.filter(p => p.url !== first.url).map(p => checkStun(p.url)));
  const best = fastestAnswer(others);
  return best ? { used: best, switched: true, first } : { used: first, switched: false, first };
}
