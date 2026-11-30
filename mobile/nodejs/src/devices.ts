import path from 'node:path';
import { DeviceLinks } from '../../../electron/devices-core.ts';
import type { P2pEventMsg } from '../../shared/protocol.ts';
import type { DhtModule } from './p2p.ts';

// Linked devices on the phone: the same logic as the desktop app's electron/devices.ts, with the Electron parts replaced by the channel to
// the page. The network itself (electron/devices-core.ts) is shared. hyperdht is loaded the way the friend network loads it.
export interface MobileDevicesOptions {
  dataDir: () => string;
  load: () => Promise<DhtModule>;
  emit: (e: P2pEventMsg) => void;
  // What the phone is called until the person renames it
  defaultName?: string;
  dhtOptions?: () => object | undefined;
  retryMs?: number[];
}

export function createMobileDevices(opts: MobileDevicesOptions) {
  let loading: Promise<DhtModule> | null = null;
  const load = () => (loading ??= opts.load().catch(e => { loading = null; throw e; }));
  const links = new DeviceLinks({
    file: path.join(opts.dataDir(), 'devices.json'),
    load,
    dhtOptions: opts.dhtOptions,
    defaultName: opts.defaultName ?? 'Android phone',
    platform: 'android',
    retryMs: opts.retryMs,
    onState: s => opts.emit({ name: 'devicesState', args: [s] }),
    onLine: (key, line) => opts.emit({ name: 'devicesLine', args: [key, line] })
  });

  const calls = {
    'devices.state': () => links.snapshot(),
    'devices.start': async () => { await links.start(); return links.snapshot(); },
    'devices.add': (info: unknown, fingerprint: unknown) => links.add(info, fingerprint),
    'devices.remove': (key: unknown) => links.remove(String(key ?? '')),
    'devices.rename': (name: unknown) => links.rename(String(name ?? '')),
    'devices.send': (key: unknown, line: unknown) => links.send(String(key ?? ''), String(line ?? ''))
  };
  return { calls, links, shutdown: () => links.stop() };
}

export type MobileDevices = ReturnType<typeof createMobileDevices>;
