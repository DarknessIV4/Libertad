import { test } from 'node:test';
import assert from 'node:assert/strict';
import { soundOptions } from '../src/lib/sound-options.ts';

// The list shown by the Share dialog and by the screen button's menu while sharing: 'No sound' first, then what the system can capture
test('every system offers "No sound" first and then what it can capture', () => {
  assert.deepEqual(soundOptions('none', []).map(o => o.value), ['']);
  assert.deepEqual(soundOptions('system', []).map(o => o.value), ['', 'all']);
  assert.deepEqual(soundOptions('loopback', []).map(o => o.value), ['', 'all']);
  assert.deepEqual(soundOptions('android', []).map(o => o.value), ['', 'all']);
  assert.deepEqual(soundOptions('browser', []).map(o => o.value), ['', 'all']);
  assert.ok(soundOptions('system', [])[0].label === 'No sound');
});

test('on Linux each program that makes sound can be picked on its own', () => {
  const list = soundOptions('pipewire', ['Firefox', 'mpv']);
  assert.deepEqual(list.map(o => o.value), ['', 'all', 'app:Firefox', 'app:mpv']);
  assert.equal(list[2].label, 'Firefox');
});
