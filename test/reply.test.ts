import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrapReply, splitReply } from '../src/core/reply.ts';

test('a reply mark survives the round trip', () => {
  const r = { n: 'a-->b', s: '<x> 100% --', i: 'abc' };
  assert.deepEqual(splitReply(wrapReply(r, 'hi')), { re: r, rest: 'hi' });
  assert.deepEqual(splitReply('hi'), { rest: 'hi' });
});
