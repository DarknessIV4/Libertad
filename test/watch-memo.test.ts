import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoText, parseMemo, withAbsoluteEpisode } from '../src/core/watch-memo.ts';

test('the memo reads the show and the episode from a file name', () => {
  assert.deepEqual(parseMemo('Breaking.Bad.S02E05.720p.HDTV.x264.mkv'), { show: 'Breaking Bad', season: 2, episode: 5 });
  assert.deepEqual(parseMemo('[SubsPlease] Black Clover - 52 (1080p).mkv'), { show: 'Black Clover', season: null, episode: 52 });
  assert.equal(parseMemo('.mkv'), null);
});

test('a fansub file is remembered by its straight-through number', () => {
  assert.equal(memoText(parseMemo('[SubsPlease] Black Clover - 52 (1080p).mkv')!), 'Black Clover - Episode 52');
});

test('a file named by season shows the straight-through episode once it is known', () => {
  const m = parseMemo('Black.Clover.S02E01.1080p.WEB.mkv')!;
  assert.equal(memoText(m), 'Black Clover - Season 2 - Episode 1');
  const upgraded = withAbsoluteEpisode(m, 52);
  assert.deepEqual(upgraded, { show: 'Black Clover', season: null, episode: 52 });
  assert.equal(memoText(upgraded), 'Black Clover - Episode 52');
});

test('the memo stays as the file says it when the number is not known or not plausible', () => {
  const m = parseMemo('The.Office.S02E01.720p.mkv')!;
  for (const bad of [null, 0, -3, 1.5, 10000, NaN]) assert.equal(withAbsoluteEpisode(m, bad), m);
});
