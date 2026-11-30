// The page's side of "Keep the app online for friend discovery in the background" (Settings, System, Android only).
//
// Three jobs, started once when the app opens (see App.svelte):
//  1. tell the native side the two checkboxes, so the boot receiver and the service know them when no page is running;
//  2. tell it when the app may close itself: the choice is on, friend discovery is up, and there is no server and no call.
//     The native side then closes the screen 15 seconds after the app is left (a picture-in-picture window does not count as
//     left) and only the small background service stays, with the Node backend and friend discovery inside it;
//  3. when the service opened the app by itself after a boot, go online (nothing else is needed from the page).
//
// The 15 seconds are counted natively (LibertadServicePlugin), not here: a page that is no longer on screen may not get its timers.

import { isAndroid } from './platform.ts';
import { p2p } from './p2p.svelte.ts';
import { backgroundPref, capacitorConnectionService, serviceLabels, onlyOnline, ONLINE_LABEL } from './android-service.ts';

let started = false;

export function startAndroidBackground(): void {
  if (!isAndroid() || started) return;
  started = true;

  const push = async (): Promise<void> => {
    const labels = serviceLabels.get();
    const keepOnline = backgroundPref.keepOnline();
    try {
      const service = await capacitorConnectionService();
      await service.setBackground({
        keepOnline,
        showNotification: backgroundPref.showNotification(),
        idleClose: keepOnline && labels.includes(ONLINE_LABEL) && onlyOnline(labels)
      });
    } catch (e) {
      // An older build of the native part: nothing closes by itself and nothing starts at boot
      console.warn('[android] background choice:', e);
    }
  };
  backgroundPref.subscribe(() => { void push(); });
  serviceLabels.subscribe(() => { void push(); });
  void push();

  // Opened by the service after a boot: go online, then the native side closes the app again
  void (async () => {
    try {
      const info = await (await capacitorConnectionService()).launchInfo();
      if (info?.background && info.keepOnline && !p2p.enabled) await p2p.enable();
    } catch { /* not a launch the service made, or an older native part */ }
  })();
}

// Turning the first checkbox on: go online now (and at every start, so a boot or a restart comes back online by itself)
export async function keepOnlineInBackground(on: boolean): Promise<void> {
  backgroundPref.setKeepOnline(on);
  if (!on) return;
  p2p.setStartup(true);
  if (!p2p.enabled || !p2p.state.running) await p2p.enable();
}
