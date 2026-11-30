// Hands a video address to the phone's own video player, the way Stremio does on Android: VLC, MX Player, mpv, Just Player,
// anything that opens a video. Those players decode everything (HEVC, AV1, DTS, AC3, any container) and show the subtitle
// tracks inside the file, which the WebView can not. Used by Torrent Together (torrent-external.svelte.ts).
//
// The native side is LibertadPlayerPlugin (mobile/android/templates). Only loaded on Android.

import { loadPlugin, withTimeout } from './capacitor-plugin.ts';
import { isAndroid } from './platform.ts';

export interface VideoPlayer { pkg: string; label: string }

export interface PlayRequest {
  url: string;
  title?: string;
  // Where to start, in milliseconds
  positionMs?: number;
  // A subtitle file on a local address (.srt), shown from the start by players that take one (VLC, MX Player)
  subtitleUrl?: string;
  subtitleName?: string;
  // The video's type ("video/x-matroska"); video/* when unknown
  mime?: string;
  // The player to use (a package name from players()); the system's "open with" list when absent
  pkg?: string;
}

// What a player reports when it is closed (VLC and MX Player do; others report nothing)
export interface PlayResult {
  // The player was left before anything played, or does not report back
  cancelled: boolean;
  positionMs: number;
  durationMs: number;
  // The video played to its end
  ended: boolean;
}

interface PlayerPlugin {
  players(): Promise<{ players: VideoPlayer[] }>;
  play(request: PlayRequest): Promise<Partial<PlayResult>>;
  openStore(options: { pkg: string }): Promise<void>;
}

const plugin = () => loadPlugin<PlayerPlugin>('LibertadPlayer');

// Where each well-known player is found, for the person who has none
export const PLAYER_SUGGESTIONS: VideoPlayer[] = [
  { pkg: 'org.videolan.vlc', label: 'VLC' },
  { pkg: 'com.mxtech.videoplayer.ad', label: 'MX Player' },
  { pkg: 'is.xyz.mpv', label: 'mpv' }
];

export const playerAvailable = (): boolean => isAndroid();

// The players installed on this phone (without this app)
export async function listPlayers(): Promise<VideoPlayer[]> {
  if (!isAndroid()) return [];
  const { players } = await withTimeout((await plugin()).players(), 6000, 'The phone');
  return Array.isArray(players) ? players : [];
}

// Opens the video in the player and answers when the person comes back from it. No timeout: a film takes hours.
export async function playExternal(request: PlayRequest): Promise<PlayResult> {
  if (!isAndroid()) throw new Error('An external player is only available in the Android app.');
  const r = await (await plugin()).play(request);
  return {
    cancelled: !!r.cancelled,
    positionMs: Math.max(0, Math.round(Number(r.positionMs) || 0)),
    durationMs: Math.max(0, Math.round(Number(r.durationMs) || 0)),
    ended: !!r.ended
  };
}

export async function openPlayerStore(pkg: string): Promise<void> {
  if (isAndroid()) await withTimeout((await plugin()).openStore({ pkg }), 6000, 'The phone');
}

// The player the person chose to use every time ('' = ask), kept on this phone
const PLAYER_KEY = 'libertad.android.player';
export const playerPref = {
  get(): string { try { return localStorage.getItem(PLAYER_KEY) ?? ''; } catch { return ''; } },
  set(pkg: string): void { try { if (pkg) localStorage.setItem(PLAYER_KEY, pkg); else localStorage.removeItem(PLAYER_KEY); } catch { /* not kept */ } }
};

const MIME: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime',
  avi: 'video/x-msvideo', ogv: 'video/ogg', ts: 'video/mp2t', m2ts: 'video/mp2t', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  wmv: 'video/x-ms-wmv', flv: 'video/x-flv'
};
export const mimeOfName = (name: string): string => MIME[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'video/*';
