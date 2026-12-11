// What this device may spend on forwarding for others (spec R10). The same budget and the same eligibility rules serve
// the swarm and group calls, so one device never promises its uplink twice. No browser objects, so it runs in Node
// (test/relay-budget.test.ts).

export interface RelaySettings {
  relayForOthers: boolean;     // the person's permission
  relayMaxUploadKbps: number;  // one budget, in kbit/s
}

export interface DeviceFacts {
  metered: boolean;            // on a metered link (navigator.connection.saveData or cellular, where known)
  batteryLevel: number | null; // 0..1, null when unknown
  charging: boolean | null;
}

// Ineligible means a leaf for the swarm and not a candidate for group relays
export function eligible(s: RelaySettings, d: DeviceFacts, minBattery = 0.3): boolean {
  if (!s.relayForOthers || s.relayMaxUploadKbps <= 0) return false;
  if (d.metered) return false;
  if (d.batteryLevel != null && d.batteryLevel < minBattery && d.charging !== true) return false;
  return true;
}

// Group-call relay duty comes first (small and latency-critical); the swarm gets what is left.
export function swarmShare(s: RelaySettings, d: DeviceFacts, groupLoadKbps: number): number {
  if (!eligible(s, d)) return 0;
  return Math.max(0, s.relayMaxUploadKbps - Math.max(0, groupLoadKbps));
}

// The most a relaying viewer forwards of one stream: 1.5 times its rate, and never more than the swarm's share.
// Below 1.1 times the base layer rate the device acts as a leaf.
export function forwardLimitKbps(s: RelaySettings, d: DeviceFacts, groupLoadKbps: number, streamKbps: number, baseKbps: number): number {
  const room = swarmShare(s, d, groupLoadKbps);
  if (room < 1.1 * baseKbps) return 0;
  return Math.min(room, 1.5 * streamKbps);
}

// Defaults: on for desktop, off on Android and on any device that reports a metered link
export function defaultRelaySettings(android: boolean): RelaySettings {
  return { relayForOthers: !android, relayMaxUploadKbps: 4000 };
}

// One uplink estimate for both features. A group probe must not run while this device forwards a swarm stream or
// shares a screen, and the swarm never probes by itself; each reuses the other's latest value.
export class UplinkEstimate {
  private value: { kbps: number; at: number; from: 'swarm' | 'group' } | null = null;
  private maxAgeMs: number;
  constructor(maxAgeMs = 60_000) { this.maxAgeMs = maxAgeMs; }
  set(kbps: number, from: 'swarm' | 'group', now: number): void { this.value = { kbps, at: now, from }; }
  get(now: number): number | null { return this.value && now - this.value.at <= this.maxAgeMs ? this.value.kbps : null; }
  canProbeForGroup(forwardingSwarm: boolean, sharingScreen: boolean): boolean { return !forwardingSwarm && !sharingScreen; }
}
