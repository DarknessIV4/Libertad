import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isIgnorable, isNetworkNoise, isTorrentPeerNoise } from '../electron/error-noise.ts';

// The error that opened a dialog and silenced a call: a torrent peer's handshake after its torrent was destroyed
const stack = `TypeError: Cannot read properties of null (reading 'dht')
    at Peer.handshake (file:///tmp/.mount_LibertJc37r0/resources/app.asar/node_modules/webtorrent/lib/peer.js:201:61)
    at Wire.<anonymous> (file:///tmp/.mount_LibertJc37r0/resources/app.asar/node_modules/webtorrent/lib/peer.js:108:37)
    at MessageStreamEncryptor._onPe4Padding (file:///tmp/.mount_LibertJc37r0/resources/app.asar/node_modules/bittorrent-protocol/mse.js:409:15)`;

test('a torrent peer that outlived its torrent is noise, not a dialog', () => {
  const e = new TypeError("Cannot read properties of null (reading 'dht')");
  e.stack = stack;
  assert.equal(isTorrentPeerNoise(e), true);
  assert.equal(isIgnorable(e), true);
});

test('windows paths are recognised too', () => {
  const e = new Error('x');
  e.stack = 'Error: x\n    at Wire.emit (C:\\Users\\me\\AppData\\app.asar\\node_modules\\bittorrent-protocol\\index.js:1:1)';
  assert.equal(isTorrentPeerNoise(e), true);
});

test('network resets are still noise', () => {
  assert.equal(isNetworkNoise(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
  assert.equal(isIgnorable(Object.assign(new Error('x'), { code: 'UTP_ECONNRESET' })), true);
});

test('a bug of this app is still reported', () => {
  const e = new TypeError("Cannot read properties of null (reading 'x')");
  e.stack = `${e.name}: ${e.message}\n    at open (/app/electron/main.ts:10:5)`;
  assert.equal(isIgnorable(e), false);
  assert.equal(isIgnorable('a string'), false);
  assert.equal(isIgnorable(null), false);
});
