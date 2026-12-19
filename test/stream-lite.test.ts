import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStreaming, streamLiteActive, type StreamFacts } from '../src/core/stream-lite.ts';

const none: StreamFacts = { sharingScreen: false, watching: [], watchTogether: false };

test('nothing streams: nothing changes', () => {
  assert.equal(isStreaming(none), false);
  assert.equal(streamLiteActive(true, none), false);
});

test('sharing a screen, watching one, or a Watch Together stream each turn it on', () => {
  assert.equal(streamLiteActive(true, { ...none, sharingScreen: true }), true);
  assert.equal(streamLiteActive(true, { ...none, watching: ['live'] }), true);
  assert.equal(streamLiteActive(true, { ...none, watching: ['connecting'] }), true);
  assert.equal(streamLiteActive(true, { ...none, watchTogether: true }), true);
});

test('a stream that failed is not a reason, while another that works still is', () => {
  assert.equal(streamLiteActive(true, { ...none, watching: ['failed'] }), false);
  assert.equal(streamLiteActive(true, { ...none, watching: ['failed', 'live'] }), true);
});

test('the setting turns it off whatever streams', () => {
  assert.equal(streamLiteActive(false, { sharingScreen: true, watching: ['live'], watchTogether: true }), false);
});
