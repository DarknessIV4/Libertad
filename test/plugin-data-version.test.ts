import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pluginDataSupported } from '../src/core/client.ts';

test('an unknown server version is not held against the server; a known old one is', () => {
  assert.equal(pluginDataSupported(0), true, 'the Version message has not arrived yet');
  assert.equal(pluginDataSupported(0x010300), false, '1.3.x');
  assert.equal(pluginDataSupported(0x010400), true, '1.4.0');
  assert.equal(pluginDataSupported(0x010502), true, '1.5.2');
  assert.equal(pluginDataSupported(0x020000), true);
});
