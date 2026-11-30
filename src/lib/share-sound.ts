// The sound of a screen share, in one place: what the Share dialog adds before sharing starts, and what the menu of the screen
// button (right-click, or hold on a phone) adds or takes away while sharing runs. Each system has its own way to capture it.
//
//   pipewire  Linux: a virtual microphone fed by everything except this app, or by one program
//   system    Windows / macOS: the desktop app captures everything except this app and hands over PCM
//   loopback  whole-system sound that comes with a capture request (its video part is dropped)
//   android   the phone's own sound (AudioPlaybackCapture), switched in the running capture (android-capture.ts)
//   browser   the browser asks again which tab or screen, and whether its sound is shared
//   none      nothing can be captured here

import { desktop } from './native.ts';
import { systemAudioTrack } from './audio/system-feed.ts';
import { androidSound } from './android-capture.ts';

export type { SoundKind, SoundInfo } from './sound-options.ts';
import type { SoundInfo } from './sound-options.ts';
export { soundOptions } from './sound-options.ts';

export async function soundInfo(): Promise<SoundInfo> {
  try {
    if (desktop) {
      const i = await desktop.shareInfo();
      return { audio: i.audio, micLabel: i.micLabel };
    }
  } catch { /* the desktop app did not answer: no sound */ }
  if (desktop) return { audio: 'none', micLabel: '' };
  if (androidSound.supported()) return { audio: 'android', micLabel: '' };
  const canCapture = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia;
  return { audio: canCapture ? 'browser' : 'none', micLabel: '' };
}

export interface CapturedSound {
  track: MediaStreamTrack;
  // A capture the desktop app runs for this track (shareAudioStop ends it)
  usesVirtualMic: boolean;
}

// The virtual microphone shows up as a recording device a moment after it is created
async function virtualMic(label: string): Promise<MediaStreamTrack> {
  const find = async () => (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === 'audioinput' && d.label.includes(label));
  let device = await find();
  for (let i = 0; i < 20 && !device; i++) {
    await new Promise(r => setTimeout(r, 150));
    device = await find();
  }
  if (!device) throw new Error('The audio capture device did not appear.');
  const s = await navigator.mediaDevices.getUserMedia({
    audio: { deviceId: { exact: device.deviceId }, echoCancellation: false, autoGainControl: false, noiseSuppression: false, channelCount: 2 }
  });
  return s.getAudioTracks()[0];
}

// Only the sound of a capture request: the picture that comes with it is let go
async function soundOfDisplayRequest(): Promise<MediaStreamTrack> {
  const extra = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  extra.getVideoTracks().forEach(t => t.stop());
  const track = extra.getAudioTracks()[0];
  if (!track) throw new Error('No sound was offered. Choose a tab or screen and tick the box to share its sound.');
  return track;
}

// choice: 'all' or 'app:<name>'. Resolves with the track; on failure whatever was started is stopped again.
// sourceId: the screen or window being shared (some systems tie the sound to it)
export async function captureSound(info: SoundInfo, choice: string, sourceId = ''): Promise<CapturedSound> {
  if (!choice) throw new Error('No sound was chosen');
  switch (info.audio) {
    case 'pipewire': {
      await desktop!.shareAudioStart(choice === 'all' ? { kind: 'all' } : { kind: 'app', name: choice.slice(4) });
      try {
        return { track: await virtualMic(info.micLabel), usesVirtualMic: true };
      } catch (e) {
        void desktop!.shareAudioStop();
        throw e;
      }
    }
    case 'system':
      // Everything but this app, captured by the desktop app and turned into a track here
      return { track: await systemAudioTrack(desktop!.onSharePcm, () => desktop!.shareAudioStart({ kind: 'all' }), () => { void desktop!.shareAudioStop(); }), usesVirtualMic: true };
    case 'loopback':
      // System sound comes with a capture request; only its audio track is kept
      if (sourceId) desktop!.pickScreenSource(sourceId);
      return { track: await soundOfDisplayRequest(), usesVirtualMic: false };
    case 'android': {
      const track = await androidSound.set(true);
      if (!track) throw new Error('The phone could not share its sound. It needs Android 10 or newer, the microphone permission, and an app that allows being captured.');
      return { track, usesVirtualMic: false };
    }
    case 'browser':
      return { track: await soundOfDisplayRequest(), usesVirtualMic: false };
    default:
      throw new Error('Sound can not be shared on this system.');
  }
}

// Ends what captureSound started for a track that is let go (the track itself is stopped by the caller)
export async function releaseSound(info: SoundInfo | null, usesVirtualMic: boolean): Promise<void> {
  if (usesVirtualMic) await desktop?.shareAudioStop().catch(() => {});
  if (info?.audio === 'android') await androidSound.set(false).catch(() => null);
}
