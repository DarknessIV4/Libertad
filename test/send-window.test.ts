import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { waitForRoom, SEND_HIGH, SEND_LOW } from '../electron/group-file-io.ts';

// A link that carries `rate` bytes per ms and takes `rtt` ms before it frees what it was given (what an acknowledged write costs)
class FakeLink extends EventEmitter {
  writableLength = 0;
  destroyed = false;
  private t = setInterval(() => { this.writableLength = Math.max(0, this.writableLength - 2000); }, 1);
  stop() { clearInterval(this.t); }
}

test('waitForRoom returns at once while the queue is small', async () => {
  const s = new FakeLink();
  s.writableLength = SEND_HIGH;
  const t = Date.now();
  await waitForRoom(s);
  assert.ok(Date.now() - t < 20);
  s.stop();
});

test('waitForRoom waits until the queue is below the low mark', async () => {
  const s = new FakeLink();
  s.writableLength = SEND_HIGH + 1;
  await waitForRoom(s);
  assert.ok(s.writableLength <= SEND_LOW);
  s.stop();
});

test('waitForRoom ends when the link closes', async () => {
  const s = new FakeLink();
  s.stop();
  s.writableLength = SEND_HIGH * 10;
  setTimeout(() => { s.destroyed = true; s.emit('close'); }, 30);
  await waitForRoom(s);
  assert.ok(s.destroyed);
});

test('waitForRoom ends when the send is told to stop', async () => {
  const s = new FakeLink();
  s.stop();
  s.writableLength = SEND_HIGH * 10;
  let stop = false;
  setTimeout(() => { stop = true; }, 30);
  const t = Date.now();
  await waitForRoom(s, () => stop);
  assert.ok(Date.now() - t < 500);
});
