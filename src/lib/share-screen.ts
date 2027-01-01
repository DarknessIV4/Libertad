// Which display a screen share shows, where the system does not say (Wayland's picker). A display whose size alone matches
// the captured picture is the one. Otherwise, with several displays, the main process puts a square in the middle of each and
// changes its colour (electron/share-pointer.ts), and we watch the middle of the captured picture. When that does not settle
// it either, the person is asked. Done once, as the share starts.
import { desktop } from './native.ts';
import { displayBySize, probedDisplay, type Rgb } from '../core/share-pointer.ts';

// Time for a square to be painted (and any fade-in to end) and for its frame to arrive
const SETTLE_MS = 900;
// How much longer the second colour is waited for, looking again every so often
const AGAIN_MS = 300, AGAIN = 7;

// How long the first frame is waited for, to take the picture's size from
const FRAME_MS = 100, FRAMES = 15;

// Chromium scales a capture down to fit the screen the app's window is on unless more is asked for, and again as soon as
// other constraints are applied to the track. So the shared screen's own size is asked for and read straight after the
// capture, before anything else is done to the track.
export const FULL_SIZE = { width: { ideal: 7680 }, height: { ideal: 4320 } };
const sizes = new WeakMap<MediaStreamTrack, { width: number; height: number }>();

export async function noteSize(track: MediaStreamTrack | undefined): Promise<void> {
  if (!track) return;
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = new MediaStream([track]);
  void video.play().catch(() => {});
  for (let i = 0; i < FRAMES && !video.videoWidth; i++) await new Promise(r => setTimeout(r, FRAME_MS));
  if (video.videoWidth) sizes.set(track, { width: video.videoWidth, height: video.videoHeight });
  video.srcObject = null;
}

// 0: not known (a single window is shared, or there is no need to look)
export async function findSharedDisplay(track: MediaStreamTrack | undefined): Promise<number> {
  if (!track || !desktop?.pointerProbe || !desktop.pointerDisplays) return 0;
  let video: HTMLVideoElement | null = null;
  let copy: MediaStreamTrack | null = null;
  try {
    // None where the system does say which screen it is
    const displays = await desktop.pointerDisplays();
    if (!displays.length) return 0;
    const surface = (track.getSettings() as MediaTrackSettings & { displaySurface?: string }).displaySurface ?? '';
    const picture = sizes.get(track);
    console.warn(`[share] pointer: picture ${picture ? `${picture.width}x${picture.height}` : 'unknown'}, surface ${surface || 'unknown'}, displays ${displays.map(d => `${d.width}x${d.height}`).join(' ')}`);
    // One display and the capture says it is a whole screen: nothing to tell apart. One that says anything else is still looked
    // for, as the system's picker does not always name a whole screen as one
    if (displays.length === 1 && surface === 'monitor') return displays[0].id;
    const size = sizes.get(track);
    const bySize = size ? displayBySize(size.width, size.height, displays) : 0;
    if (bySize) return bySize;
    // Reading starts before the squares appear: a still screen sends a new frame only when something on it changes. Not
    // awaited, as play() does not resolve until there is a frame
    copy = track.clone();
    video = document.createElement('video');
    video.muted = true;
    video.srcObject = new MediaStream([copy]);
    void video.play().catch(() => {});
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 4;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const look = async (wait: number): Promise<Rgb | null> => {
      await new Promise(r => setTimeout(r, wait));
      const w = video!.videoWidth, h = video!.videoHeight;
      if (!w || !h) return null;
      ctx.drawImage(video!, w / 2 - 8, h / 2 - 8, 16, 16, 0, 0, 4, 4);
      const [r, g, b] = ctx.getImageData(1, 1, 1, 1).data;
      return [r, g, b];
    };
    const first = await desktop.pointerProbe(0);
    if (!first.length) return 0;
    const before = await look(SETTLE_MS);
    const second = await desktop.pointerProbe(1);
    const marks = first.map((m, i) => ({ display: m.display, from: m.rgb, to: second[i].rgb }));
    let after: Rgb | null = null, found: number | null = null;
    // A slow compositor may take a while, so it is looked at again until it fits
    for (let i = 0; i <= AGAIN && !found && track.readyState === 'live'; i++) {
      after = await look(i ? AGAIN_MS : SETTLE_MS);
      found = before && after ? probedDisplay(before, after, marks) : null;
    }
    await desktop.pointerProbe(null);
    if (found) return found;
    console.warn(`[share] the shared screen was not found in the picture (saw ${before?.join(',')} then ${after?.join(',')})`);
    if (track.readyState !== 'live') return 0;
    return await desktop.pointerAsk?.() ?? 0;
  } catch (e) {
    console.warn('[share] could not look for the shared screen:', e);
    void desktop.pointerProbe(null).catch(() => {});
    return 0;
  } finally {
    if (video) video.srcObject = null;
    copy?.stop();
  }
}
