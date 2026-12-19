// Polls in a saved group's chat. A poll is a signed message (its text is the question); a vote is a signed message too, one per member and poll, answering
// the poll, and a new vote is an edit of the old one. The pure parts: the layout that is signed, what is accepted from the wire, and how votes are counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { msgBytes, parseGroupMsg, parsePoll, parseVote, tallyPoll, cleanPollOpt, MAX_POLL_OPTS, type GroupPoll } from '../src/core/group-wire.ts';
import { voteId } from '../electron/group-hub.ts';

const K = (c: string) => c.repeat(64);
const GID = 'ab'.repeat(16);
const SIG = '0'.repeat(128);
const base = { id: '0000000000000001', author: K('a'), name: 'Ann', at: 1000 };
const poll: GroupPoll = { opts: ['Pizza', 'Sushi', 'Tacos'], multi: false, hide: false };

test('a poll and a vote are signed in their own layout, with every part of them in it', () => {
  const p = { ...base, text: 'Dinner?', poll };
  const text = new TextDecoder().decode(msgBytes(GID, p));
  assert.match(text, /^libertad\/group\/chat\/v7\n/);
  for (const change of [{ text: 'Lunch?' }, { poll: { ...poll, multi: true } }, { poll: { ...poll, hide: true } }, { poll: { ...poll, end: 5000 } }, { poll: { ...poll, opts: ['Pizza', 'Sushi', 'Soup'] } }]) {
    assert.notEqual(new TextDecoder().decode(msgBytes(GID, { ...p, ...change })), text);
  }
  const v = { ...base, id: '0000000000000002', text: '', re: base.id, vote: [1] };
  assert.notEqual(new TextDecoder().decode(msgBytes(GID, v)), new TextDecoder().decode(msgBytes(GID, { ...v, vote: [2] })));
  assert.notEqual(new TextDecoder().decode(msgBytes(GID, v)), new TextDecoder().decode(msgBytes(GID, { ...v, re: '0000000000000009' })));
  // A message without them keeps the layout it always had
  assert.match(new TextDecoder().decode(msgBytes(GID, { ...base, text: 'hi' })), /\/v1\n/);
});

test('a poll and a vote come off the wire only as allowed', () => {
  const ok = parseGroupMsg({ ...base, text: 'Dinner?', poll, sig: SIG });
  assert.deepEqual(ok?.poll, poll);
  const vote = parseGroupMsg({ ...base, id: '0000000000000002', text: '', re: base.id, vote: [0, 2], sig: SIG });
  assert.deepEqual(vote?.vote, [0, 2]);
  // a vote taken back is a vote with no answers
  assert.deepEqual(parseGroupMsg({ ...base, id: '0000000000000002', text: '', re: base.id, vote: [], sig: SIG })?.vote, []);
  // a poll has a question, a vote has no words and names its poll, and neither is a picture, a file, or both
  assert.equal(parseGroupMsg({ ...base, text: '', poll, sig: SIG }), null);
  assert.equal(parseGroupMsg({ ...base, text: 'x', re: base.id, vote: [0], sig: SIG }), null);
  assert.equal(parseGroupMsg({ ...base, text: '', vote: [0], sig: SIG }), null);
  assert.equal(parseGroupMsg({ ...base, text: 'Dinner?', poll, vote: [0], re: base.id, sig: SIG }), null);
  assert.equal(parseGroupMsg({ ...base, text: 'Dinner?', poll, file: { h: 'a'.repeat(64), n: 1, name: 'a', mime: '' }, sig: SIG }), null);
});

test('a poll has two to twelve different one-line answers', () => {
  assert.equal(parsePoll({ opts: ['Only one'], multi: false, hide: false }), null);
  assert.equal(parsePoll({ opts: Array.from({ length: MAX_POLL_OPTS + 1 }, (_, i) => `o${i}`), multi: false, hide: false }), null);
  assert.equal(parsePoll({ opts: Array.from({ length: MAX_POLL_OPTS }, (_, i) => `o${i}`), multi: true, hide: true })?.opts.length, MAX_POLL_OPTS);
  // The same answer twice is allowed: votes name an answer by its place
  assert.deepEqual(parsePoll({ opts: ['A', 'A'], multi: false, hide: false })?.opts, ['A', 'A']);
  assert.equal(parsePoll({ opts: ['A', ''], multi: false, hide: false }), null);
  assert.equal(parsePoll({ opts: ['A', ' B'], multi: false, hide: false }), null);
  assert.equal(parsePoll({ opts: ['A', 'B'], multi: 'yes', hide: false }), null);
  assert.equal(parsePoll({ opts: ['A', 'B'], multi: false, hide: false, end: -5 }), null);
  assert.equal(parsePoll({ opts: ['A', 'B'], multi: false, hide: false, end: 9000 })?.end, 9000);
  assert.equal(cleanPollOpt('  two\n lines\t here '), 'two lines here');
  assert.equal(cleanPollOpt('x'.repeat(500)).length, 100);
});

test('the answers of a vote are whole numbers in range, none twice', () => {
  assert.deepEqual(parseVote([0, 3]), [0, 3]);
  assert.equal(parseVote([1, 1]), null);
  assert.equal(parseVote([-1]), null);
  assert.equal(parseVote([MAX_POLL_OPTS]), null);
  assert.equal(parseVote([1.5]), null);
  assert.equal(parseVote('1'), null);
});

test('votes are counted once per member, in time, and only for answers that exist', () => {
  const v = (author: string, vote: number[], at = 2000, edited?: number) => ({ author, at, vote, ...(edited ? { edited } : {}) });
  const t = tallyPoll(poll, [v('a', [0]), v('b', [0]), v('c', [2]), v('d', [])]);
  assert.deepEqual(t.counts, [2, 0, 1]);
  assert.deepEqual(t.voters[0], ['a', 'b']);
  assert.equal(t.total, 3);
  // a poll of one answer counts the first of a vote that lists more; a poll of many counts them all
  assert.deepEqual(tallyPoll(poll, [v('a', [1, 2])]).counts, [0, 1, 0]);
  const many = { ...poll, multi: true };
  assert.deepEqual(tallyPoll(many, [v('a', [1, 2]), v('b', [2])]).counts, [0, 1, 2]);
  assert.equal(tallyPoll(many, [v('a', [1, 2]), v('b', [2])]).total, 2);
  // an answer that is not in the poll is left out
  assert.deepEqual(tallyPoll(poll, [v('a', [7])]).counts, [0, 0, 0]);
  assert.equal(tallyPoll(poll, [v('a', [7])]).total, 0);
  // a member twice (it should not happen: one id each) is counted once
  assert.equal(tallyPoll(poll, [v('a', [0]), v('a', [1])]).total, 1);
  // after the end a vote, or a change of vote, does not count
  const timed = { ...poll, end: 3000 };
  assert.deepEqual(tallyPoll(timed, [v('a', [0], 2000), v('b', [1], 3000), v('c', [2], 3001), v('d', [2], 2000, 3500)]).counts, [1, 1, 0]);
});

test('a member has one vote id per poll, the same for everybody who works it out', () => {
  const id = voteId(GID, base.id, K('a'));
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(id, createHash('sha256').update(`libertad/group/vote/v1\n${GID}\n${base.id}\n${K('a')}`).digest('hex').slice(0, 16));
  assert.notEqual(id, voteId(GID, base.id, K('b')));
  assert.notEqual(id, voteId(GID, '0000000000000002', K('a')));
  assert.notEqual(id, voteId('cd'.repeat(16), base.id, K('a')));
});
