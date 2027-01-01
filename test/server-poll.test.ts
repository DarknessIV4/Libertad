import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrapPoll, splitPoll, mergeVote, cleanServerVote, type ServerPoll, type ServerVote } from '../src/core/server-poll.ts';
import { tallyPoll } from '../src/core/group-wire.ts';

const poll: ServerPoll = { question: 'Tea & <coffee>?', opts: ['Yes "please"', 'No - never'], multi: false, hide: true, end: 2000000000000 };
const vote = (k: string, t: number, v: number[]): ServerVote => ({ k, n: k, t, v });

test('a poll survives the message', () => {
  assert.deepEqual(splitPoll(wrapPoll(poll)), poll);
  const open: ServerPoll = { question: 'Q', opts: ['a', 'b'], multi: true, hide: false };
  assert.deepEqual(splitPoll(wrapPoll(open)), open);
});

test('the largest plain poll fits a default server message', () => {
  const big: ServerPoll = { question: 'q'.repeat(300), opts: Array.from({ length: 12 }, () => 'o'.repeat(100)), multi: true, hide: true, end: 2000000000000 };
  assert.ok(wrapPoll(big).length + 80 < 5000);
});

test('what is not a whole, well formed poll stays text', () => {
  assert.equal(splitPoll('hello'), null);
  assert.equal(splitPoll(`see ${wrapPoll(poll)}`), null);
  assert.equal(splitPoll(wrapPoll({ ...poll, opts: ['only one'] })), null);
  assert.equal(splitPoll(wrapPoll({ ...poll, opts: Array.from({ length: 13 }, (_, i) => `${i}`) })), null);
});

test('one vote per person, the newer stands, none after the end', () => {
  let votes = mergeVote([], vote('a', 10, [0]))!;
  votes = mergeVote(votes, vote('a', 20, [1]))!;
  assert.deepEqual(votes, [vote('a', 20, [1])]);
  assert.equal(mergeVote(votes, vote('a', 15, [0])), null);
  assert.equal(mergeVote(votes, vote('a', 120, [0]), 100), null);
  votes = mergeVote(votes, vote('a', 30, []))!;
  assert.equal(tallyPoll(poll, votes.map(v => ({ author: v.k, at: v.t, vote: v.v }))).total, 0);
});

test('votes from the wire are checked', () => {
  assert.equal(cleanServerVote({ k: 'a', n: 'A', t: 5, v: [0, 0] }), null);
  assert.equal(cleanServerVote({ k: '', n: 'A', t: 5, v: [] }), null);
  assert.deepEqual(cleanServerVote({ k: 'a', n: 'A', t: 500, v: [1] }, 100), { k: 'a', n: 'A', t: 100, v: [1] });
});
