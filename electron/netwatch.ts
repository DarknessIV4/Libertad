// Tells the page when the network under the app changed, so that calls and streams can be reconnected at once instead of waiting
// for a dead connection to time out. A VPN turned on or off, a new Wi-Fi, a cable pulled and the computer waking up all change the
// list of network addresses (or the power state), and that is what is watched: no admin rights, and the same on Windows and Linux.
import { BrowserWindow, powerMonitor } from 'electron';
import os from 'node:os';

// The addresses that can carry traffic: not loopback, not link-local (they come and go by themselves)
export function addressSignature(nets: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string {
  const out: string[] = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const a of list ?? []) {
      if (a.internal || /^fe80:/i.test(a.address) || /^169\.254\./.test(a.address)) continue;
      out.push(`${name}|${a.address}`);
    }
  }
  return out.sort().join(',');
}

export function watchNetwork(): void {
  let last = addressSignature();
  const tell = () => { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('net:changed'); };
  const timer = setInterval(() => {
    const now = addressSignature();
    if (now === last) return;
    last = now;
    tell();
  }, 2000);
  timer.unref?.();
  // The computer woke up: its connections died while it slept, and the addresses may be the same ones
  powerMonitor.on('resume', () => { last = addressSignature(); setTimeout(tell, 1500); });
}
