// One signal for "the network under the app changed": Wi-Fi to cable or mobile data, a new Wi-Fi, a VPN turned on or off, the computer
// woke up, the connection dropped or came back. The main process watches the network interfaces and the power state
// (electron/netwatch.ts); the page's own events are added, because a phone has no main process. A burst of events is one signal.
import { desktop } from './native.ts';

const subs = new Set<() => void>();
let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;

const fire = (): void => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; for (const f of [...subs]) { try { f(); } catch { /* one listener must not stop the others */ } } }, 800);
};

function start(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('online', fire);
  window.addEventListener('offline', fire);
  (navigator as unknown as { connection?: EventTarget }).connection?.addEventListener?.('change', fire);
  desktop?.net?.onChanged?.(fire);
}

export function onNetworkChange(fn: () => void): () => void {
  start();
  subs.add(fn);
  return () => { subs.delete(fn); };
}
