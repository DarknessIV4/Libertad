// The page's handle on the Android connection service (mobile/android/templates/*.java): a foreground service that keeps
// the app, and the nodejs-mobile backend inside it, running while a Mumble server is connected. Without it Android freezes
// a backgrounded app within minutes and the connection drops.
//
// It is a small Capacitor plugin of this app ("LibertadService"), added to the Android project by
// mobile/android/apply.mjs. Only loaded on Android: the desktop and web builds never touch it.

import { loadPlugin, withTimeout } from './capacitor-plugin.ts';

// What full screen ended up as: whether the status bar still shows, whether the older way had to be used, and how far the page
// starts from the top-left corner of the screen (both 0 when the picture really fills it, notch included)
export interface ImmersiveResult { statusBarVisible?: boolean; legacy?: boolean; offsetTop?: number; offsetLeft?: number }

export interface ConnectionService {
  // Starts the service, or updates its notification when it runs already. The first start asks for the microphone
  // (and notifications on Android 13+); with no microphone permission it still runs, for listening only.
  // `quiet`: nothing but friend discovery is up and the notification is switched off, so it goes to a minimal channel.
  // `ringPort` / `ringToken`: where the backend tells the service that a friend is calling while the app is closed.
  start(options: { title?: string; text: string; speaker?: boolean; quiet?: boolean }): Promise<{ microphone: boolean; ringPort?: number; ringToken?: string }>;
  stop(): Promise<void>;
  // Loudspeaker (true) or earpiece / headset (false). A connected headset or Bluetooth device is never overridden.
  setSpeakerphone(options: { on: boolean }): Promise<void>;
  // A camera is open in the page: lets Android keep it going in the background (no effect when no server is connected)
  setCamera(options: { on: boolean }): Promise<void>;
  // Full screen: the status and navigation bars hidden (a swipe from the edge shows them for a moment), and the phone turned to
  // landscape when asked. Off: the bars and the rotation as they were.
  // Going to full screen answers whether the status bar is still showing after all that (and whether the older way was needed)
  setImmersive(options: { on: boolean; landscape?: boolean }): Promise<ImmersiveResult>;
  // The phone and this install: Android version, the maker and model, when this app was installed
  diagnose(): Promise<{ sdk: number; release: string; device: string; installedAt?: number; targetSdk?: number; webview?: string; cutoutTop?: number; cutoutSide?: number }>;
  // One of Android's settings pages for this app: battery (set Libertad to unrestricted), notifications, autostart (only
  // phones of makers that have such a list), or the app's details
  openSettings(options: { what: 'battery' | 'notifications' | 'autostart' | 'app' }): Promise<{ page?: string } | void>;
  // Settings, System: the two background choices, and whether the app may close itself (15 s after it is left) because only friend
  // discovery needs to keep running. Native code keeps the first two for the boot receiver.
  setBackground(options: { keepOnline: boolean; showNotification: boolean; idleClose: boolean }): Promise<void>;
  // How the app was opened: `background` when the service did it out of sight after a boot
  launchInfo(): Promise<{ background: boolean; keepOnline: boolean }>;
}

export function capacitorConnectionService(): Promise<ConnectionService> {
  return loadPlugin<ConnectionService>('LibertadService');
}

// Full screen of a picture on Android (no effect anywhere else)
export async function setAndroidImmersive(on: boolean, landscape = false): Promise<ImmersiveResult> {
  if ((globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.() !== 'android') return {};
  // Never left waiting: full screen is a few hundred ms of work on the phone
  return (await withTimeout((await capacitorConnectionService()).setImmersive({ on, landscape }), 6000, 'The phone')) ?? {};
}

// What to tell the person when full screen left the status bar showing ('' when it did not)
export const immersiveProblem = (r: ImmersiveResult | null | undefined): string =>
  r?.statusBarVisible ? 'This phone kept its status bar visible in full screen. Settings, System, "Test full screen" shows what it says.' : '';

// The loudspeaker / earpiece choice, kept on this phone (the Android tab in Settings). Loudspeaker unless chosen otherwise.
const SPEAKER_KEY = 'libertad.android.loudspeaker';
export const speakerPref = {
  get(): boolean { try { return localStorage.getItem(SPEAKER_KEY) !== '0'; } catch { return true; } },
  set(on: boolean): void { try { localStorage.setItem(SPEAKER_KEY, on ? '1' : '0'); } catch { /* not kept */ } }
};

// What the service is kept for besides server connections, as labels (see createP2pApi in native-android.ts): a call with a friend
// (the rest is the friend's name), a friend who is calling, and being online for friends, which is what lets a call arrive
export const CALL_PREFIX = 'call:';
export const RING_PREFIX = 'ring:';
// The same for a group call (the rest is the group's name): one I am in, and an invitation to one
export const GROUP_CALL_PREFIX = 'gcall:';
export const GROUP_RING_PREFIX = 'gring:';
export const ONLINE_LABEL = 'online:';

// Settings, System: "Keep the app online for friend discovery in the background" and "Show a notification while online in the
// background", kept on this phone like the speaker choice. The first is off until chosen (the service used to run for friend
// discovery whenever the app was online; now that is this choice). The second is on until chosen.
const KEEP_KEY = 'libertad.android.keepOnline';
const NOTE_KEY = 'libertad.android.bgNotification';
const prefListeners = new Set<() => void>();
export const backgroundPref = {
  keepOnline(): boolean { try { return localStorage.getItem(KEEP_KEY) === '1'; } catch { return false; } },
  showNotification(): boolean { try { return localStorage.getItem(NOTE_KEY) !== '0'; } catch { return true; } },
  setKeepOnline(on: boolean): void { try { localStorage.setItem(KEEP_KEY, on ? '1' : '0'); } catch { /* not kept */ } for (const f of [...prefListeners]) f(); },
  setShowNotification(on: boolean): void { try { localStorage.setItem(NOTE_KEY, on ? '1' : '0'); } catch { /* not kept */ } for (const f of [...prefListeners]) f(); },
  subscribe(fn: () => void): () => void { prefListeners.add(fn); return () => { prefListeners.delete(fn); }; }
};

// The labels of what is up, as the service last heard them (see createKeepAlive); the page follows them to decide when the
// app may close itself
let labelsNow: string[] = [];
const labelListeners = new Set<(labels: string[]) => void>();
export const serviceLabels = {
  get(): string[] { return labelsNow; },
  subscribe(fn: (labels: string[]) => void): () => void { labelListeners.add(fn); return () => { labelListeners.delete(fn); }; }
};

// Only friend discovery is up: no server, no call, no ring. The app may close itself then, and the notification may be hidden.
export const onlyOnline = (labels: string[]): boolean => labels.length > 0 && labels.every(l => l === ONLINE_LABEL);

// What the notification says for the labels of what is up (servers and friends)
export function serviceText(labels: string[]): string {
  const named = (prefix: string) => labels.find(l => l.startsWith(prefix))?.slice(prefix.length) ?? null;
  const call = named(CALL_PREFIX), ring = named(RING_PREFIX), gcall = named(GROUP_CALL_PREFIX), gring = named(GROUP_RING_PREFIX);
  const servers = labels.filter(l => ![CALL_PREFIX, RING_PREFIX, GROUP_CALL_PREFIX, GROUP_RING_PREFIX].some(p => l.startsWith(p)) && l !== ONLINE_LABEL);
  const server = servers.length === 1 ? `Connected to ${servers[0]}` : servers.length ? `Connected to ${servers.length} servers` : '';
  const friends = labels.includes(ONLINE_LABEL) ? 'Online for friends' : '';
  if (ring) return `${ring} is calling you`;
  if (gring) return `Invited to the group call ${gring}`;
  if (gcall) return server ? `In the group call ${gcall}. ${server}` : `In the group call ${gcall}`;
  if (call) return server ? `In a call with ${call}. ${server}` : `In a call with ${call}`;
  return [server, friends].filter(Boolean).join('. ');
}

// Follows the set of connections that are up: the service runs while there is at least one. The calls are made one
// at a time, in order, and a failure never reaches the connection (it is logged: the app still works, in the foreground).
// With "Keep the app online for friend discovery in the background" on, the service is meant to stay. A page that has just opened
// knows nothing yet ("not online"), and goes online a moment later: stopping the service in between made the notification
// vanish while the app opened and come back later. So an empty list only stops it when it stays empty this long.
export const STOP_GRACE_MS = 20_000;

export function createKeepAlive(
  serviceFor: () => Promise<ConnectionService>,
  // Told what the service answered to a start (where the backend reaches it for calls)
  started?: (result: { microphone: boolean; ringPort?: number; ringToken?: string }) => void
) {
  let chain: Promise<unknown> = Promise.resolve();
  let last: string[] = [];
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const enqueue = (work: (service: ConnectionService) => Promise<void>): void => {
    chain = chain
      .then(async () => { await work(await serviceFor()); })
      .catch(e => { console.warn('[android] connection service:', e); });
  };
  const update = (labels: string[]): void => {
    last = labels;
    labelsNow = labels;
    for (const f of [...labelListeners]) { try { f(labels); } catch { /* a listener failed */ } }
    clearTimeout(stopTimer);
    stopTimer = undefined;
    if (!labels.length) {
      const stop = (): void => enqueue(service => service.stop());
      // Kept for friends in the background: wait to see that nothing comes online again (the page was only just opening)
      if (backgroundPref.keepOnline()) stopTimer = setTimeout(() => { stopTimer = undefined; if (!last.length) stop(); }, STOP_GRACE_MS);
      else stop();
      return;
    }
    // Decided now, not when the queued call runs: the checkbox may be changed again before it does
    const quiet = onlyOnline(labels) && !backgroundPref.showNotification();
    enqueue(async service => {
      const r = await service.start({ title: 'Libertad', speaker: speakerPref.get(), text: serviceText(labels), quiet });
      if (r) started?.(r);
    });
  };
  return {
    update,
    // The notification choice changed: post the notification again as it should be now
    refresh(): void { update(last); }
  };
}
