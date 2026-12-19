// A connection that dies without a close (network change, VPN, Wi-Fi drop) is noticed and reported as lost, so the page can make a
// new one; a connection that keeps answering is left alone. The transport is a fake and the clock is the test's own.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { MumbleClient } from '../src/core/client.ts';
import { createCodec } from '../src/core/proto.ts';
import type { Transport } from '../src/core/transport.ts';

function fake(): Transport & { sent: number } {
  const t = { sent: 0, onData: null, onClose: null, send() { t.sent++; }, close() {} } as unknown as Transport & { sent: number };
  return t;
}

test('nothing from the server for 15 s: the connection is given up as lost, after the server was asked', () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  try {
    const c = new MumbleClient(createCodec());
    const t = fake();
    let reason = '';
    c.on('close', r => { reason = r; });
    c.connect(t, { username: 'a' });
    const before = t.sent;
    mock.timers.tick(8000);
    assert.ok(t.sent > before, 'the server is asked when it has been quiet');
    assert.equal(reason, '');
    mock.timers.tick(8000);
    assert.match(reason, /Connection lost/);
  } finally { mock.timers.reset(); }
});

test('checkAlive: no answer within the limit closes the connection, an answer keeps it', () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  try {
    const quiet = new MumbleClient(createCodec());
    const t1 = fake();
    let r1 = '';
    quiet.on('close', r => { r1 = r; });
    quiet.connect(t1, { username: 'a' });
    quiet.checkAlive(4000);
    mock.timers.tick(4100);
    assert.match(r1, /network changed/);

    const alive = new MumbleClient(createCodec());
    const t2 = fake();
    let r2 = '';
    alive.on('close', r => { r2 = r; });
    alive.connect(t2, { username: 'a' });
    alive.checkAlive(4000);
    mock.timers.tick(1000);
    t2.onData!(new Uint8Array(0));   // anything from the server counts
    mock.timers.tick(4000);
    assert.equal(r2, '');
    alive.disconnect();
  } finally { mock.timers.reset(); }
});
