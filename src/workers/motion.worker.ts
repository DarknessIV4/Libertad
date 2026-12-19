// Watches a copy of the shared screen for motion (src/core/motion.ts) and tells the page when it goes idle and when it moves again.
// The page sends the track (a clone of the capture, moved here) and the idle time; it hears `up` when frames are being read,
// `unsupported` when this worker cannot read them (the page then does it itself), and `idle` with true or false.
import { IdleTracker, MOTION_W, MOTION_H } from '../core/motion.ts';

interface Scope {
  postMessage(m: unknown): void;
  addEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
}
const scope = self as unknown as Scope;

type Processor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> };

let started = false;
scope.addEventListener('message', e => {
  const m = e.data as { track?: MediaStreamTrack; idleAfterMs?: number; stop?: boolean };
  if (m.stop) { self.close(); return; }
  if (started || !m.track) return;
  started = true;
  void run(m.track, m.idleAfterMs ?? 2000);
});

async function run(track: MediaStreamTrack, idleAfterMs: number): Promise<void> {
  const P = (globalThis as unknown as { MediaStreamTrackProcessor?: Processor }).MediaStreamTrackProcessor;
  if (!P || typeof OffscreenCanvas === 'undefined') { scope.postMessage({ t: 'unsupported' }); return; }
  const ctx = new OffscreenCanvas(MOTION_W, MOTION_H).getContext('2d', { willReadFrequently: true });
  if (!ctx) { scope.postMessage({ t: 'unsupported' }); return; }
  const reader = new P({ track }).readable.getReader();
  const idle = new IdleTracker(idleAfterMs, Date.now());
  setInterval(() => { const r = idle.tick(Date.now()); if (r !== null) scope.postMessage({ t: 'idle', v: r }); }, 250);
  let first = true;
  for (;;) {
    const { done, value: frame } = await reader.read().catch(() => ({ done: true, value: undefined }));
    if (done || !frame) break;
    if (first) { first = false; scope.postMessage({ t: 'up' }); }
    const now = performance.now();
    if (idle.due(now)) {
      try {
        ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0, MOTION_W, MOTION_H);
        const r = idle.look(now, Date.now(), ctx.getImageData(0, 0, MOTION_W, MOTION_H).data);
        if (r !== null) scope.postMessage({ t: 'idle', v: r });
      } catch { /* a frame that cannot be read counts as nothing */ }
    }
    frame.close();
  }
}
