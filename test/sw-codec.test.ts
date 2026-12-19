import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickSoftware, keepsUp, decodesWell, MIME, type Trial } from '../src/core/sw-codec.ts';

// Item 10: the codec of a direct share on a computer without a hardware encoder

const trials = (av1: number, vp9: number): Trial[] => [{ codec: 'av1', ms: av1 }, { codec: 'vp9', ms: vp9 }];
const base = { fps: 60, encodes: 1, av1: true };

test('AV1 when the processor keeps up and the viewer decodes it', () => {
  // 60 fps leaves 16.7 ms a frame; AV1 may take 45% of it
  const p = pickSoftware({ ...base, trials: trials(6.9, 9), viewer: ['av1', 'vp9', 'vp8'] });
  assert.equal(p.codec, 'av1');
  assert.match(p.why, /AV1 in software, 6\.9 ms/);
  assert.equal(MIME[p.codec!], 'video/AV1');
});

test('the viewer decides first: no AV1 decoder that is smooth means VP9, and none means the default', () => {
  assert.equal(pickSoftware({ ...base, trials: trials(5, 6), viewer: ['vp9', 'vp8'] }).codec, 'vp9');
  const none = pickSoftware({ ...base, trials: trials(5, 6), viewer: ['vp8', 'h264'] });
  assert.equal(none.codec, null);
  assert.match(none.why, /VP8 \(default\)/);
  // a viewer that said nothing (an old client) is left on the default order
  assert.equal(pickSoftware({ ...base, trials: trials(5, 6), viewer: [] }).codec, null);
});

test('a slow processor steps down: AV1 too slow gives VP9, both too slow gives the default', () => {
  assert.equal(pickSoftware({ ...base, trials: trials(12, 7), viewer: ['av1', 'vp9'] }).codec, 'vp9');
  const none = pickSoftware({ ...base, trials: trials(12, 11), viewer: ['av1', 'vp9'] });
  assert.equal(none.codec, null);
  assert.match(none.why, /AV1 takes 12\.0 ms a frame.*VP9 takes 11\.0 ms/);
  // at 30 fps the same machine can do more
  assert.equal(pickSoftware({ ...base, fps: 30, trials: trials(12, 11), viewer: ['av1', 'vp9'] }).codec, 'av1');
});

test('every viewer that is encoded for separately costs a frame time again', () => {
  assert.equal(keepsUp('av1', 6.9, 60, 1), true);    // 6.9 of the 7.5 ms that 45% of a 60 fps frame allows
  assert.equal(keepsUp('av1', 6.9, 60, 2), false);   // two viewers: 13.8 ms
  assert.equal(keepsUp('av1', 3, 60, 2), true);
  // so a second viewer moves the pick to a codec that is lighter, or to the default
  assert.equal(pickSoftware({ ...base, encodes: 2, trials: trials(6.9, 3.5), viewer: ['av1', 'vp9'] }).codec, 'vp9');
  assert.equal(pickSoftware({ ...base, encodes: 3, trials: trials(6.9, 6.0), viewer: ['av1', 'vp9'] }).codec, null);
});

test('AV1 stays off unless the person turned it on, and codecs that did not encode are skipped', () => {
  assert.equal(pickSoftware({ ...base, av1: false, trials: trials(3, 5), viewer: ['av1', 'vp9'] }).codec, 'vp9');
  assert.equal(pickSoftware({ ...base, trials: [{ codec: 'av1', ms: NaN }, { codec: 'vp9', ms: 5 }], viewer: ['av1', 'vp9'] }).codec, 'vp9');
  assert.equal(pickSoftware({ ...base, trials: [], viewer: ['av1', 'vp9'] }).codec, null);
});

test('a software decoder is accepted only on a processor that can carry it', () => {
  const sw = { supported: true, smooth: true, powerEfficient: false };
  const hw = { supported: true, smooth: true, powerEfficient: true };
  assert.equal(decodesWell('av1', hw, 2), true);
  assert.equal(decodesWell('av1', sw, 4), false);
  assert.equal(decodesWell('av1', sw, 8), true);
  assert.equal(decodesWell('vp9', sw, 2), false);
  assert.equal(decodesWell('vp9', sw, 4), true);
  assert.equal(decodesWell('vp8', sw, 1), true);
  assert.equal(decodesWell('h264', { ...sw, smooth: false }, 16), false);
  assert.equal(decodesWell('vp9', { ...sw, supported: false }, 16), false);
  assert.equal(decodesWell('vp9', null, 16), false);
});
