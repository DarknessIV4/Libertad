import { desktop } from './native.ts';
type TrayState = Parameters<NonNullable<typeof desktop>['updateTray']>[0];
import { ICON_PATHS } from './icons.ts';
import { session, sessions } from './session.svelte.ts';
import { voice, type TransmitMode } from './audio/voice.svelte.ts';
import { ui } from './ui.svelte.ts';
import { p2p } from './p2p.svelte.ts';
import { toggleMute, toggleDeafen, disconnectCall } from './shortcuts.svelte.ts';

type TrayLook = 'offline' | 'idle' | 'talking' | 'muted' | 'deafened';

const LOOK: Record<TrayLook, { bg: string; glyph: string }> = {
  offline: { bg: '#4a4c54', glyph: 'mic' },
  idle: { bg: '#141518', glyph: 'mic' }, // the app icon's black
  talking: { bg: '#2fb863', glyph: 'mic' },
  muted: { bg: '#e0443e', glyph: 'mic-off' },
  deafened: { bg: '#e0443e', glyph: 'headphones-off' }
};

const cache = new Map<TrayLook, string>();

// Square tile with a white glyph, like the rail tiles; 64 px so the OS can scale it down sharply
function drawIcon(look: TrayLook): string {
  const hit = cache.get(look);
  if (hit) return hit;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = LOOK[look].bg;
  ctx.fillRect(0, 0, size, size);
  ctx.translate(8, 8);
  ctx.scale(2, 2); // 24 unit glyph into 48 px
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2.6;
  ctx.lineCap = 'square';
  ctx.lineJoin = 'miter';
  ctx.stroke(new Path2D(ICON_PATHS[LOOK[look].glyph]));
  const url = canvas.toDataURL('image/png');
  cache.set(look, url);
  return url;
}

let trayCurrent: (() => TrayState) | null = null;
// Settings > Developer: shows each look of the tray icon for a moment, then puts the real one back
export async function trayTest(): Promise<void> {
  if (!desktop || !trayCurrent) throw new Error('The tray is not running.');
  const base = trayCurrent();
  try {
    for (const look of ['offline', 'idle', 'talking', 'muted', 'deafened'] as TrayLook[]) {
      desktop.updateTray({ ...base, icon: drawIcon(look), tooltip: `Test: ${look}` });
      await new Promise(r => setTimeout(r, 1200));
    }
  } finally { desktop.updateTray(trayCurrent()); }
}
// Mirrors voice state into the system tray and handles its menu
export function startTray(): void {
  if (!desktop) return;
  const api = desktop;

  const current = (): TrayState => {
      const self = session.self;
      const voiceSession = sessions.voiceSession;
      const connected = session.status === 'connected';
      const vSelf = voiceSession?.self;
      // A call with a friend or a group, when there is one, is the voice the tray shows
      const peer = p2p.group?.state === 'active' || p2p.call?.state === 'active';
      const muted = peer ? p2p.muted : !!(vSelf ? vSelf.selfMute || vSelf.mute : self?.selfMute);
      const deafened = peer ? p2p.deafened : !!(vSelf ? vSelf.selfDeaf || vSelf.deaf : self?.selfDeaf);
      const look: TrayLook = !connected && !voiceSession && !peer ? 'offline'
        : deafened ? 'deafened' : muted ? 'muted' : voice.transmitting ? 'talking' : 'idle';
      const server = voiceSession?.server?.label ?? session.server?.label ?? '';
      const state = { offline: 'not connected', idle: 'connected', talking: 'talking', muted: 'muted', deafened: 'deafened' }[look];
      return {
        icon: drawIcon(look),
        tooltip: server ? `Libertad: ${state} on ${server}` : peer ? `Libertad: ${state} in a call` : 'Libertad: not connected',
        connected: !!(voiceSession?.status === 'connected' || connected || peer),
        server,
        muted,
        deafened,
        mode: voice.settings.mode
      };
  };
  trayCurrent = current;

  $effect.root(() => {
    $effect(() => { api.updateTray(current()); });
    // A lost connection waiting for its next try: the window must not be put to sleep meanwhile (see applyHidden)
    $effect(() => { api.setBusy(sessions.list.some(s => s.reconnecting)); });
  });

  api.onTrayAction(action => {
    // Tray actions apply where voice runs: a call with a friend or a group, or else a server
    if (action === 'toggle-mute') toggleMute();
    else if (action === 'toggle-deafen') toggleDeafen();
    else if (action.startsWith('mode:')) voice.update({ mode: action.slice(5) as TransmitMode });
    else if (action === 'settings') { ui.settingsTab = 'quick'; ui.settingsOpen = true; }
    else if (action === 'disconnect') disconnectCall();
  });
}
