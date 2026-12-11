import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WATCH, WatchAssembler, encodeWatchSignal } from '../src/core/watch-together.ts';

test('every Watch Together signal number is different', () => {
  const v = Object.values(WATCH);
  assert.equal(new Set(v).size, v.length);
});

test('the swarm signals travel and arrive whole, a roster-sized one too', async () => {
  const a = new WatchAssembler();
  for (const type of [WATCH.swarmWatch, WATCH.swarmRoster, WATCH.swarmReport, WATCH.swarmOffer, WATCH.swarmAnswer]) {
    const text = JSON.stringify({ n: Array.from({ length: 300 }, (_, i) => i * 7919 % 10007) });
    let got = null;
    for (const p of await encodeWatchSignal(type, text)) { assert.ok(p.length <= 1000); got = await a.push(1, p) ?? got; }
    assert.equal(got?.type, type);
    assert.equal(got?.text, text);
  }
});

test('the host answer {swarm:0} is a small single packet', async () => {
  const p = await encodeWatchSignal(WATCH.swarmWatch, { swarm: 0 });
  assert.equal(p.length, 1);
});
