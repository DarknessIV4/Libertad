import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NativeVideo, type VlcEvent, type VlcPlugin } from '../../src/lib/android-vlc.ts';

// A stand-in for the native plugin: records the calls, lets the test send events
function fake() {
  const calls: string[] = [];
  let send: (e: VlcEvent) => void = () => {};
  const ok = (name: string) => (o?: unknown) => { calls.push(o === undefined ? name : `${name} ${JSON.stringify(o)}`); return Promise.resolve(); };
  const plugin = {
    open: ok('open'), play: ok('play'), pause: ok('pause'), seek: ok('seek'), setRate: ok('setRate'), setMuted: ok('setMuted'),
    setRect: ok('setRect'), setVisible: ok('setVisible'), setAudioTrack: ok('setAudioTrack'), setSubtitleTrack: ok('setSubtitleTrack'),
    addSubtitle: ok('addSubtitle'), close: ok('close'), tracks: () => Promise.resolve({}),
    addListener: (_: string, fn: (e: VlcEvent) => void) => { send = fn; return { remove: () => { calls.push('unlisten'); } }; }
  } as unknown as VlcPlugin;
  return { plugin, calls, emit: (e: VlcEvent) => send(e) };
}
const tick = () => new Promise<void>(r => setTimeout(r, 5));
const RECT = { x: 0, y: 0, w: 100, h: 56 };

async function ready(clock = { t: 1000 }) {
  const f = fake();
  const v = new NativeVideo(f.plugin, () => clock.t);
  const seen: string[] = [];
  for (const n of ['play', 'pause', 'seeking', 'seeked', 'ended', 'loadedmetadata', 'canplay', 'playing', 'waiting']) v.addEventListener(n, () => seen.push(n));
  await v.open('http://127.0.0.1:1/t/h/0', RECT);
  f.emit({ type: 'length', lengthMs: 600000 });
  f.emit({ type: 'playing' });
  await tick();
  return { f, v, seen, clock };
}

test('opens silent, holds the first picture paused, then says it is ready', async () => {
  const { f, v, seen } = await ready();
  assert.equal(v.readyState, 4);
  assert.equal(v.paused, true);
  assert.equal(v.duration, 600);
  assert.ok(f.calls[0].startsWith('open {"url":"http://127.0.0.1:1/t/h/0"'));
  assert.ok(f.calls.includes('pause'), 'held paused');
  assert.deepEqual(seen.filter(n => n === 'loadedmetadata' || n === 'canplay'), ['loadedmetadata', 'canplay']);
});

test('play and pause reach the player and fire their events; the clock runs between updates', async () => {
  const { f, v, seen, clock } = await ready();
  f.calls.length = 0;
  v.currentTime = 10; await tick(); f.emit({ type: 'time', timeMs: 10000 });
  await v.play(); await tick();
  assert.ok(f.calls.includes('play'));
  assert.ok(seen.includes('play'));
  clock.t += 2000;
  assert.ok(Math.abs(v.currentTime - 12) < 0.01, `ran to ${v.currentTime}`);
  v.pause(); await tick();
  assert.ok(f.calls.includes('pause'));
  assert.ok(seen.includes('pause'));
  clock.t += 5000;
  assert.ok(Math.abs(v.currentTime - 12) < 0.01, 'stays when paused');
});

test('a seek is seeking until the player is there, then seeked', async () => {
  const { f, v, seen } = await ready();
  f.calls.length = 0; seen.length = 0;
  v.currentTime = 300;
  assert.equal(v.seeking, true);
  await tick();
  assert.ok(f.calls.includes('seek {"ms":300000}'));
  assert.ok(seen.includes('seeking'));
  f.emit({ type: 'time', timeMs: 120000 }); // an old position: still seeking
  assert.equal(v.seeking, true);
  f.emit({ type: 'time', timeMs: 300200 });
  assert.equal(v.seeking, false);
  assert.ok(seen.includes('seeked'));
});

test('a seek the player never confirms still finishes', async () => {
  const { v, seen } = await ready();
  v.currentTime = 50;
  await new Promise(r => setTimeout(r, 1000));
  assert.equal(v.seeking, false);
  assert.ok(seen.includes('seeked'));
});

test('buffering shows as not ready and back', async () => {
  const { f, v, seen } = await ready();
  await v.play();
  f.emit({ type: 'buffering', percent: 20 });
  assert.equal(v.readyState, 2);
  assert.ok(seen.includes('waiting'));
  f.emit({ type: 'buffering', percent: 100 });
  assert.equal(v.readyState, 4);
});

test('a video that ended starts again and goes where it was asked', async () => {
  const { f, v, seen } = await ready();
  await v.play();
  f.emit({ type: 'ended' });
  assert.equal(v.ended, true);
  assert.equal(v.paused, true);
  assert.ok(seen.includes('ended'));
  f.calls.length = 0;
  v.currentTime = 30;
  await tick();
  assert.ok(f.calls.includes('play'), 'restarted');
  f.emit({ type: 'playing' });
  await tick();
  assert.ok(f.calls.includes('seek {"ms":30000}'));
});

test('speed, mute and an error are passed on', async () => {
  const { f, v } = await ready();
  f.calls.length = 0;
  v.playbackRate = 1.25; v.muted = true;
  assert.ok(f.calls.includes('setRate {"rate":1.25}'));
  assert.ok(f.calls.includes('setMuted {"muted":true}'));
  f.emit({ type: 'error', message: 'no' });
  await assert.rejects(v.play(), /no/);
});

test('close lets go of the listener and the player, and later events change nothing', async () => {
  const { f, v } = await ready();
  await v.close();
  assert.ok(f.calls.includes('unlisten'));
  assert.ok(f.calls.includes('close'));
  f.emit({ type: 'time', timeMs: 999 });
  assert.equal(v.currentTime, 0);
});
