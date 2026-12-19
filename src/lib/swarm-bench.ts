// Settings > Developer > Screen sharing and video: the swarm test. The real swarm encoder (frame-hub.ts), the real sharer and viewer nodes
// (core/swarm.ts) and the real decoder (swarm-decoder.ts) run in this page, joined by a simulated line (core/sim-link.ts) with the loss,
// delay, jitter and rate limit that are set for the run. What is not real: the line (no congestion control; a lost fragment loses its
// whole piece, as on an unreliable data channel) and that there is one viewer on one link, with no forwarding between viewers.
// Measured as in the screen test: the page and the computer in three stretches (at rest, capture running, streaming), the frame rates at
// each step, and the delay from the pulsing panel.
// NOT TESTED in a running app. The parts it is made of are unit tested (test/swarm-*.test.ts, test/sim-link.test.ts).
import { SHARE_BITRATES } from './share.svelte.ts';
import { resolveBitrate } from '../core/share-bitrate.ts';
import { SwarmNode, type Frame } from '../core/swarm.ts';
import { SMALL_PIECE, MIN_PIECE, PIECE_PAYLOAD } from '../core/swarm-frames.ts';
import { newStreamKey, randomStreamId, StreamVerifier } from '../core/swarm-auth.ts';
import { SimLink, type SimOptions } from '../core/sim-link.ts';
import type { Encoding } from '../core/swarm-caps.ts';
import { swarmOrderFor } from '../core/codec-pref.ts';
import { FrameHub, probeHub, probeReason, type HubShape } from './frame-hub.ts';
import { SwarmDecoder } from './swarm-decoder.ts';
import { BusyPicture } from './bench-content.ts';
import { Pulse, FrameMeter, loadOf, lumaReader, watchFrames, sleep, IDLE_MS, CAPTURE_MS, WARMUP_MS, type BenchSource, type BenchHooks } from './stream-bench.ts';
import { summarize, round, latencyWindows, type Series } from '../core/bench-math.ts';
import { hintsFor, type BenchConfig, type BenchReport, type PhaseLoad, type SwarmBenchInfo } from '../core/bench-report.ts';
import type { BenchSample } from './native.ts';

// The line between the sharer and the viewer
export interface SwarmLine {
  lossPct: number;     // packet loss, percent
  delayMs: number;     // one way
  jitterMs: number;
  rateMbit: number;    // 0: no limit
  fragment: number;    // bytes per packet (a lost one loses the whole piece), 0: none
  piece: number;       // bytes of a piece the sharer cuts a frame into (the app sends SMALL_PIECE)
}

export const SWARM_LINE: SwarmLine = { lossPct: 0, delayMs: 20, jitterMs: 4, rateMbit: 0, fragment: 1200, piece: SMALL_PIECE };

export function swarmOrder(cfg: BenchConfig): Encoding[] {
  if (cfg.codec === 'video/AV1') return ['av1'];
  if (cfg.codec === 'video/H264') return ['h264'];
  if (cfg.codec === 'auto') return swarmOrderFor(cfg.pref ?? (cfg.av1 ? 'auto' : 'h264'));
  throw new Error('The swarm sends AV1 or H.264 only. Choose one of them, or Automatic.');
}

export async function runSwarmBench(source: BenchSource, cfg: BenchConfig, line: SwarmLine, hooks: BenchHooks): Promise<BenchReport> {
  const { signal, sink } = hooks;
  const notes: string[] = [];
  const order = swarmOrder(cfg);
  const rb = resolveBitrate(cfg.bitrate, SHARE_BITRATES, cfg.height, cfg.fps);
  const total = (IDLE_MS + CAPTURE_MS + WARMUP_MS) / 1000 + cfg.seconds + 3;
  const started = performance.now();
  const progress = (stage: string) => hooks.progress(stage, Math.min(99, Math.round((performance.now() - started) / 10 / total)));
  if (document.hidden) notes.push('The window was hidden, so the page was not drawn at full rate: the page and delay numbers are not valid. Run the test again with the window in front.');
  if (!source.pulseEl || !source.acquire) throw new Error('The test panel is not on the page.');

  const light = !!cfg.light;
  const read = lumaReader();
  const busy = cfg.content === 'busy' ? new BusyPicture(source.pulseEl) : null;
  const pulse = new Pulse(source.pulseEl, busy ? (v, t) => busy.draw(v, t) : null);
  const viewerLuma: Series = { t: [], v: [] };
  const phases: PhaseLoad[] = [];
  let vsync = 16.7;
  let stream: MediaStream | null = null;
  let stopSinkWatch: (() => void) | null = null;
  let hub: FrameHub | null = null;
  let sharer: SwarmNode | null = null, viewer: SwarmNode | null = null;
  let decoder: SwarmDecoder | null = null;
  let down: SimLink | null = null, up: SimLink | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let overload = '', failed = '';
  let measuring = false, shownFrames = 0, published = 0;
  let lastShown = 0, freezes = 0, freezeSeconds = 0;
  const frameMetadata = { rxToScreen: [] as number[], reported: [] as number[] };

  async function stretch(phase: PhaseLoad['phase'], ms: number, label: string, onTick?: () => void): Promise<void> {
    const meter = new FrameMeter();
    const samples: BenchSample[] = [];
    meter.start();
    const t0 = performance.now();
    try {
      for (let i = 1; i * 1000 <= ms + 1; i++) {
        await sleep(Math.max(0, t0 + i * 1000 - performance.now()), signal);
        progress(`${label} ${i} of ${Math.round(ms / 1000)} s`);
        const s = await hooks.sample?.().catch(() => null);
        if (s) samples.push(s);
        onTick?.();
      }
    } finally {
      const m = meter.stop();
      const seconds = (performance.now() - t0) / 1000;
      if (phase === 'idle' && m.frames.length) vsync = summarize(m.frames).p50 || vsync;
      if (!signal.aborted) phases.push(loadOf(phase, seconds, m, vsync, samples));
    }
  }

  try {
    await hooks.sample?.().catch(() => null);
    busy?.start();
    pulse.start();
    await stretch('idle', IDLE_MS, 'Measuring the page at rest');

    progress('Starting the capture');
    stream = await source.acquire();
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('The capture has no video.');
    track.contentHint = cfg.mode === 'fps' ? 'motion' : 'detail';
    track.addEventListener('ended', () => { if (!signal.aborted) hooks.stop(); });
    const ts = track.getSettings();
    const sourceSize = `${ts.width ?? '?'}x${ts.height ?? '?'}${ts.frameRate ? ` @ ${Math.round(ts.frameRate)} fps` : ''}`;
    await stretch('capture', CAPTURE_MS, 'Capture running, nobody receiving');

    // ─── The swarm: encoder, the two nodes, the line, the decoder ───
    progress('Starting the swarm');
    const h = Math.min(ts.height ?? cfg.height, cfg.height);
    const w = Math.round(h * (ts.width && ts.height ? ts.width / ts.height : 16 / 9));
    const shape: HubShape = { width: w, height: h, fps: cfg.fps, bitrate: rb.bitrate * 1_000_000, screen: true, mode: cfg.mode };
    const probe = await probeHub(order, shape);
    if (!probe) throw new Error(`The swarm cannot encode on this computer: ${probeReason() || 'no reason given'}.`);
    let hwAccepted: boolean | null = null;
    try { hwAccepted = !!(await VideoEncoder.isConfigSupported({ ...probe.config, hardwareAcceleration: 'prefer-hardware' })).supported; } catch { hwAccepted = null; }

    const key = await newStreamKey();
    const streamId = randomStreamId();
    const simOpts = (rate: number): SimOptions => ({
      loss: line.lossPct / 100, delayMs: line.delayMs, jitterMs: line.jitterMs, rateBps: rate, fragment: line.fragment,
      rand: Math.random, now: () => performance.now(), later: (fn, ms) => { setTimeout(fn, ms); }
    });
    // The sharer's link is the viewer's (id 2) and the viewer's link is the sharer's (id 1), as in the app
    down = new SimLink(2, simOpts(line.rateMbit * 1_000_000));
    up = new SimLink(1, simOpts(0));
    // The pieces are cut as the app cuts them (SMALL_PIECE); the field lets a run compare other sizes, as 16000 was before
    const pieceSize = Math.min(PIECE_PAYLOAD, Math.max(MIN_PIECE, Math.round(Number(line.piece)) || SMALL_PIECE));
    const sharerNode = sharer = new SwarmNode({ now: () => Date.now(), streamId, key, epoch: 1, rho: 1.25, pieceSize, requestEncoderKey: () => hub?.keyFrame() });
    const viewerNode = viewer = new SwarmNode({
      now: () => Date.now(), streamId, verifier: new StreamVerifier(streamId, key.alg, key.publicKey),
      onFrame: f => {
        if (f.audio) return;
        if (!decoder) {
          decoder = new SwarmDecoder(hub?.stats().codec ?? probe.config.codec, { first: () => {}, needKey: () => viewerNode.askKey(), fail: why => { failed = why; } }, null);
          sink.srcObject = new MediaStream([decoder.track]);
        }
        decoder.push(f as Frame);
      }
    });
    down.deliver = b => { void viewerNode.receive(1, b); };
    up.deliver = b => { void sharerNode.receive(2, b); };
    sharerNode.addLink(down, 3);
    viewerNode.addLink(up, 3);
    timer = setInterval(() => { sharerNode.tick(); viewerNode.tick(); }, 50);
    hub = new FrameHub(probe, shape, track, f => { published++; void sharerNode.publish(f); });
    hub.onOverload = why => { overload = why || 'the encoder cannot keep up'; hooks.stop(); };

    sink.muted = true;
    await sink.play().catch(() => {});
    stopSinkWatch = watchFrames(sink, (now, md) => {
      shownFrames++;
      if (measuring) {
        const gap = now - lastShown;
        if (lastShown && gap > 250) { freezes++; freezeSeconds += gap / 1000; }
      }
      lastShown = now;
      const l = light ? NaN : read(sink);
      if (Number.isFinite(l) && viewerLuma.t.length < 60000) { viewerLuma.t.push(now); viewerLuma.v.push(l); }
      if (measuring && md.receiveTime && md.expectedDisplayTime) frameMetadata.rxToScreen.push(md.expectedDisplayTime - md.receiveTime);
      if (measuring && md.captureTime && md.expectedDisplayTime) frameMetadata.reported.push(md.expectedDisplayTime - md.captureTime);
    });
    await sleep(WARMUP_MS, signal);

    // ─── Measured ───
    const acc: Record<string, number[]> = {};
    const add = (k: string, v: number) => { if (Number.isFinite(v)) (acc[k] ??= []).push(v); };
    const snap = () => ({
      s: { ...sharerNode.stats }, v: { ...viewerNode.stats }, sent: down!.sent, lost: down!.lost,
      pub: published, skipped: decoder?.skipped ?? 0, restarts: decoder?.restarts ?? 0, dropped: sink.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0
    });
    const first = snap();
    const viewerFrom = viewerLuma.t.length;
    let prevShown = shownFrames, prevT = performance.now();
    measuring = true; lastShown = 0;
    await stretch('stream', cfg.seconds * 1000, 'Streaming', () => {
      const st = hub!.stats();
      const now = performance.now();
      const dt = (now - prevT) / 1000;
      add('srcFps', st.capFps); add('encFps', st.fps); add('decFps', decoder?.rate.fps ?? 0);
      if (dt > 0.2) add('shownFps', (shownFrames - prevShown) / dt);
      add('kbps', st.kbit); add('target', rb.bitrate * 1000); add('encodeMs', st.encodeMs);
      prevShown = shownFrames; prevT = now;
    });
    measuring = false;
    const last = snap();
    const hs = hub.stats();

    const latency = light ? null : latencyWindows(pulse.series, { t: viewerLuma.t.slice(viewerFrom), v: viewerLuma.v.slice(viewerFrom) }, { minStd: 1, minR: 0.75 });
    if (light) notes.push('Light run: the viewer\'s pixels were not read, so there is no delay figure; the frame counts are not disturbed by the test.');
    else if (!latency) notes.push('The delay could not be read: the viewer\'s picture did not follow the pulsing panel. Keep the window that shows Libertad in front, or run with the plain picture.');

    const q = (k: string) => summarize(acc[k] ?? []);
    const none = summarize([]);
    const d = (a: number, b: number) => Math.max(0, a - b);
    const swarm: SwarmBenchInfo = {
      loss: line.lossPct, delayMs: line.delayMs, jitterMs: line.jitterMs, rateMbit: line.rateMbit, fragmentBytes: line.fragment, pieceBytes: pieceSize,
      enc: probe.enc, hwAccepted, layers: !!probe.layers,
      piecesSent: d(last.sent, first.sent), piecesLost: d(last.lost, first.lost),
      framesPublished: d(last.pub, first.pub), framesDelivered: d(last.v.delivered, first.v.delivered), framesGivenUp: d(last.v.dropped, first.v.dropped),
      requested: d(last.v.requested, first.v.requested), repaired: d(last.v.repaired, first.v.repaired),
      keyAsks: d(last.v.keyAsks, first.v.keyAsks) + d(last.s.keyAsks, first.s.keyAsks), encoderKeys: d(last.s.encoderKeys, first.s.encoderKeys),
      keys: hs.keys, keyAvgKB: hs.keyAvgKB, keyMaxKB: hs.keyMaxKB,
      held: d(last.s.held, first.s.held), heldDropped: d(last.s.heldDropped, first.s.heldDropped),
      decoderSkipped: d(last.skipped, first.skipped), decoderRestarts: d(last.restarts, first.restarts)
    };
    const report: BenchReport = {
      id: `${Date.now().toString(36)}`, at: new Date().toISOString(), kind: 'swarm', source: source.label, config: cfg,
      sourceSize, sentSize: `${w}x${h}`, codec: probe.enc === 'av1' ? 'AV1' : 'H264', codecWhy: `swarm: ${order.join(' then ')}, the first that encodes here`,
      encoder: `WebCodecs ${probe.config.codec}`, encoderHw: null, decoder: `WebCodecs ${hs.codec}`, decoderHw: null,
      fps: { source: q('srcFps'), encoded: q('encFps'), decoded: q('decFps'), shown: q('shownFps') },
      kbps: q('kbps'), targetKbps: q('target'), encodeMs: q('encodeMs'), sendDelayMs: none, qp: none, decodeMs: none, jitterBufferMs: none, processingMs: none,
      rxToScreenMs: summarize(frameMetadata.rxToScreen), reportedMs: summarize(frameMetadata.reported), rttMs: summarize([line.delayMs * 2]),
      keyframes: hs.keys, nacks: swarm.requested, plis: swarm.keyAsks, packetsLost: swarm.piecesLost, decoderDropped: swarm.decoderSkipped,
      freezes, freezeSeconds: round(freezeSeconds, 2), shownDropped: d(last.dropped, first.dropped),
      limited: { reason: '', cpuSeconds: 0, bandwidthSeconds: 0 },
      latency, phases, gpuNote: '', hints: [], notes, system: hooks.system, swarm
    };
    if (overload) notes.push(`The encoder gave up: ${overload}.`);
    if (failed) notes.push(`The decoder gave up: ${failed}.`);
    if (!report.fps.encoded.n || report.fps.encoded.avg === 0) throw new Error('No video was encoded during the test. The capture may have stopped, or the source showed nothing new.');
    if (hooks.sample) {
      if (phases.every(p => p.sysCpu == null)) notes.push('The computer\'s CPU and graphics numbers could not be read.');
      if (!phases.some(p => p.gpus.length)) { const s = await hooks.sample().catch(() => null); if (s?.note) report.gpuNote = s.note; }
    } else {
      report.gpuNote = 'CPU and graphics numbers are only read by the desktop app.';
    }
    notes.push('Sender, viewer and the line between them are all in this page: the line is simulated (loss, delay, jitter and rate as set, no congestion control), there is one viewer and no forwarding between viewers. The delay figure includes the decoding and drawing on this computer.');
    notes.push('"Encoded" is what the swarm encoder produced; "decoded" is what the viewer\'s decoder showed; "resend requests" are the viewer asking for missing pieces; "key requests" are keyframes asked for after a lost frame.');
    report.hints = hintsFor(report);
    hooks.progress('Done', 100);
    return report;
  } finally {
    if (timer) clearInterval(timer);
    pulse.stop(); busy?.stop();
    stopSinkWatch?.();
    try { hub?.close(); } catch { /* closed */ }
    try { (decoder as SwarmDecoder | null)?.close(); } catch { /* closed */ }
    try { sharer?.close(); viewer?.close(); } catch { /* closed */ }
    down?.close(); up?.close();
    sink.srcObject = null;
    stream?.getTracks().forEach(t => t.stop());
  }
}
