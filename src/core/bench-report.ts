// What a screen sharing or video test of Settings > Developer gives back, and what it says about the numbers. No browser objects, so the
// rules that read the numbers run in Node (test/bench-report.test.ts).
import type { Summary, LatencyResult } from './bench-math.ts';
import type { CodecPref } from './codec-pref.ts';

export type BenchKind = 'screen' | 'file' | 'swarm';
export type CodecChoice = 'auto' | 'video/H264' | 'video/VP8' | 'video/VP9' | 'video/AV1';

export interface BenchConfig {
  codec: CodecChoice;
  height: number;     // picture height in pixels (the Quality of the Share dialog)
  fps: number;
  bitrate: number;    // Mbit/s ceiling, 0 for no limit
  mode: 'fps' | 'quality';
  av1: boolean;       // whether AV1 may be picked by Automatic (older reports: the "AV1 first" setting)
  pref?: CodecPref;   // the codec chosen in the Share dialog, which Automatic follows (older reports have none: av1 says it)
  seconds: number;    // how long the stream is measured
  // What the test screen shows: a plain panel changing grey (cheap to encode; the delay is read from it) or a busy picture on top of
  // it (scrolling text, moving video-like areas, fine detail) that gives the encoder something to do. Older reports have neither.
  content?: 'plain' | 'busy';
  // A light run does not read the viewer's pixels on every frame, so the frame counts are not disturbed by the test itself; the delay
  // is not measured then.
  light?: boolean;
  // What the person did to the network for this run (tc netem, Clumsy...), kept so reports can be compared. The page cannot shape
  // the real network; the swarm test simulates its own.
  condition?: string;
}

// The computer the run was on, as far as the page can tell
export interface BenchSystem { platform: string; gpuChoice: string; hardwareAcceleration: boolean | null; gpus: string[] }

// What only the swarm test has (a simulated link between a real encoder and a real decoder)
export interface SwarmBenchInfo {
  loss: number; delayMs: number; jitterMs: number; rateMbit: number; fragmentBytes: number;
  // the bytes of a piece (reports saved before this was recorded have none: they were cut at 16000)
  pieceBytes?: number;
  enc: string; hwAccepted: boolean | null; layers: boolean;
  piecesSent: number; piecesLost: number;
  framesPublished: number; framesDelivered: number; framesGivenUp: number;
  requested: number; repaired: number; keyAsks: number; encoderKeys: number;
  keys: number; keyAvgKB: number; keyMaxKB: number;
  held: number; heldDropped: number;
  decoderSkipped: number; decoderRestarts: number;
}

export interface GpuLoad {
  name: string;
  util: number | null; utilMax: number | null;
  enc: number | null; encMax: number | null;
  dec: number | null; decMax: number | null;
  vramMB: number | null; powerW: number | null; tempMaxC: number | null;
}

// What the computer did during one part of the run: nothing sent (idle), the capture running with nobody receiving (capture), and the stream
export interface PhaseLoad {
  phase: 'idle' | 'capture' | 'stream';
  seconds: number;
  fps: number;                // how often this page drew a frame
  frameMs: Summary;           // time between the page's frames
  janks: number;              // frames that took over one and a half refresh intervals
  longTasks: number; longTaskMs: number;
  loopLagMs: Summary;         // how late a 10 ms timer ran
  sysCpu: number | null;      // % of all cores, every program
  appCpu: number | null;      // % of all cores (same scale as sysCpu), all processes of this app together
  procCpu: Record<string, number>;  // the same by kind of process
  gpus: GpuLoad[];
}

export interface BenchReport {
  id: string;
  at: string;
  kind: BenchKind;
  source: string;             // what was captured: "Screen 2560x1440 @ 60" or the file's name
  config: BenchConfig;
  sourceSize: string;         // what the capture or player delivers
  sentSize: string;           // what the encoder produced
  codec: string;              // as negotiated
  codecWhy: string;           // how it was chosen
  encoder: string; encoderHw: boolean | null;
  decoder: string; decoderHw: boolean | null;
  fps: { source: Summary; encoded: Summary; decoded: Summary; shown: Summary };
  kbps: Summary; targetKbps: Summary;
  encodeMs: Summary;          // encoder time per frame
  sendDelayMs: Summary;       // a packet waits in the sender before it goes out
  qp: Summary;                // quantiser: lower is sharper
  decodeMs: Summary;          // decoder time per frame
  jitterBufferMs: Summary;    // how long the viewer holds a frame to smooth the arrival
  processingMs: Summary;      // first packet received to decoded frame
  rxToScreenMs: Summary;      // first packet received to the frame being drawn (Chromium's own figure)
  reportedMs: Summary;        // capture to drawn, when Chromium can tell it
  rttMs: Summary;
  keyframes: number; nacks: number; plis: number; packetsLost: number;
  decoderDropped: number; freezes: number; freezeSeconds: number; shownDropped: number;
  limited: { reason: string; cpuSeconds: number; bandwidthSeconds: number };
  latency: LatencyResult | null;
  phases: PhaseLoad[];
  gpuNote: string;
  hints: string[];
  notes: string[];
  system?: BenchSystem;
  swarm?: SwarmBenchInfo;
}

const f1 = (n: number) => (Math.round(n * 10) / 10).toString();

// Roughly where the delay goes: the parts Chromium measures, and what is left (capture, the compositor, drawing)
export function delayBreakdown(r: Pick<BenchReport, 'latency' | 'encodeMs' | 'sendDelayMs' | 'jitterBufferMs' | 'decodeMs'>): { name: string; ms: number }[] | null {
  if (!r.latency) return null;
  const total = r.latency.ms.p50;
  const parts = [
    { name: 'Encoder', ms: r.encodeMs.avg }, { name: 'Packets leaving', ms: r.sendDelayMs.avg },
    { name: 'Viewer jitter buffer', ms: r.jitterBufferMs.avg }, { name: 'Decoder', ms: r.decodeMs.avg }
  ];
  const known = parts.reduce((s, p) => s + p.ms, 0);
  return [...parts, { name: 'Capture, compositor, drawing (the rest)', ms: Math.max(0, total - known) }];
}

// Plain statements about what the numbers say, each only when the numbers support it
export function hintsFor(r: BenchReport): string[] {
  const out: string[] = [];
  const budget = 1000 / r.config.fps;
  const idle = r.phases.find(p => p.phase === 'idle'), live = r.phases.find(p => p.phase === 'stream');

  if (r.encoderHw === false) {
    out.push(`The encoder is software (${r.encoder || 'unknown'}), so the processor does the video work${live?.appCpu ? `: this app used ${f1(live.appCpu)}% of the whole CPU while streaming` : ''}. A hardware encoder would take it off the processor; check the VA-API table and "video_encode" under Chromium's verdict above.`);
  } else if (r.encoderHw === null && r.encoder) {
    out.push(`Chromium did not say whether ${r.encoder} is hardware. If the CPU numbers are high, it probably is not.`);
  }
  if (r.limited.cpuSeconds >= 0.5) {
    out.push(`Chromium lowered the quality because the encoder could not keep up (${f1(r.limited.cpuSeconds)} s limited by CPU). Lower the height or frame rate, or use a codec with a hardware encoder.`);
  }
  if (r.limited.bandwidthSeconds >= 0.5) {
    out.push(`The sender held the picture back for bandwidth reasons for ${f1(r.limited.bandwidthSeconds)} s even though nothing but this computer was on the line: its own bitrate estimate or limit (${r.config.bitrate ? `${r.config.bitrate} Mbit/s` : 'none'}) was too low for this picture.`);
  }
  // A hardware encoder works in a pipeline: the time from a frame going in to its picture coming out is a delay, not the rate it can keep up with
  const pipelined = r.encoderHw === true && r.fps.source.avg > 0 && r.fps.encoded.avg >= r.fps.source.avg * 0.95;
  if (r.encodeMs.n && r.encodeMs.p95 > budget * 0.8 && pipelined) {
    out.push(`The hardware encoder (${r.encoder || 'unknown'}) takes ${f1(r.encodeMs.avg)} ms from a frame going in to its picture coming out, but it kept up with the capture (${f1(r.fps.encoded.avg)} of ${f1(r.fps.source.avg)} fps encoded). That is delay added to the stream, not a limit on the frame rate.`);
  } else if (r.encodeMs.n && r.encodeMs.p95 > budget * 0.8) {
    out.push(`Encoding a frame took up to ${f1(r.encodeMs.p95)} ms (95% of frames), against ${f1(budget)} ms available at ${r.config.fps} fps. That is too close to the limit; frames will be dropped under load.`);
  }
  const wanted = Math.min(r.config.fps, r.fps.source.avg || r.config.fps);
  if (r.fps.source.n && r.fps.source.avg < r.config.fps * 0.85) {
    out.push(`The ${r.kind === 'screen' ? 'screen capture' : 'player'} gave ${f1(r.fps.source.avg)} fps, short of the ${r.config.fps} asked for. It is the source, not the encoder, that limits the rate (a 60 Hz screen cannot give 120 fps; the capture of some systems runs slower than the screen).`);
  }
  if (r.fps.encoded.n && r.fps.encoded.avg < wanted * 0.85) {
    out.push(`Only ${f1(r.fps.encoded.avg)} of ${f1(wanted)} available frames per second were encoded: the encoder or the sender dropped the rest.`);
  }
  if (r.freezes > 0 || r.decoderDropped > 0) {
    out.push(`The viewer's side froze ${r.freezes} time${r.freezes === 1 ? '' : 's'} (${f1(r.freezeSeconds)} s) and its decoder dropped ${r.decoderDropped} frame${r.decoderDropped === 1 ? '' : 's'}.`);
  }
  if (idle && live) {
    const rise = live.frameMs.p99 - idle.frameMs.p99;
    if (live.frameMs.p99 > idle.frameMs.p99 * 1.5 && rise > 4) {
      out.push(`Streaming made the page less smooth: the slowest 1% of frames went from ${f1(idle.frameMs.p99)} ms to ${f1(live.frameMs.p99)} ms, and ${live.janks} frames were late (idle: ${idle.janks}).`);
    }
    if (live.loopLagMs.p99 > idle.loopLagMs.p99 + 8) {
      out.push(`The page's scripts ran later while streaming (timer lag at 99%: ${f1(idle.loopLagMs.p99)} ms idle, ${f1(live.loopLagMs.p99)} ms streaming).`);
    }
  }
  if (r.latency) {
    const parts = delayBreakdown(r) ?? [];
    const big = [...parts].sort((a, b) => b.ms - a.ms)[0];
    if (r.latency.ms.p50 > 120 && big) out.push(`The delay from what is shown to what the viewer shows is ${f1(r.latency.ms.p50)} ms even with no network in between. The largest part is: ${big.name.toLowerCase()} (${f1(big.ms)} ms).`);
  }
  // ─── What the test itself may have done to the numbers ───
  if (r.fps.shown.n && r.fps.decoded.n && r.fps.decoded.avg > 5 && r.fps.shown.avg < r.fps.decoded.avg * 0.8) {
    out.push(r.config.light
      ? `The viewer drew ${f1(r.fps.shown.avg)} of the ${f1(r.fps.decoded.avg)} frames per second it decoded, and this run read no pixels: the page or the compositor loses frames after decoding (a busy graphics chip, the page's own load), not the network or the codec.`
      : `The viewer drew ${f1(r.fps.shown.avg)} of the ${f1(r.fps.decoded.avg)} frames per second it decoded. This run reads the picture's pixels on every frame, which can cost frames by itself: run it again with Light run on. If the gap stays, it is real.`);
  }
  const used = r.kbps.n && r.targetKbps.n && r.targetKbps.avg > 0 ? r.kbps.avg / r.targetKbps.avg : NaN;
  if (Number.isFinite(used) && used < 0.1 && r.config.content === 'plain') {
    out.push(`The encoder used ${f1(used * 100)}% of the bitrate it was allowed: the test picture is too easy (a plain panel) to show how quality holds up. Run it with the busy picture.`);
  } else if (Number.isFinite(used) && used < 0.05 && r.config.content === 'busy') {
    out.push(`Even with the busy picture the encoder used only ${f1(used * 100)}% of its bitrate ceiling, so quality was never under pressure in this run.`);
  }
  if (r.kind !== 'swarm' && r.config.condition === '' && r.rttMs.n && r.rttMs.avg < 5 && r.packetsLost === 0 && r.nacks === 0) {
    out.push('There was no loss, no resend request and a round trip under 5 ms: nothing here says how the stream behaves on a real line. Impair the connection (see "Network conditions" below) and write down what you set.');
  }
  if (r.swarm) {
    const w = r.swarm;
    if (w.piecesSent && w.piecesLost / w.piecesSent > 0.02) {
      out.push(`${f1(w.piecesLost / w.piecesSent * 100)}% of the pieces were lost on the simulated link (${w.fragmentBytes ? `a lost ${w.fragmentBytes}-byte fragment loses the whole piece, as on an unreliable data channel` : 'no fragment model'}). ${w.repaired} were repaired; ${w.framesGivenUp} frame${w.framesGivenUp === 1 ? ' was' : 's were'} given up.`);
    }
    if (w.keys && w.keyMaxKB > 150) {
      out.push(`The largest keyframe was ${w.keyMaxKB} KB (${w.keyAvgKB} KB on average) against ${f1(r.kbps.avg / 8 / Math.max(1, r.fps.encoded.avg))} KB for an average frame: each keyframe is a burst on the link. ${w.held ? `${w.held} pieces had to wait for a full link${w.heldDropped ? `, ${w.heldDropped} of them were let go` : ''}.` : ''}`);
    }
    if (w.decoderSkipped > 0 || w.decoderRestarts > 0) {
      out.push(`The viewer's decoder skipped ${w.decoderSkipped} frame${w.decoderSkipped === 1 ? '' : 's'} (waiting for a keyframe each time) and started over ${w.decoderRestarts} time${w.decoderRestarts === 1 ? '' : 's'}.`);
    }
    if (!w.layers) out.push('The encoder gave no temporal layers, so a viewer that is short of bandwidth cannot be served by dropping the upper layer.');
  }
  return out;
}
