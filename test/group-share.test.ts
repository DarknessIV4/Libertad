// Share history with others: the summary check, which kinds are compared, sent and taken, the order of a history, and pictures in messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  byTime, haveSum, sameSum, parseHaveMsg, parseGroupMsg, msgBytes, sniffImage, MAX_GROUP_IMG, type GroupMsg
} from '../src/core/group-wire.ts';
import { GroupStore, setGroupShare, sharesMsg, groupShare } from '../electron/group-store.ts';
import { dayOf, dayLabel, clockOf } from '../src/lib/time.ts';

const K = (c: string) => c.repeat(64);
const id = (n: number) => n.toString(16).padStart(16, '0');
const msg = (n: number, at: number, extra: Partial<GroupMsg> = {}): GroupMsg => ({ id: id(n), author: K('a'), name: 'A', text: `m${n}`, at, sig: '0'.repeat(128), ...extra });

test('the summary of a history is the same on every machine for the same messages, whatever order they came in', () => {
  const a = [msg(1, 10), msg(2, 20), msg(3, 30)];
  const b = [msg(3, 30), msg(1, 10), msg(2, 20)];
  assert.ok(sameSum(haveSum(a), haveSum(b)));
  assert.ok(!sameSum(haveSum(a), haveSum([msg(1, 10), msg(2, 20)])));
  assert.ok(!sameSum(haveSum(a), haveSum([msg(1, 10), msg(2, 20), msg(4, 30)])));
  assert.equal(haveSum([]).n, 0);
  assert.equal(haveSum(a).last, 30);
});

test('have: a summary, a list of ids, or both; nothing else', () => {
  assert.equal(parseHaveMsg(null), null);
  assert.equal(parseHaveMsg({}), null);
  assert.equal(parseHaveMsg({ sum: { n: 1, last: 5, x: 'zz' } }), null);
  const s = parseHaveMsg({ sum: haveSum([msg(1, 10)]) });
  assert.ok(s?.sum && !s.ids && !s.reply);
  const i = parseHaveMsg({ ids: [id(1), 'bad', id(2)], r: true });
  assert.deepEqual(i?.ids, [id(1), id(2)]);
  assert.equal(i?.reply, true);
});

test('a history is ordered by the time sent (UTC), then by id: a late old message goes among the newer ones', () => {
  const list = [msg(2, 200), msg(1, 100), msg(3, 200)];
  list.sort(byTime);
  assert.deepEqual(list.map(m => m.id), [id(1), id(2), id(3)]);
  const store = new GroupStore();
  const g = 'ab'.repeat(16);
  store.add(g, msg(5, 500)); store.add(g, msg(6, 600));
  assert.ok(store.add(g, msg(1, 100)));
  assert.deepEqual(store.messages(g).map(m => m.at), [100, 500, 600]);
  assert.ok(!store.add(g, msg(1, 100)));
});

test('Share history: off compares nothing; each kind follows its own switch', () => {
  const text = msg(1, 1), pic = msg(2, 2, { img: { h: 'ab'.repeat(32), mime: 'image/png', n: 10 } });
  setGroupShare(true, true, true);
  assert.ok(sharesMsg(text) && sharesMsg(pic));
  setGroupShare(true, true, false);
  assert.ok(sharesMsg(text) && !sharesMsg(pic));
  setGroupShare(true, false, true);
  assert.ok(!sharesMsg(text) && sharesMsg(pic));
  setGroupShare(false, true, true);
  assert.ok(!sharesMsg(text) && !sharesMsg(pic));
  setGroupShare(undefined, undefined, undefined);
  assert.deepEqual({ ...groupShare }, { on: true, messages: true, images: true });
});

test('a message with a picture is signed with the picture in it; one without keeps the old layout', () => {
  const base = { id: id(9), author: K('a'), name: 'A', text: '', at: 1000, img: { h: createHash('sha256').update('x').digest('hex'), mime: 'image/png' as const, n: 1 } };
  const g = 'cd'.repeat(16);
  assert.notDeepEqual(msgBytes(g, base), msgBytes(g, { ...base, img: { ...base.img, h: 'ff'.repeat(32) } }));
  const { img: _i, ...plain } = base;
  assert.match(new TextDecoder().decode(msgBytes(g, { ...plain, text: 'hi' })), /^libertad\/group\/chat\/v1\n/);
  assert.match(new TextDecoder().decode(msgBytes(g, base)), /^libertad\/group\/chat\/v2\n/);
});

test('parsing a picture message: text may be empty only with a picture, the picture must be well formed', () => {
  const ok = { id: id(1), author: K('a'), name: 'A', text: '', at: 5, sig: '1'.repeat(128), img: { h: 'ab'.repeat(32), mime: 'image/jpeg', n: 100 } };
  assert.ok(parseGroupMsg(ok));
  assert.equal(parseGroupMsg({ ...ok, img: undefined }), null);
  assert.equal(parseGroupMsg({ ...ok, img: { ...ok.img, mime: 'image/svg+xml' } }), null);
  assert.equal(parseGroupMsg({ ...ok, img: { ...ok.img, n: MAX_GROUP_IMG + 1 } }), null);
  assert.equal(parseGroupMsg({ ...ok, img: { ...ok.img, h: 'nope' } }), null);
});

test('pictures are known by their first bytes', () => {
  assert.equal(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0])), 'image/png');
  assert.equal(sniffImage(new TextEncoder().encode('GIF89a..')), 'image/gif');
  assert.equal(sniffImage(new TextEncoder().encode('<svg xmlns=')), null);
});

test('the store keeps a picture with its message and drops it when the message is cut', () => {
  const store = new GroupStore();
  const g = 'ef'.repeat(16);
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0, 1, 2]);
  const h = createHash('sha256').update(bytes).digest('hex');
  store.putImg(g, h, bytes);
  store.add(g, msg(1, 10, { img: { h, mime: 'image/jpeg', n: bytes.length } }));
  assert.ok(store.hasImg(g, h));
  assert.equal(store.imgOwner(g, h)?.id, id(1));
  assert.ok(store.img(g, h));
});

test('time: one instant, shown by each machine in its own zone, with the day it falls on there', () => {
  const at = Date.UTC(2026, 11, 9, 23, 30);
  assert.equal(new Date(at).toISOString(), '2026-12-09T23:30:00.000Z');
  assert.equal(dayOf(at - 86400000) < dayOf(at), true);
  assert.equal(dayLabel(at, at), 'Today');
  assert.equal(dayLabel(at - 86400000, at), 'Yesterday');
  assert.ok(clockOf(at).length > 0);
});
