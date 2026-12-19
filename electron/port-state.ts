// Which ports the parts of the app are listening on right now. No Electron imports, so the parts that are tested without Electron
// (pair-core, torrent-core) can report here. Settings > Developer > Network Ports reads it (electron/firewall.ts).
import type { PortId } from '../src/core/firewall-plan.ts';

const live = new Map<PortId, number>();
const readers = new Map<PortId, () => Promise<{ bound: number; reachable?: boolean; starting?: boolean }> | { bound: number; reachable?: boolean; starting?: boolean }>();

// A part that knows its port only while it runs reports it (0 = closed)
export function reportPort(id: PortId, port: number): void { if (port > 0) live.set(id, port); else live.delete(id); }
// A part that can be asked (the friend node knows its own port and whether it is firewalled)
export function portReader(id: PortId, fn: () => Promise<{ bound: number; reachable?: boolean; starting?: boolean }> | { bound: number; reachable?: boolean; starting?: boolean }): void { readers.set(id, fn); }

export async function readPort(id: PortId): Promise<{ bound: number; reachable?: boolean; starting?: boolean }> {
  const r = readers.get(id);
  if (r) { try { return await r(); } catch { return { bound: 0 }; } }
  return { bound: live.get(id) ?? 0 };
}
