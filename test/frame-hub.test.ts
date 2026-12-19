// The browser side of the swarm's encoder (src/lib/frame-hub.ts) against stand-ins for WebCodecs, so what is wired to what is
// checked in Node: the choice of encoder through isConfigSupported and a trial, the pacing of the captured frames, the frame that
// pacing held back, the keepalive, and that no VideoFrame is left open.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { FrameHub, probeHub, hubConfig, type Probe, type HubShape } from '../src/lib/frame-hub.ts';
import type { Encoding } from '../src/core/swarm-caps.ts';
import type { Tuning } from '../src/core/codec-ladder.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// ─── Stand-ins ───
type Speed = { hw?: number; sw?: number; hwBroken?: boolean };
type Machine = Partial<Record<Encoding, Speed>>;

class FakeFrame {
  static open = new Set<FakeFrame>();
  timestamp: number;
  src: unknown;
  id: number;
  constructor(src: unknown, init?: { timestamp?: number }) {
    this.src = src;
    this.id = (src as { id?: number } | undefined)?.id ?? -1;
    this.timestamp = init?.timestamp ?? (src as { timestamp?: number } | undefined)?.timestamp ?? 0;
    FakeFrame.open.add(this);
  }
  close() { FakeFrame.open.delete(this); }
}

class FakeEncoder {
  static machine: Machine = {};
  // instant: the chunk is there at once; manual: it comes when drain() is called; timed: one frame per `perFrame` ms
  static mode: 'instant' | 'manual' | 'timed' = 'instant';
  static instances: FakeEncoder[] = [];
  state = 'unconfigured';
  encodeQueueSize = 0;
  cfg: { codec: string; hardwareAcceleration?: string } = { codec: '' };
  log: { ts: number; key: boolean; id: number }[] = [];
  private init: { output: (c: unknown, m?: unknown) => void; error: (e: { message: string }) => void };
  private pending: (() => void)[] = [];
  private chain: Promise<void> = Promise.resolve();
  private failed = false;
  constructor(init: FakeEncoder['init']) { this.init = init; FakeEncoder.instances.push(this); }
  private static kind(codec: string): Encoding { return codec.startsWith('av01') ? 'av1' : 'h264'; }
  static async isConfigSupported(cfg: { codec: string; hardwareAcceleration?: string }) {
    const m = FakeEncoder.machine[FakeEncoder.kind(cfg.codec)];
    const accel = cfg.hardwareAcceleration ?? 'no-preference';
    const ok = !!m && (accel === 'prefer-hardware' ? m.hw !== undefined : accel === 'prefer-software' ? m.sw !== undefined : (m.sw ?? m.hw) !== undefined);
    return { supported: ok, config: { ...cfg } };
  }
  private speed(): { ms: number; broken: boolean } {
    const m = FakeEncoder.machine[FakeEncoder.kind(this.cfg.codec)] ?? {};
    const hw = this.cfg.hardwareAcceleration === 'prefer-hardware';
    return hw ? { ms: m.hw ?? 1, broken: !!m.hwBroken } : { ms: m.sw ?? m.hw ?? 1, broken: false };
  }
  configure(cfg: FakeEncoder['cfg']) { this.cfg = cfg; this.state = 'configured'; }
  encode(frame: FakeFrame, opts?: { keyFrame?: boolean }) {
    const key = !!opts?.keyFrame;
    this.log.push({ ts: frame.timestamp, key, id: frame.id });
    const sp = this.speed();
    if (sp.broken) { this.failed = true; queueMicrotask(() => this.init.error({ message: 'the graphics card encoder failed' })); return; }
    const emit = () => this.init.output({ type: key ? 'key' : 'delta', byteLength: 8, timestamp: frame.timestamp, copyTo: () => {} }, { decoderConfig: { codec: this.cfg.codec } });
    if (FakeEncoder.mode === 'instant') emit();
    else if (FakeEncoder.mode === 'manual') { this.encodeQueueSize++; this.pending.push(() => { this.encodeQueueSize--; emit(); }); }
    else this.chain = this.chain.then(() => sleep(sp.ms)).then(emit);
  }
  flush(): Promise<void> { return this.failed ? Promise.reject(new Error('the graphics card encoder failed')) : this.chain; }
  drain() { for (const f of this.pending.splice(0)) f(); }
  close() { this.state = 'closed'; }
}

// The capture: frames are pushed by the test
let feed: { push(id: number, stampMs: number): void } = { push() {} };
class FakeProcessor {
  readable: ReadableStream<FakeFrame>;
  constructor() {
    let ctl!: ReadableStreamDefaultController<FakeFrame>;
    this.readable = new ReadableStream<FakeFrame>({ start(c) { ctl = c; } });
    feed = { push: (id, stampMs) => ctl.enqueue(Object.assign(new FakeFrame({ id }, { timestamp: stampMs * 1000 }), { id })) };
  }
}

const g = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
before(() => {
  for (const k of ['VideoEncoder', 'VideoFrame', 'OffscreenCanvas', 'MediaStreamTrackProcessor']) saved[k] = g[k];
  g.VideoEncoder = FakeEncoder;
  g.VideoFrame = FakeFrame;
  g.MediaStreamTrackProcessor = FakeProcessor;
  g.OffscreenCanvas = class { w: number; h: number; constructor(w: number, h: number) { this.w = w; this.h = h; } getContext() { return { createLinearGradient: () => ({ addColorStop() {} }), fillRect() {}, fillStyle: '' }; } };
});
after(() => { for (const [k, v] of Object.entries(saved)) g[k] = v; });

const shape = (fps: number): HubShape => ({ width: 2560, height: 1440, fps, bitrate: 16_000_000, screen: true, mode: 'quality' });
function reset(machine: Machine, mode: typeof FakeEncoder.mode = 'instant') {
  FakeEncoder.machine = machine; FakeEncoder.mode = mode; FakeEncoder.instances = []; FakeFrame.open.clear();
}

// ─── Choosing the encoder ───
test('hardware H.264 is chosen over software AV1 that was asked for first, and the encoder is configured for the card', async () => {
  reset({ av1: { sw: 7 }, h264: { hw: 3, sw: 4 } }, 'timed');
  const p = await probeHub(['av1', 'h264'], shape(60));
  assert.ok(p);
  assert.equal(p.enc, 'h264');
  assert.equal(p.hw, true);
  assert.equal(p.config.hardwareAcceleration, 'prefer-hardware');
  assert.equal(p.layers, true);
  // the speed was measured from real frames: 3 ms a frame
  assert.ok(p.ms >= 2 && p.ms <= 12, `${p.ms} ms`);
  assert.match(p.why, /H\.264 on the graphics card.*AV1 has no hardware encoder/);
  assert.equal(FakeFrame.open.size, 0, 'the trial left frames open');
});

test('with no hardware the software encoder is asked for as software, in the order given', async () => {
  reset({ av1: { sw: 4 }, h264: { sw: 3 } }, 'timed');
  const p = await probeHub(['av1', 'h264'], shape(60));
  assert.equal(p?.enc, 'av1');
  assert.equal(p?.hw, false);
  assert.equal(p?.config.hardwareAcceleration, 'prefer-software');
  assert.equal(FakeFrame.open.size, 0);
});

test('a graphics card encoder that is listed but fails on the first frame is not used', async () => {
  reset({ h264: { hw: 3, hwBroken: true, sw: 4 } }, 'timed');
  const p = await probeHub(['h264'], shape(60));
  assert.equal(p?.enc, 'h264');
  assert.equal(p?.hw, false);
  assert.equal(p?.config.hardwareAcceleration, 'prefer-software');
  assert.equal(FakeFrame.open.size, 0);
});

test('software that cannot keep up gives way to the faster codec', async () => {
  // 1440p120: 8.3 ms an interval; AV1 takes 14 ms a frame, H.264 3 ms
  reset({ av1: { sw: 14 }, h264: { sw: 3 } }, 'timed');
  const p = await probeHub(['av1', 'h264'], shape(120));
  assert.equal(p?.enc, 'h264');
  assert.match(p!.why, /AV1 on the processor took .* too slow/);
});

test('nothing that encodes gives null and a reason', async () => {
  reset({});
  assert.equal(await probeHub(['av1', 'h264'], shape(60)), null);
  const { probeReason } = await import('../src/lib/frame-hub.ts');
  assert.match(probeReason(), /cannot encode AV1 or H264/);
});

// ─── The hub ───
function probeOf(fps: number, hw = false): { probe: Probe; shape: HubShape } {
  const s = shape(fps);
  return { probe: { enc: 'h264', config: hubConfig('h264', s, false), layers: false, hw, ms: 3, why: 'test encoder' }, shape: s };
}

async function hubFor(fps: number, mode: typeof FakeEncoder.mode = 'instant', tuning: Partial<Tuning> = {}) {
  reset({ h264: { sw: 1 } }, mode);
  const { probe, shape: s } = probeOf(fps);
  const out: { id: number; key: boolean; ts: number }[] = [];
  const hub = new FrameHub(probe, s, {} as MediaStreamTrack, f => out.push({ id: f.id, key: f.key, ts: f.ts }), null, tuning);
  await sleep(5);
  return { hub, out, enc: FakeEncoder.instances[0], feed: feed.push };
}

test('a 60 fps capture goes out at 30 fps, one frame in two', async () => {
  const { hub, out, enc, feed: push } = await hubFor(30);
  try {
    for (let i = 0; i < 120; i++) push(i, 1000 + i * 1000 / 60);
    await sleep(80);
    // 2 seconds of capture at 30 a second (the last frame may come from the held-frame release)
    assert.ok(enc.log.length >= 59 && enc.log.length <= 62, `${enc.log.length} frames`);
    assert.equal(out.length, enc.log.length);
    // the first frame is a keyframe, and only that one: no other is made while the screen moves
    assert.equal(enc.log.filter(l => l.key).length, 1);
    assert.equal(enc.log[0].key, true);
    // every other captured frame, evenly
    const ids = enc.log.map(l => l.id);
    for (let i = 1; i < 50; i++) assert.equal(ids[i] - ids[i - 1], 2, `frames ${ids.slice(i - 1, i + 1)}`);
    assert.ok(hub.stats().capFps >= 0);
  } finally { hub.close(); }
  assert.equal(FakeFrame.open.size, 0, 'frames left open after close');
});

test('a capture slower than the stream is not thinned (54 fps into 60)', async () => {
  const { hub, enc, feed: push } = await hubFor(60);
  try {
    for (let i = 0; i < 108; i++) push(i, 1000 + i * 1000 / 54 + (i % 3) * 1.5);
    await sleep(40);
    assert.equal(enc.log.length, 108);
  } finally { hub.close(); }
  assert.equal(FakeFrame.open.size, 0);
});

test('the last change of a screen that then stays still is sent at its slot, not a second later', async () => {
  const { hub, enc, feed: push } = await hubFor(20);
  try {
    push(1, 1000);
    push(2, 1010); // 10 ms after the first: too early for a 20 fps stream (the slot is 50 ms)
    await sleep(10);
    assert.deepEqual(enc.log.map(l => l.id), [1], 'the early frame was held back');
    // the capture sends nothing more; the held frame goes out when its slot comes
    await sleep(90);
    assert.deepEqual(enc.log.map(l => l.id), [1, 2]);
    // and only once
    await sleep(120);
    assert.equal(enc.log.length, 2);
  } finally { hub.close(); }
  assert.equal(FakeFrame.open.size, 0);
});

test('a newer frame takes the slot of the held one', async () => {
  const { hub, enc, feed: push } = await hubFor(20);
  try {
    push(1, 1000);
    push(2, 1010);
    push(3, 1040); // inside half a capture interval of the slot at 1050: taken at once
    await sleep(120);
    assert.deepEqual(enc.log.map(l => l.id), [1, 3]);
  } finally { hub.close(); }
});

test('when the encoder is behind frames are dropped, and the newest is sent once it has caught up', async () => {
  const { hub, enc, feed: push } = await hubFor(30, 'manual');
  try {
    // ten frames, all on their slots; the encoder does not finish any of them
    for (let i = 0; i < 10; i++) push(i, 1000 + i * 33.4);
    await sleep(20);
    assert.ok(enc.log.length >= 4 && enc.log.length <= 6, `${enc.log.length} frames given to a busy encoder`);
    const before = enc.log.length;
    enc.drain();
    await sleep(120);
    // the newest picture of the capture (9) was not lost to the queue
    assert.ok(enc.log.length > before);
    assert.equal(enc.log[enc.log.length - 1].id, 9);
  } finally { hub.close(); }
  assert.equal(FakeFrame.open.size, 0);
});

test('a still screen is sent again as a keepalive when the capture sends nothing', async () => {
  const { hub, enc, feed: push } = await hubFor(30);
  try {
    push(1, 1000);
    await sleep(20);
    assert.equal(enc.log.length, 1);
    await sleep(1700);
    // at least once in the second and a half of quiet, and it is the frame that was last seen
    assert.ok(enc.log.length >= 2, `${enc.log.length}`);
    assert.ok(enc.log.slice(1).every(l => l.id === 1));
  } finally { hub.close(); }
  assert.equal(FakeFrame.open.size, 0);
});

test('lowering the frame rate for an idle screen and raising it again takes effect on the next frame', async () => {
  const { hub, enc, feed: push } = await hubFor(60);
  try {
    // 60 fps for 0.2 s, then idle at 5 fps while the capture still runs at 60
    for (let i = 0; i < 12; i++) push(i, 1000 + i * 1000 / 60);
    await sleep(10);
    const a = enc.log.length;
    hub.setMaxFps(5);
    for (let i = 12; i < 72; i++) push(i, 1000 + i * 1000 / 60);
    await sleep(260);
    const idle = enc.log.length - a;
    assert.ok(idle >= 4 && idle <= 7, `${idle} frames in one second at 5 fps`);
    hub.setMaxFps(60);
    const b = enc.log.length;
    for (let i = 72; i < 84; i++) push(i, 1000 + i * 1000 / 60);
    await sleep(20);
    assert.ok(enc.log.length - b >= 10, `${enc.log.length - b} frames after going back to 60`);
  } finally { hub.close(); }
});

test('the stats say where the encoder runs and why', async () => {
  reset({ h264: { hw: 2 } });
  const s = shape(60);
  const hub = new FrameHub({ enc: 'h264', config: hubConfig('h264', s, false, 'prefer-hardware'), layers: false, hw: true, ms: 2, why: 'H.264 on the graphics card, 2 ms a frame' }, s, {} as MediaStreamTrack, () => {});
  try {
    assert.equal(hub.stats().hw, true);
    assert.equal(hub.stats().why, 'H.264 on the graphics card, 2 ms a frame');
    assert.equal(FakeEncoder.instances[0].cfg.hardwareAcceleration, 'prefer-hardware');
  } finally { hub.close(); }
});

// ─── Adaptation that does not end ───
// A busy encoder: it never finishes a frame, so frames pile up and are dropped. Each call is one half-second window of the hub's
// sampling, with frames in it.
let stamp = 1000;
function frames(push: (id: number, ms: number) => void, n: number, from: number) {
  for (let i = 0; i < n; i++) push(from + i, stamp += 34);
}

test('the frame rate steps down for a load that starts long after the start, and comes back when it ends', async () => {
  const { hub, enc, feed: push } = await hubFor(60, 'manual', { after: 2, window: 1 });
  try {
    assert.equal(hub.fullFps, 60);
    // The encoder falls behind; frames are dropped in two windows in a row
    frames(push, 12, 0);
    await sleep(520);
    frames(push, 12, 100);
    await sleep(520);
    assert.ok(hub.fullFps < 60, `still ${hub.fullFps} fps`);
    assert.equal(hub.sendFps, hub.fullFps);
    assert.equal(hub.stats().stepDowns, 1);
    assert.match(hub.stats().step ?? '', /frame rate 40 of 60/);
    // The load ends: the encoder catches up and frames come through at once
    enc.drain();
    FakeEncoder.mode = 'instant';
    for (let w = 0; w < 4; w++) { frames(push, 6, 200 + w * 10); await sleep(520); }
    assert.equal(hub.fullFps, 60);
    assert.equal(hub.stats().stepUps, 1);
    assert.equal(hub.stats().step, null);
  } finally { hub.close(); }
  assert.equal(FakeFrame.open.size, 0);
});

test('a step up while the screen is idle does not wake it', async () => {
  const { hub, enc, feed: push } = await hubFor(60, 'manual', { after: 2, window: 1 });
  try {
    frames(push, 12, 0);
    await sleep(520);
    frames(push, 12, 100);
    await sleep(520);
    assert.ok(hub.fullFps < 60);
    hub.setIdle(true);
    assert.equal(hub.sendFps, 5);
    enc.drain();
    FakeEncoder.mode = 'instant';
    for (let w = 0; w < 4; w++) { frames(push, 3, 200 + w * 10); await sleep(520); }
    // the full rate is back, the screen is still idle
    assert.equal(hub.fullFps, 60);
    assert.equal(hub.sendFps, 5);
    hub.setIdle(false);
    assert.equal(hub.sendFps, 60);
  } finally { hub.close(); }
});

test('one stalled sample does not end the swarm, a hopeless encoder does', async () => {
  // At the lowest rate already, so there is nothing left to give up
  reset({ h264: { sw: 1 } }, 'manual');
  const s = { ...shape(15), height: 1440 };
  const probe: Probe = { enc: 'h264', config: hubConfig('h264', s, false), layers: false, hw: false, ms: 3, why: 'test' };
  let why = '';
  const hub = new FrameHub(probe, s, {} as MediaStreamTrack, () => {}, null);
  hub.onOverload = w => { why = w ?? 'x'; };
  await sleep(5);
  try {
    // 15 fps stream: 20 frames in a window is far more than a 15 fps stream sends; they pile up and are dropped
    const push = feed.push;
    for (let i = 0; i < 40; i++) push(i, stamp += 70);
    await sleep(520);
    assert.equal(why, '', 'ended after one bad sample');
    for (let w = 0; w < 5 && !why; w++) { for (let i = 0; i < 40; i++) push(1000 + w * 100 + i, stamp += 70); await sleep(520); }
    assert.match(why, /cannot keep up/);
  } finally { hub.close(); }
});
