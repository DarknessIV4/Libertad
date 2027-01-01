import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateThrottle, throttleSetting, type ThrottleSettings } from '../electron/throttle-default.ts';

const start = (saved: ThrottleSettings, platform = 'win32') => migrateThrottle(saved, platform) ?? saved;

test('Windows: off on a new install', () => {
  assert.equal(throttleSetting(start({}), 'win32'), false);
});
test('Windows: switched off once for someone who had it on', () => {
  assert.equal(throttleSetting(start({ throttleWhenHidden: true }), 'win32'), false);
});
test('Windows: turned on afterwards, it stays on', () => {
  const chosen = { ...start({}), throttleWhenHidden: true };
  assert.equal(migrateThrottle(chosen, 'win32'), null);
  assert.equal(throttleSetting(chosen, 'win32'), true);
});
test('other systems are left as they were', () => {
  for (const p of ['linux', 'darwin']) {
    assert.equal(migrateThrottle({}, p), null);
    assert.equal(throttleSetting({}, p), true);
    assert.equal(throttleSetting({ throttleWhenHidden: false }, p), false);
  }
});
