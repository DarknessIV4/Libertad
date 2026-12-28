import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOARD, BoardAssembler, encodeBoard, packBoard, unpackBoard } from '../src/core/board-signal.ts';

test('track name and packets survive the round trip', async () => {
  const a = new BoardAssembler();
  const [p] = await encodeBoard(BOARD.on, 'Song');
  assert.deepEqual(await a.push(1, p), { type: BOARD.on, text: 'Song' });
  const u = unpackBoard(packBoard(1, 70000, true, new Uint8Array([9, 8])));
  assert.deepEqual(u, { kind: 1, frame: 70000, last: true, opus: new Uint8Array([9, 8]) });
  assert.equal(unpackBoard(new Uint8Array(3)), null);
});
