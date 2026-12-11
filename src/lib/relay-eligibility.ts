// What this device reports about itself for the relay decision (spec R10): a metered link, battery level, charging. One module
// for every feature that spends the uplink for others (the swarm now, group call relays later). The rules that use these facts
// are in relay-budget.ts (unit tested); this file only reads the browser.
import { eligible, forwardLimitKbps, type DeviceFacts, type RelaySettings } from './relay-budget.ts';
import { store } from './settings.svelte.ts';

type Conn = { saveData?: boolean; type?: string; effectiveType?: string };
type Battery = { level: number; charging: boolean; addEventListener(t: string, f: () => void): void };

let facts: DeviceFacts = { metered: false, batteryLevel: null, charging: null };
let started = false;

function readConnection(): void {
  const c = (navigator as unknown as { connection?: Conn }).connection;
  // Unknown is treated as not metered; "saveData" and a cellular link are metered. [VERIFY] the Android WebView reports its type.
  facts = { ...facts, metered: !!c && (c.saveData === true || c.type === 'cellular') };
}

export function startFacts(): void {
  if (started || typeof navigator === 'undefined') return;
  started = true;
  readConnection();
  const c = (navigator as unknown as { connection?: EventTarget }).connection;
  c?.addEventListener?.('change', readConnection);
  const gb = (navigator as unknown as { getBattery?: () => Promise<Battery> }).getBattery;
  gb?.call(navigator).then(b => {
    const read = () => { facts = { ...facts, batteryLevel: b.level, charging: b.charging }; };
    read();
    b.addEventListener('levelchange', read);
    b.addEventListener('chargingchange', read);
  }).catch(() => {});
}

export const relaySettings = (): RelaySettings => ({ relayForOthers: store.settings.relayForOthers !== false, relayMaxUploadKbps: Number(store.settings.relayMaxUploadKbps) || 0 });
// What the Node side needs for the group-call relay election (it applies the hard filters itself, from these)
export function groupFacts() {
  startFacts();
  const r = relaySettings();
  return { relayForOthers: store.settings.groupRelayHelp !== false, relayMaxUploadKbps: store.settings.relaySync !== false ? r.relayMaxUploadKbps : Number(store.settings.groupRelayMaxUploadKbps) || 0, metered: facts.metered, batteryPct: facts.batteryLevel === null ? -1 : Math.round(facts.batteryLevel * 100), charging: facts.charging === true };
}
export function mayRelay(): boolean { startFacts(); return eligible(relaySettings(), facts); }

// What this device spends carrying a group call for others, kbit/s: the main process measures it (it is 0 unless this device relays),
// and the page keeps the last number it was told (see p2p.svelte.ts). Group-call relay duty comes first, so the swarm gets what is left.
let groupLoad = 0;
export function setGroupLoad(kbps: number): void { groupLoad = Number.isFinite(kbps) && kbps > 0 ? Math.round(kbps) : 0; }
export const groupLoadKbps = (): number => groupLoad;

// What this device may forward for the swarm now, kbit/s: its budget less what a group call it relays takes
export function swarmForwardKbps(streamKbps: number, baseKbps: number, groupLoadKbps = groupLoad): number {
  startFacts();
  return forwardLimitKbps(relaySettings(), facts, groupLoadKbps, streamKbps, baseKbps);
}

// A global kill switch: localStorage Libertad.swarm = off
export function swarmKilled(): boolean {
  try { return localStorage.getItem('Libertad.swarm') === 'off'; } catch { return false; }
}
