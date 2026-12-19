import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestedBitrate, suggestedBitrateExact } from '../src/core/share-bitrate.ts';

const OFFERED = [2, 4, 8, 16, 32, 64];

test('the usual combinations get the usual bitrates', () => {
  assert.equal(suggestedBitrate(1080, 30, OFFERED), 4);
  assert.equal(suggestedBitrate(1080, 60, OFFERED), 8);
  assert.equal(suggestedBitrate(1440, 60, OFFERED), 16);
  assert.equal(suggestedBitrate(2160, 60, OFFERED), 32);
});

test('more pixels or more frames never lower the suggestion', () => {
  for (const fps of [30, 60, 120]) {
    let last = 0;
    for (const h of [480, 720, 1080, 1440, 2160]) { const v = suggestedBitrateExact(h, fps); assert.ok(v > last); last = v; }
  }
  for (const h of [480, 720, 1080, 1440, 2160]) assert.ok(suggestedBitrateExact(h, 60) > suggestedBitrateExact(h, 30));
});

test('the smallest and the largest picture stay inside the slider', () => {
  assert.equal(suggestedBitrate(480, 30, OFFERED), 2);
  assert.equal(suggestedBitrate(2160, 120, OFFERED), 64);
});

import { resolveBitrate, NO_LIMIT_CEILING_MBIT } from '../src/core/share-bitrate.ts';

test('a number in the settings is a limit, forced onto the offered values', () => {
  assert.deepEqual(resolveBitrate(8, OFFERED, 1080, 60), { unlimited: false, bitrate: 8, rate: 8 });
  assert.equal(resolveBitrate(5, OFFERED, 1080, 60).bitrate, 4);
  assert.equal(resolveBitrate(1000, OFFERED, 1080, 60).bitrate, 64);
});

test('only the number 0 means no limit; empty or broken values do not switch the limit off', () => {
  const r = resolveBitrate(0, OFFERED, 1080, 60);
  assert.equal(r.unlimited, true);
  assert.equal(r.bitrate, NO_LIMIT_CEILING_MBIT);
  for (const bad of [null, undefined, '', '0', NaN, false]) assert.equal(resolveBitrate(bad, OFFERED, 1080, 60).unlimited, false, String(bad));
});

test('without a limit the estimates use the suggestion for the picture, not the ceiling', () => {
  assert.equal(resolveBitrate(0, OFFERED, 1080, 60).rate, 8);
  assert.equal(resolveBitrate(0, OFFERED, 2160, 120).rate, 64);
  assert.ok(resolveBitrate(0, OFFERED, 480, 30).rate < NO_LIMIT_CEILING_MBIT);
});
