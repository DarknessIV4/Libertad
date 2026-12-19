// Settings > Developer > Screen sharing and video: the two performance tests.
//  - "Screen share": a screen or window is captured as when sharing, and encoded, sent and decoded by the same WebRTC code with the Share
//    dialog's settings (size, frame rate, bitrate limit, Prefer FPS or quality, hardware codec first). The sender and the viewer are both in
//    this page, joined by a local connection, so the network is left out and what is measured is the cost of the video itself.
//  - "Stream from file": a video file is played, and what the player shows is captured with captureStream() and sent the same way, as
//    Watch Together does when the host streams a file.
// Three stretches are measured one after the other: idle (nothing captured), capture (the capture runs, nobody receives) and stream. What the
// page does (frame times, late timers), what the computer does (CPU, the graphics chip, from electron/dev-sampler.ts) and the encoder and
// decoder numbers from getStats() are kept for each, so the cost of capturing and of encoding show separately.
// The delay is found by comparing what the sender shows with what the viewer got (src/core/bench-math.ts).
import { SHARE_BITRATES, tuneVideo, ratesFor, stereo } from './share.svelte.ts';
import { resolveBitrate } from '../core/share-bitrate.ts';
import { capScale } from './stream-quality.ts';
import { hardwareCodec } from './hw-codec.ts';
import { isAndroid } from './platform.ts';
import { summarize, round, mean, latencyWindows, pulseLevel, frameStats, type Series } from '../core/bench-math.ts';
import { hintsFor, type BenchConfig, type BenchKind, type BenchReport, type BenchSystem, type GpuLoad, type PhaseLoad } from '../core/bench-report.ts';
import { BusyPicture } from './bench-content.ts';
import type { BenchSample } from './native.ts';

export type { BenchConfig, BenchKind, BenchReport, BenchSystem, CodecChoice } from '../core/bench-report.ts';

export interface BenchSource {
  kind: BenchKind;
  label: string;
  // Screen: starts the capture (called after the idle stretch, so the capture's own cost shows)
  acquire?: () => Promise<MediaStream>;
  // Screen: the element painted with the pulse that the delay is read from
  pulseEl?: HTMLElement;
  // File: the player that has the file loaded; what it shows is what is sent
  hostVideo?: HTMLVideoElement;
}

export interface BenchHooks {
  sink: HTMLVideoElement;            // where the viewer's picture is shown (must be on the page: the browser decodes what is shown)
  sample?: () => Promise<BenchSample>;
  progress: (stage: string, percent: number) => void;
  signal: AbortSignal;
  // Ends the run from inside (the system's "stop sharing" ended the capture)
  stop: () => void;
  // What the page knows of the computer, kept in the report
  system?: BenchSystem;
}

export const IDLE_MS = 3000, CAPTURE_MS = 3000, WARMUP_MS = 2000;
export const abortError = () => new Error('Stopped.');

// Resolves after ms, or throws when the run is stopped
export const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(abortError());
  const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(abortError()); };
  signal.addEventListener('abort', onAbort, { once: true });
});

// ─── The screen, as the Share dialog asks for it ───
export async function captureScreen(fps: number, height: number, pick?: () => void): Promise<MediaStream> {
  const ask = (video: MediaTrackConstraints | boolean) => { pick?.(); return navigator.mediaDevices.getDisplayMedia({ video, audio: false }); };
  let stream: MediaStream;
  try {
    stream = await ask(isAndroid() ? { frameRate: { ideal: fps }, width: { ideal: Math.round(height * 16 / 9) }, height: { ideal: height } } : { frameRate: { ideal: fps } });
  } catch (e) {
    if (['NotAllowedError', 'AbortError', 'SecurityError'].includes((e as Error).name)) throw e;
    stream = await ask(true);
  }
  for (const t of stream.getVideoTracks()) t.applyConstraints({ frameRate: { ideal: fps } }).catch(() => {});
  return stream;
}

// ─── What the page does while a stretch runs ───
export class FrameMeter {
  private frames: number[] = [];
  private lags: number[] = [];
  private long = 0;
  private longMs = 0;
  private raf = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private po: PerformanceObserver | null = null;
  private last = 0;
  private expect = 0;

  start(): void {
    const tick = (t: number) => { if (this.last) this.frames.push(t - this.last); this.last = t; this.raf = requestAnimationFrame(tick); };
    this.raf = requestAnimationFrame(tick);
    this.expect = performance.now() + 10;
    this.timer = setInterval(() => { const now = performance.now(); this.lags.push(Math.max(0, now - this.expect)); this.expect = now + 10; }, 10);
    try {
      this.po = new PerformanceObserver(l => { for (const e of l.getEntries()) { this.long++; this.longMs += e.duration; } });
      this.po.observe({ entryTypes: ['longtask'] });
    } catch { /* not offered here */ }
  }
  stop() {
    cancelAnimationFrame(this.raf); clearInterval(this.timer); this.po?.disconnect();
    return { frames: this.frames, lags: this.lags, long: this.long, longMs: this.longMs };
  }
}

// The group a process belongs to in the tables (Electron's names are Browser, Tab, GPU, Utility and a few helpers)
const group = (type: string) => type === 'Tab' ? 'Renderer' : type === 'Browser' ? 'Main' : type === 'GPU' ? 'GPU process' : 'Utility';

export function loadOf(phase: PhaseLoad['phase'], seconds: number, m: ReturnType<FrameMeter['stop']>, vsync: number, samples: BenchSample[]): PhaseLoad {
  const fs = frameStats(m.frames, vsync);
  // The first sample after a gap has no earlier one to compare with: it reads 0
  const sys = samples.filter(s => s.sysCpu > 0).map(s => s.sysCpu);
  const kinds = new Map<string, number[]>();
  for (const s of samples) {
    const sums = new Map<string, number>();
    for (const p of s.procs) sums.set(group(p.type), (sums.get(group(p.type)) ?? 0) + p.cpu);
    for (const [k, v] of sums) kinds.set(k, [...(kinds.get(k) ?? []), v]);
  }
  const procCpu: Record<string, number> = {};
  for (const [k, v] of kinds) procCpu[k] = round(mean(v), 1);
  const byGpu = new Map<string, BenchSample['gpus']>();
  for (const s of samples) for (const g of s.gpus) byGpu.set(g.name, [...(byGpu.get(g.name) ?? []), g]);
  const col = (list: BenchSample['gpus'], k: 'util' | 'enc' | 'dec' | 'vramUsedMB' | 'powerW' | 'tempC') => list.map(g => g[k]).filter((v): v is number => v != null);
  const avg = (xs: number[]) => (xs.length ? round(mean(xs), 1) : null);
  const max = (xs: number[]) => (xs.length ? round(Math.max(...xs), 1) : null);
  const gpus: GpuLoad[] = [...byGpu].map(([name, list]) => ({
    name, util: avg(col(list, 'util')), utilMax: max(col(list, 'util')), enc: avg(col(list, 'enc')), encMax: max(col(list, 'enc')),
    dec: avg(col(list, 'dec')), decMax: max(col(list, 'dec')), vramMB: avg(col(list, 'vramUsedMB')), powerW: avg(col(list, 'powerW')), tempMaxC: max(col(list, 'tempC'))
  }));
  return {
    phase, seconds: round(seconds, 1), fps: fs.fps, frameMs: fs.frameMs, janks: fs.janks, longTasks: m.long, longTaskMs: Math.round(m.longMs),
    loopLagMs: summarize(m.lags), sysCpu: sys.length ? round(mean(sys), 1) : null,
    appCpu: samples.length ? round(mean(samples.map(s => s.procs.reduce((a, p) => a + p.cpu, 0))), 1) : null, procCpu, gpus
  };
}

// ─── The signal the delay is read from ───
// Screen: a panel the page paints in slowly changing greys (the sender side of the signal is what was painted, when)
export class Pulse {
  readonly series: Series = { t: [], v: [] };
  private raf = 0;
  private el: HTMLElement;
  // Called with every grey that is painted (the busy picture draws on top of it)
  private onLevel: ((v: number, t: number) => void) | null;
  constructor(el: HTMLElement, onLevel: ((v: number, t: number) => void) | null = null) { this.el = el; this.onLevel = onLevel; }
  start(): void {
    const tick = (t: number) => {
      const v = pulseLevel(t);
      this.el.style.background = `rgb(${v},${v},${v})`;
      this.onLevel?.(v, t);
      if (this.series.t.length < 60000) { this.series.t.push(t); this.series.v.push(v); }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }
  stop(): void { cancelAnimationFrame(this.raf); this.el.style.background = ''; }
}

// The average brightness (0 to 255) of what a video element shows now, from a small copy of the picture
export function lumaReader(): (v: HTMLVideoElement) => number {
  const w = 32, h = 18;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  return v => {
    if (!x) return NaN;
    try {
      x.drawImage(v, 0, 0, w, h);
      const d = x.getImageData(0, 0, w, h).data;
      let s = 0;
      for (let i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      return s / (d.length / 4);
    } catch { return NaN; }
  };
}

// Calls back for every frame the element draws, until the returned function is called
export function watchFrames(v: HTMLVideoElement, onFrame: (now: number, md: VideoFrameCallbackMetadata) => void): () => void {
  let id = 0, on = true;
  const cb: VideoFrameRequestCallback = (now, md) => { if (!on) return; onFrame(now, md); id = v.requestVideoFrameCallback(cb); };
  id = v.requestVideoFrameCallback(cb);
  return () => { on = false; try { v.cancelVideoFrameCallback(id); } catch { /* gone */ } };
}

// ─── getStats() ───
type Stat = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Snap { t: number; out?: Stat; src?: Stat; inb?: Stat; pair?: Stat; codec?: Stat; shown: number; played: number; dropped: number }

async function snapshot(pcS: RTCPeerConnection, pcR: RTCPeerConnection, sink: HTMLVideoElement, shown: () => number): Promise<Snap> {
  const [rs, rr] = await Promise.all([pcS.getStats(), pcR.getStats()]);
  const s = [...rs.values()] as Stat[], r = [...rr.values()] as Stat[];
  const out = s.find(x => x.type === 'outbound-rtp' && x.kind === 'video');
  const byId = new Map(s.map(x => [x.id as string, x]));
  const transport = s.find(x => x.type === 'transport' && x.selectedCandidatePairId);
  const pair = transport ? byId.get(transport.selectedCandidatePairId) : s.find(x => x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded');
  const q = sink.getVideoPlaybackQuality?.();
  return {
    t: performance.now(), out, pair,
    src: out?.mediaSourceId ? byId.get(out.mediaSourceId) : s.find(x => x.type === 'media-source' && x.kind === 'video'),
    codec: out?.codecId ? byId.get(out.codecId) : undefined,
    inb: r.find(x => x.type === 'inbound-rtp' && x.kind === 'video'),
    shown: shown(), played: q?.totalVideoFrames ?? 0, dropped: q?.droppedVideoFrames ?? 0
  };
}

const delta = (a: Stat | undefined, b: Stat | undefined, k: string): number => (Number(a?.[k]) || 0) - (Number(b?.[k]) || 0);
const ratio = (num: number, den: number, scale = 1) => (den > 0 ? num * scale / den : NaN);

const isSoftware = (name: string) => /openh264|libvpx|libaom|dav1d|ffmpeg|software|libx264/i.test(name);

// ─── The run ───
export async function runBench(source: BenchSource, cfg: BenchConfig, hooks: BenchHooks): Promise<BenchReport> {
  const { signal, sink } = hooks;
  const notes: string[] = [];
  const rb = resolveBitrate(cfg.bitrate, SHARE_BITRATES, cfg.height, cfg.fps);
  const screen = source.kind === 'screen';
  const total = (IDLE_MS + CAPTURE_MS + WARMUP_MS) / 1000 + cfg.seconds + 3;
  const started = performance.now();
  const progress = (stage: string) => hooks.progress(stage, Math.min(99, Math.round((performance.now() - started) / 10 / total)));

  if (document.hidden) notes.push('The window was hidden, so the page was not drawn at full rate: the page and delay numbers are not valid. Run the test again with the window in front.');
  const read = lumaReader();
  const busy = screen && source.pulseEl && cfg.content === 'busy' ? new BusyPicture(source.pulseEl) : null;
  const pulse = screen && source.pulseEl ? new Pulse(source.pulseEl, busy ? (v, t) => busy.draw(v, t) : null) : null;
  const light = !!cfg.light;
  const hostLuma: Series = { t: [], v: [] };
  const viewerLuma: Series = { t: [], v: [] };
  let stopHostWatch: (() => void) | null = null;
  let stopSinkWatch: (() => void) | null = null;
  let stream: MediaStream | null = null;
  let pcS: RTCPeerConnection | null = null, pcR: RTCPeerConnection | null = null;
  let measuring = false;
  let shownFrames = 0;
  const frameMetadata = { rxToScreen: [] as number[], reported: [] as number[] };
  const phases: PhaseLoad[] = [];
  let vsync = 16.7;

  // One stretch: the page's frame times and timers, and the computer's numbers once a second
  async function stretch(phase: PhaseLoad['phase'], ms: number, label: string, onTick?: () => Promise<void>): Promise<void> {
    const meter = new FrameMeter();
    const samples: BenchSample[] = [];
    meter.start();
    const t0 = performance.now();
    try {
      for (let i = 1; i * 1000 <= ms + 1; i++) {
        await sleep(Math.max(0, t0 + i * 1000 - performance.now()), signal);
        progress(`${label} ${i} of ${Math.round(ms / 1000)} s`);
        const [s] = await Promise.all([hooks.sample?.().catch(() => null), onTick?.()]);
        if (s) samples.push(s);
      }
    } finally {
      const m = meter.stop();
      const seconds = (performance.now() - t0) / 1000;
      // The refresh interval of this screen: the page's own frames while nothing else was going on
      if (phase === 'idle' && m.frames.length) vsync = summarize(m.frames).p50 || vsync;
      if (!signal.aborted) phases.push(loadOf(phase, seconds, m, vsync, samples));
    }
  }

  try {
    await hooks.sample?.().catch(() => null); // the first reading of the CPU counters has nothing to compare with
    // ─── Idle ───
    if (screen && !pulse) throw new Error('The test panel is not on the page.');
    busy?.start();
    pulse?.start();
    if (!screen) {
      const v = source.hostVideo!;
      v.muted = true; v.loop = true;
      await v.play().catch(() => { throw new Error('The player could not play this file.'); });
      for (let i = 0; i < 100 && v.readyState < 2; i++) await sleep(100, signal);
      if (v.readyState < 2) throw new Error('The file did not start playing. Is it a video this app can play?');
      stopHostWatch = watchFrames(v, now => { const l = read(v); if (Number.isFinite(l) && hostLuma.t.length < 60000) { hostLuma.t.push(now); hostLuma.v.push(l); } });
    }
    await stretch('idle', IDLE_MS, 'Measuring the page at rest');

    // ─── Capture, nobody receiving ───
    if (screen) {
      progress('Starting the capture');
      stream = await source.acquire!();
    } else {
      const v = source.hostVideo! as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream };
      stream = v.captureStream?.() ?? v.mozCaptureStream?.() ?? null;
      for (let i = 0; i < 50 && !stream?.getVideoTracks().some(t => t.readyState === 'live'); i++) await sleep(100, signal);
      if (!stream?.getVideoTracks().some(t => t.readyState === 'live')) throw new Error('The player gave no picture to send (captureStream is not available or the file has no video).');
    }
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('The capture has no video.');
    track.contentHint = !screen || cfg.mode === 'fps' ? 'motion' : 'detail';
    track.addEventListener('ended', () => { if (!signal.aborted) hooks.stop(); });
    const ts = track.getSettings();
    const sourceSize = `${ts.width ?? '?'}x${ts.height ?? '?'}${ts.frameRate ? ` @ ${Math.round(ts.frameRate)} fps` : ''}`;
    await stretch('capture', CAPTURE_MS, 'Capture running, nobody receiving');

    // ─── The stream: sender and viewer joined by a local connection ───
    progress('Connecting');
    const cS = new RTCPeerConnection({ iceServers: [] }), cR = new RTCPeerConnection({ iceServers: [] });
    pcS = cS; pcR = cR;
    cS.addEventListener('icecandidate', e => { if (e.candidate) cR.addIceCandidate(e.candidate).catch(() => {}); });
    cR.addEventListener('icecandidate', e => { if (e.candidate) cS.addIceCandidate(e.candidate).catch(() => {}); });
    const incoming = new MediaStream();
    cR.addEventListener('track', e => { incoming.addTrack(e.track); sink.srcObject = incoming; });

    const wantScale = capScale(ts.height ?? cfg.height, cfg.height, undefined);
    const shape = async (sender: RTCRtpSender) => {
      const params = sender.getParameters();
      if (!params.encodings?.length) params.encodings = [{}];
      params.degradationPreference = cfg.mode === 'fps' ? 'maintain-framerate' : 'maintain-resolution';
      for (const enc of params.encodings) {
        if (screen) { enc.priority = 'high'; enc.networkPriority = 'high'; }
        enc.maxBitrate = rb.bitrate * 1_000_000; enc.maxFramerate = cfg.fps; enc.scaleResolutionDownBy = wantScale;
      }
      await sender.setParameters(params);
    };
    let videoSender: RTCRtpSender | null = null;
    for (const t of stream.getTracks()) {
      const sender = cS.addTrack(t, stream);
      if (t.kind === 'video') { videoSender = sender; await shape(sender).catch(() => { /* as in the app: tried again below */ }); }
    }
    // The codec: Automatic is what the app does (the hardware codec first when the graphics card has one)
    let codecWhy = '';
    const offered = RTCRtpSender.getCapabilities('video');
    const tr = cS.getTransceivers().find(t => t.sender === videoSender);
    if (tr && offered) {
      let want: string | null = null;
      if (cfg.codec === 'auto') {
        want = await hardwareCodec(cfg.height, cfg.fps, rb.rate, cfg.pref ?? (cfg.av1 ? 'auto' : 'h264'));
        codecWhy = want ? `automatic: ${want.replace('video/', '')} first, the browser reports a power-efficient encoder for it` : 'automatic: the browser reports no hardware encoder, default order';
      } else {
        want = cfg.codec;
        codecWhy = 'chosen for this test';
      }
      if (want) {
        const mine = offered.codecs.filter(c => c.mimeType === want);
        if (!mine.length) throw new Error(`This browser cannot send ${want.replace('video/', '')}.`);
        const support = offered.codecs.filter(c => /^video\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));
        try { tr.setCodecPreferences(cfg.codec === 'auto' ? [...mine, ...offered.codecs.filter(c => c.mimeType !== want)] : [...mine, ...support]); } catch { notes.push('The codec order could not be set; the default order was used.'); }
      }
    }
    const rates = ratesFor(rb.bitrate);
    const offer = await cS.createOffer();
    await cS.setLocalDescription({ type: 'offer', sdp: tuneVideo(stereo(offer.sdp ?? ''), rates) });
    await cR.setRemoteDescription({ type: 'offer', sdp: cS.localDescription!.sdp });
    const answer = await cR.createAnswer();
    await cR.setLocalDescription({ type: 'answer', sdp: tuneVideo(stereo(answer.sdp ?? ''), rates) });
    await cS.setRemoteDescription({ type: 'answer', sdp: cR.localDescription!.sdp });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('The local connection did not come up.')), 8000);
      const check = () => { if (cS.connectionState === 'connected' && cR.connectionState === 'connected') { clearTimeout(t); resolve(); } else if (cS.connectionState === 'failed' || cR.connectionState === 'failed') { clearTimeout(t); reject(new Error('The local connection failed.')); } };
      cS.addEventListener('connectionstatechange', check); cR.addEventListener('connectionstatechange', check);
      signal.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
      check();
    });
    // Did what was set before the connection stick? (A setting that Chromium drops would be dropped in the app too.)
    if (videoSender) {
      const e = videoSender.getParameters().encodings?.[0];
      if (!e || e.maxBitrate !== rb.bitrate * 1_000_000 || Math.abs((e.scaleResolutionDownBy ?? 1) - wantScale) > 0.01 || (e.maxFramerate ?? 0) !== cfg.fps) {
        notes.push('The size, frame rate and bitrate limit set before connecting were not kept by the browser; they were set again after the connection came up. If the app only sets them before, the limits may not apply in a real stream.');
        await shape(videoSender).catch(() => {});
      }
    }

    // The viewer's side: every frame it draws, for the delay and the frame counts
    sink.muted = true;
    await sink.play().catch(() => {});
    stopSinkWatch = watchFrames(sink, (now, md) => {
      shownFrames++;
      // A light run reads no pixels: the frame counts are then the page's own, undisturbed
      const l = light ? NaN : read(sink);
      if (Number.isFinite(l) && viewerLuma.t.length < 60000) { viewerLuma.t.push(now); viewerLuma.v.push(l); }
      if (measuring && md.receiveTime && md.expectedDisplayTime) frameMetadata.rxToScreen.push(md.expectedDisplayTime - md.receiveTime);
      if (measuring && md.captureTime && md.expectedDisplayTime) frameMetadata.reported.push(md.expectedDisplayTime - md.captureTime);
    });
    await sleep(WARMUP_MS, signal);
    // After the warm-up the encoder must have made frames AND the viewer must have decoded some. Neither: the encoder is not working here.
    // Encoded but never decoded: the stream cannot be played by the viewer (an H.264 stream without its headers, say). Either way the run
    // stops now with the reason, instead of measuring nothing for the whole length.
    for (let i = 0; ; i++) {
      const s = await snapshot(cS, cR, sink, () => shownFrames);
      const encoded = Number(s.out?.framesEncoded) || 0, decoded = Number(s.inb?.framesDecoded) || 0;
      if (encoded > 0 && decoded > 0) break;
      if (i >= 6) {
        const name = cfg.codec === 'auto' ? '' : ` ${cfg.codec.replace('video/', '').replace('H264', 'H.264')}`;
        if (encoded > 0) throw new Error(`This device cannot send${name} here: the encoder made pictures, but the viewer could not decode any of them. Choose another codec.`);
        throw new Error(cfg.codec === 'auto'
          ? 'No video was encoded: this device has no working video encoder here (neither on the graphics chip nor on the processor), or the source showed nothing new.'
          : `This device cannot encode${name}: its encoder produced no picture (no hardware or software encoder works for it here). Choose another codec.`);
      }
      await sleep(500, signal);
    }

    // ─── Measured ───
    const acc: Record<string, number[]> = {};
    const add = (k: string, v: number) => { if (Number.isFinite(v)) (acc[k] ??= []).push(v); };
    let prev = await snapshot(cS, cR, sink, () => shownFrames);
    const first = prev;
    measuring = true;
    const viewerFrom = viewerLuma.t.length;
    await stretch('stream', cfg.seconds * 1000, 'Streaming', async () => {
      const cur = await snapshot(cS, cR, sink, () => shownFrames);
      const dt = (cur.t - prev.t) / 1000;
      if (dt > 0.2) {
        add('srcFps', delta(cur.src, prev.src, 'frames') / dt);
        add('encFps', delta(cur.out, prev.out, 'framesEncoded') / dt);
        add('decFps', delta(cur.inb, prev.inb, 'framesDecoded') / dt);
        add('shownFps', (cur.shown - prev.shown) / dt);
        add('kbps', delta(cur.out, prev.out, 'bytesSent') * 8 / dt / 1000);
        add('target', (Number(cur.out?.targetBitrate) || NaN) / 1000);
        add('encodeMs', ratio(delta(cur.out, prev.out, 'totalEncodeTime'), delta(cur.out, prev.out, 'framesEncoded'), 1000));
        add('sendDelayMs', ratio(delta(cur.out, prev.out, 'totalPacketSendDelay'), delta(cur.out, prev.out, 'packetsSent'), 1000));
        add('qp', ratio(delta(cur.out, prev.out, 'qpSum'), delta(cur.out, prev.out, 'framesEncoded')));
        add('decodeMs', ratio(delta(cur.inb, prev.inb, 'totalDecodeTime'), delta(cur.inb, prev.inb, 'framesDecoded'), 1000));
        add('jitterMs', ratio(delta(cur.inb, prev.inb, 'jitterBufferDelay'), delta(cur.inb, prev.inb, 'jitterBufferEmittedCount'), 1000));
        add('procMs', ratio(delta(cur.inb, prev.inb, 'totalProcessingDelay'), delta(cur.inb, prev.inb, 'framesDecoded'), 1000));
        add('rttMs', (Number(cur.pair?.currentRoundTripTime) || NaN) * 1000);
      }
      prev = cur;
    });
    measuring = false;
    const last = prev;

    // The delay: what the sender showed against what the viewer's frames show, over the measured part
    const src = screen ? pulse!.series : hostLuma;
    const rcv: Series = { t: viewerLuma.t.slice(viewerFrom), v: viewerLuma.v.slice(viewerFrom) };
    const latency = light ? null : latencyWindows(src, rcv, { minStd: 1, minR: screen ? 0.75 : 0.6 });
    if (light) {
      notes.push('Light run: the viewer\'s pixels were not read, so there is no delay figure; the frame counts are not disturbed by the test.');
    } else if (!latency) {
      notes.push(screen
        ? 'The delay could not be read: the viewer\'s picture did not follow the pulsing panel. Choose the screen or window that shows Libertad (the panel covers the window) and keep it in front.'
        : 'The delay could not be read: the picture of this file changes too little (a still or dark scene) to tell one moment from another. Try a file with motion.');
    }

    const q = (k: string) => summarize(acc[k] ?? []);
    const cs = (v: boolean | undefined) => (typeof v === 'boolean' ? v : null);
    const encoder = String(last.out?.encoderImplementation ?? '');
    const decoder = String(last.inb?.decoderImplementation ?? '');
    const lim = (k: string) => Math.max(0, (Number(last.out?.qualityLimitationDurations?.[k]) || 0) - (Number(first.out?.qualityLimitationDurations?.[k]) || 0));
    const reason = String(last.out?.qualityLimitationReason ?? 'none');
    const report: BenchReport = {
      id: `${Date.now().toString(36)}`, at: new Date().toISOString(), kind: source.kind, source: source.label, config: cfg,
      sourceSize, sentSize: last.out?.frameWidth ? `${last.out.frameWidth}x${last.out.frameHeight}` : '',
      codec: String(last.codec?.mimeType ?? '').replace('video/', ''), codecWhy,
      encoder, encoderHw: cs(last.out?.powerEfficientEncoder) ?? (encoder ? (isSoftware(encoder) ? false : null) : null),
      decoder, decoderHw: cs(last.inb?.powerEfficientDecoder) ?? (decoder ? (isSoftware(decoder) ? false : null) : null),
      fps: { source: q('srcFps'), encoded: q('encFps'), decoded: q('decFps'), shown: q('shownFps') },
      kbps: q('kbps'), targetKbps: q('target'), encodeMs: q('encodeMs'), sendDelayMs: q('sendDelayMs'), qp: q('qp'),
      decodeMs: q('decodeMs'), jitterBufferMs: q('jitterMs'), processingMs: q('procMs'),
      rxToScreenMs: summarize(frameMetadata.rxToScreen), reportedMs: summarize(frameMetadata.reported), rttMs: q('rttMs'),
      keyframes: delta(last.out, first.out, 'keyFramesEncoded'), nacks: delta(last.out, first.out, 'nackCount'), plis: delta(last.out, first.out, 'pliCount'),
      packetsLost: delta(last.inb, first.inb, 'packetsLost'), decoderDropped: delta(last.inb, first.inb, 'framesDropped'),
      freezes: delta(last.inb, first.inb, 'freezeCount'), freezeSeconds: round(delta(last.inb, first.inb, 'totalFreezesDuration'), 2), shownDropped: last.dropped - first.dropped,
      limited: { reason: reason === 'none' ? '' : reason, cpuSeconds: round(lim('cpu'), 1), bandwidthSeconds: round(lim('bandwidth'), 1) },
      latency, phases, gpuNote: '', hints: [], notes, system: hooks.system
    };
    // Nothing reached the screen: say so instead of a table of zeros
    if (!report.fps.encoded.n || report.fps.encoded.avg === 0) throw new Error('No video was encoded during the test. The capture may have stopped, or the source showed nothing new.');
    if (hooks.sample) {
      const none = phases.every(p => p.sysCpu == null);
      if (none) notes.push('The computer\'s CPU and graphics numbers could not be read.');
      if (!phases.some(p => p.gpus.length)) { const s = await hooks.sample().catch(() => null); if (s?.note) report.gpuNote = s.note; }
    } else {
      report.gpuNote = 'CPU and graphics numbers are only read by the desktop app.';
    }
    notes.push('Sender and viewer are both on this computer joined by a local connection: the real network is not in these numbers. A real viewer adds half the round trip time, the line\'s jitter and, in a call with several viewers, one more encode.');
    notes.push('The delay is accurate to about one to two frames. The viewer also decodes and draws on this computer, so its cost is in the numbers.');
    report.hints = hintsFor(report);
    hooks.progress('Done', 100);
    return report;
  } finally {
    pulse?.stop();
    busy?.stop();
    stopHostWatch?.(); stopSinkWatch?.();
    try { pcS?.close(); pcR?.close(); } catch { /* closed */ }
    sink.srcObject = null;
    stream?.getTracks().forEach(t => t.stop());
    if (!screen) source.hostVideo?.pause();
  }
}
