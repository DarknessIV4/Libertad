import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitRows } from '../src/core/stream-limit.ts';

test('nothing to say when the stream was never held back', () => {
  assert.deepEqual(limitRows({ reason: 'none', durations: { none: 120, cpu: 0, bandwidth: 0, other: 0 }, resolutionChanges: 0 }), []);
  assert.deepEqual(limitRows({}), []);
});

test('the reason now is explained, with what to do about it', () => {
  const rows = limitRows({ reason: 'cpu', durations: { none: 50, cpu: 10, bandwidth: 0, other: 0 } });
  assert.equal(rows[0][0], 'Held back by');
  assert.match(rows[0][1], /^cpu: the processor cannot encode/);
  assert.match(rows[0][1], /hardware acceleration/);
  assert.equal(limitRows({ reason: 'bandwidth' })[0][1].startsWith('bandwidth: the connection'), true);
});

test('a stream that was held back and is fine now still shows what happened', () => {
  const rows = limitRows({ reason: 'none', durations: { none: 228, cpu: 12.34, bandwidth: 3.2, other: 0 }, resolutionChanges: 4 });
  assert.deepEqual(rows, [
    ['Held back so far', 'cpu 12.3 s, bandwidth 3.2 s (6% of 244 s)'],
    ['Size changes', '4']
  ]);
});

test('odd input is ignored, not shown', () => {
  assert.deepEqual(limitRows({ reason: 7, durations: 'x', resolutionChanges: NaN }), []);
  assert.deepEqual(limitRows({ reason: 'none', durations: { cpu: 'a', none: -5 } }), []);
  // a reason this version does not know is still said
  assert.match(limitRows({ reason: 'thermal' })[0][1], /^thermal: unknown reason/);
});

test('a fraction of a second in a reason is not worth a row', () => {
  assert.deepEqual(limitRows({ reason: 'none', durations: { none: 100, cpu: 0.2 } }), []);
});
