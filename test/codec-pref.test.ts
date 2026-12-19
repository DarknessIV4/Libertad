import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanPref, av1Allowed, swarmOrderFor, swarmCarries, PREF_MIME } from '../src/core/codec-pref.ts';

test('a stored choice is kept, and an older AV1 checkbox is turned into a choice', () => {
  assert.equal(cleanPref('vp9', true), 'vp9');
  assert.equal(cleanPref('', true), 'auto');
  assert.equal(cleanPref(undefined, undefined), 'auto');
  assert.equal(cleanPref('', false), 'h264');
  assert.equal(cleanPref('nonsense', false), 'h264');
  assert.equal(cleanPref('nonsense', true), 'auto');
});

test('AV1 is picked on its own only for Automatic or when asked for', () => {
  assert.equal(av1Allowed('auto'), true);
  assert.equal(av1Allowed('av1'), true);
  for (const p of ['h264', 'vp9', 'vp8'] as const) assert.equal(av1Allowed(p), false);
});

test('the swarm order follows the choice, and VP9 and VP8 leave it alone', () => {
  assert.deepEqual(swarmOrderFor('h264'), ['h264', 'av1']);
  assert.deepEqual(swarmOrderFor('av1'), ['av1', 'h264']);
  assert.deepEqual(swarmOrderFor('auto'), ['av1', 'h264']);
  assert.deepEqual(swarmOrderFor('vp9'), ['av1', 'h264']);
  assert.equal(swarmCarries('vp8'), false);
  assert.equal(swarmCarries('h264'), true);
});

test('every choice has a mime the codec ladder knows', () => {
  assert.deepEqual(Object.values(PREF_MIME).sort(), ['video/AV1', 'video/H264', 'video/VP8', 'video/VP9']);
});
