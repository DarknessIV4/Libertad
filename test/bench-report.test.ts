import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from '../src/core/bench-math.ts';
import { hintsFor, delayBreakdown, type BenchReport, type PhaseLoad } from '../src/core/bench-report.ts';

const S = (v: number) => summarize([v, v, v]);
const phase = (p: PhaseLoad['phase'], o: Partial<PhaseLoad> = {}): PhaseLoad => ({
  phase: p, seconds: 3, fps: 60, frameMs: S(16.7), janks: 0, longTasks: 0, longTaskMs: 0, loopLagMs: S(1), sysCpu: 10, appCpu: 40, procCpu: {}, gpus: [], ...o
});
const report = (o: Partial<BenchReport> = {}): BenchReport => ({
  id: 'x', at: '', kind: 'screen', source: 'Screen', config: { codec: 'auto', height: 1080, fps: 60, bitrate: 8, mode: 'quality', av1: false, seconds: 20 },
  sourceSize: '1920x1080', sentSize: '1920x1080', codec: 'H264', codecWhy: '', encoder: 'ExternalEncoder', encoderHw: true, decoder: 'ExternalDecoder', decoderHw: true,
  fps: { source: S(60), encoded: S(60), decoded: S(60), shown: S(60) }, kbps: S(6000), targetKbps: S(8000), encodeMs: S(4), sendDelayMs: S(1), qp: S(30),
  decodeMs: S(2), jitterBufferMs: S(20), processingMs: S(8), rxToScreenMs: S(30), reportedMs: summarize([]), rttMs: S(0),
  keyframes: 1, nacks: 0, plis: 0, packetsLost: 0, decoderDropped: 0, freezes: 0, freezeSeconds: 0, shownDropped: 0,
  limited: { reason: '', cpuSeconds: 0, bandwidthSeconds: 0 }, latency: null, phases: [phase('idle'), phase('stream')], gpuNote: '', hints: [], notes: [], ...o
});

test('a healthy hardware stream has nothing to say', () => {
  assert.deepEqual(hintsFor(report()), []);
});

test('a software encoder is named, with the cores it cost', () => {
  const h = hintsFor(report({ encoder: 'OpenH264', encoderHw: false, phases: [phase('idle'), phase('stream', { appCpu: 25 })] }));
  assert.equal(h.length, 1);
  assert.match(h[0], /software \(OpenH264\)/);
  assert.match(h[0], /25% of the whole CPU/);
});

test('a capture that gives fewer frames than asked is blamed on the source, not on the encoder', () => {
  const h = hintsFor(report({ fps: { source: S(30), encoded: S(30), decoded: S(30), shown: S(30) } }));
  assert.equal(h.length, 1);
  assert.match(h[0], /screen capture gave 30/);
});

test('an encoder slower than the frame budget and one that drops frames are both reported', () => {
  const h = hintsFor(report({ encodeMs: summarize([5, 15, 16, 17, 18]), fps: { source: S(60), encoded: S(40), decoded: S(40), shown: S(40) } }));
  assert.ok(h.some(x => /too close to the limit/.test(x)));
  assert.ok(h.some(x => /encoded/.test(x) && /dropped the rest/.test(x)));
});

test('streaming that hurts the page smoothness is reported', () => {
  const h = hintsFor(report({ phases: [phase('idle'), phase('stream', { frameMs: S(45), janks: 12 })] }));
  assert.ok(h.some(x => /less smooth/.test(x) && /12 frames/.test(x)));
});

test('the delay breakdown adds up to the measured delay and names the biggest part', () => {
  const r = report({ latency: { ms: S(150), r: 0.97, windows: 4, accepted: 4, series: [] }, jitterBufferMs: S(80) });
  const parts = delayBreakdown(r)!;
  assert.equal(Math.round(parts.reduce((s, p) => s + p.ms, 0)), 150);
  const h = hintsFor(r);
  assert.ok(h.some(x => /largest part is: viewer jitter buffer/.test(x)), h.join('|'));
});

test('frames lost between decoding and the screen: the test\'s own pixel reading is named first, the real cause when a light run shows it too', () => {
  const gap = { source: S(54), encoded: S(54), decoded: S(54), shown: S(34) };
  const full = hintsFor(report({ fps: gap }));
  assert.equal(full.length, 1);
  assert.match(full[0], /Light run/);
  const light = hintsFor(report({ fps: gap, config: { ...report().config, light: true } }));
  assert.equal(light.length, 1);
  assert.match(light[0], /read no pixels/);
});

test('a plain test picture that used a few percent of the bitrate is called too easy; the busy one is not', () => {
  const small = { kbps: S(500), targetKbps: S(30000) };
  assert.ok(hintsFor(report({ ...small, config: { ...report().config, content: 'plain' } })).some(h => /too easy/.test(h)));
  assert.ok(!hintsFor(report({ ...small, config: { ...report().config, content: 'busy' } })).some(h => /too easy/.test(h)));
  assert.ok(hintsFor(report({ ...small, config: { ...report().config, content: 'busy' } })).some(h => /Even with the busy picture/.test(h)));
});

test('a loopback run with no condition written down says it shows nothing about a real line', () => {
  assert.ok(hintsFor(report({ config: { ...report().config, condition: '' } })).some(h => /real line/.test(h)));
  assert.ok(!hintsFor(report({ config: { ...report().config, condition: 'tc netem loss 1%' } })).some(h => /real line/.test(h)));
});

test('swarm numbers: lost pieces, big keyframes and a decoder that had to start over are each reported', () => {
  const swarm = {
    loss: 1, delayMs: 20, jitterMs: 5, rateMbit: 20, fragmentBytes: 1200, enc: 'av1', hwAccepted: false, layers: false,
    piecesSent: 1000, piecesLost: 140, framesPublished: 300, framesDelivered: 280, framesGivenUp: 20, requested: 90, repaired: 70, keyAsks: 2, encoderKeys: 2,
    keys: 3, keyAvgKB: 200, keyMaxKB: 320, held: 12, heldDropped: 1, decoderSkipped: 4, decoderRestarts: 1
  };
  const h = hintsFor(report({ kind: 'swarm', swarm }));
  assert.ok(h.some(x => /14% of the pieces were lost/.test(x)));
  assert.ok(h.some(x => /largest keyframe was 320 KB/.test(x)));
  assert.ok(h.some(x => /skipped 4 frames/.test(x) && /started over 1 time/.test(x)));
  assert.ok(h.some(x => /no temporal layers/.test(x)));
});

test('a hardware encoder that keeps up with the capture is told as delay, not as a limit', () => {
  const h = hintsFor(report({ encoder: 'VaapiVideoEncodeAccelerator', encoderHw: true, encodeMs: summarize([40, 42, 44, 45, 46]), fps: { source: S(49), encoded: S(49), decoded: S(49), shown: S(49) } }));
  assert.ok(!h.some(x => /too close to the limit/.test(x)));
  assert.ok(h.some(x => /kept up with the capture/.test(x) && /not a limit/.test(x)));
});
