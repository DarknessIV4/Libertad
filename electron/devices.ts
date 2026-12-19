// Linked devices: the Electron side. The logic is in devices-core.ts.
import { app, BrowserWindow, ipcMain } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { DeviceLinks } from './devices-core.ts';
import { claimDevicePort } from './firewall.ts';
import { reportPort } from './port-state.ts';
import type { PairDht } from './pair-core.ts';

export function registerDevices(): { stop: () => Promise<void> } {
  // Not bundled: it and its native parts are loaded from node_modules, the way webtorrent is
  let loading: Promise<PairDht> | null = null;
  const load = () => (loading ??= (async () => { const spec = 'hyperdht'; return (await import(spec)).default as PairDht; })());

  const broadcast = (channel: string, ...args: unknown[]) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, ...args);
  };

  const links = new DeviceLinks({
    file: path.join(app.getPath('userData'), 'devices.json'),
    load,
    defaultName: os.hostname() || 'Computer',
    platform: process.platform,
    // Its own saved port (electron/firewall.ts; Settings > Developer > Network Ports)
    dhtOptions: async () => { const port = await claimDevicePort(); reportPort('devices', port); return port ? { port: [port, port + 1] } : undefined; },
    onState: s => broadcast('devices:state', s),
    onLine: (key, line) => broadcast('devices:line', key, line)
  });

  ipcMain.handle('devices:state', () => links.snapshot());
  // The page asks for the network when the app opens, and the connection then stays up for as long as the app runs
  ipcMain.handle('devices:start', async () => { await links.start(); return links.snapshot(); });
  ipcMain.handle('devices:add', (_e, info: unknown, fingerprint: unknown) => links.add(info, fingerprint));
  ipcMain.handle('devices:remove', (_e, key: unknown) => links.remove(String(key ?? '')));
  ipcMain.handle('devices:rename', (_e, name: unknown) => links.rename(String(name ?? '')));
  ipcMain.handle('devices:send', (_e, key: unknown, line: unknown) => links.send(String(key ?? ''), String(line ?? '')));

  const stop = () => { reportPort('devices', 0); return links.stop(); };
  app.on('will-quit', () => { void stop(); });
  return { stop };
}
