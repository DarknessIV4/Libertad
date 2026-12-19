import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickCodec, keepsUp, budgetMs, type Where } from '../src/core/codec-pick.ts';
import type { Encoding } from '../src/core/swarm-caps.ts';

// A computer: which codecs the graphics card and the processor can encode, and how long a frame takes
type Machine = Partial<Record<Encoding, { hw?: number; sw?: number }>>;
function machine(m: Machine) {
  const asked: string[] = [];
  const find = async (enc: Encoding, where: Where) => {
    asked.push(`${enc}:${where}`);
    const ms = m[enc]?.[where === 'hardware' ? 'hw' : 'sw'];
    return ms === undefined ? null : { enc, ms };
  };
  return { find, asked };
}

test('a hardware H.264 encoder wins over software AV1 even when AV1 is asked for first', async () => {
  const m = machine({ av1: { sw: 7 }, h264: { hw: 3, sw: 4 } });
  const pick = await pickCodec(['av1', 'h264'], 60, m.find);
  assert.equal(pick?.enc, 'h264');
  assert.equal(pick?.hw, true);
  assert.match(pick!.why, /H\.264 on the graphics card, 3 ms a frame; AV1 has no hardware encoder here/);
  // the processor was never asked
  assert.ok(!m.asked.some(a => a.endsWith('software')));
});

test('hardware AV1 is used when AV1 is first and the card has it', async () => {
  const pick = await pickCodec(['av1', 'h264'], 60, machine({ av1: { hw: 5 }, h264: { hw: 3 } }).find);
  assert.equal(pick?.enc, 'av1');
  assert.equal(pick?.hw, true);
});

test('the order decides between two hardware encoders', async () => {
  const pick = await pickCodec(['h264', 'av1'], 60, machine({ av1: { hw: 5 }, h264: { hw: 3 } }).find);
  assert.equal(pick?.enc, 'h264');
});

test('without any hardware encoder the first codec of the list is used when it keeps up', async () => {
  const pick = await pickCodec(['av1', 'h264'], 60, machine({ av1: { sw: 6.9 }, h264: { sw: 4 } }).find);
  assert.equal(pick?.enc, 'av1');
  assert.equal(pick?.hw, false);
  assert.match(pick!.why, /AV1 on the processor, 6\.9 ms a frame; no hardware encoder for AV1 and H\.264/);
});

test('software that is too slow gives way to a codec that keeps up', async () => {
  // 1440p120: 8.3 ms between frames, the processor may use 5 of them
  const pick = await pickCodec(['av1', 'h264'], 120, machine({ av1: { sw: 14 }, h264: { sw: 3.5 } }).find);
  assert.equal(pick?.enc, 'h264');
  assert.match(pick!.why, /AV1 on the processor took 14 ms a frame, too slow/);
});

test('when none keeps up the fastest is used, not the first', async () => {
  const pick = await pickCodec(['av1', 'h264'], 60, machine({ av1: { sw: 30 }, h264: { sw: 18 } }).find);
  assert.equal(pick?.enc, 'h264');
  const other = await pickCodec(['av1', 'h264'], 60, machine({ av1: { sw: 12 }, h264: { sw: 18 } }).find);
  assert.equal(other?.enc, 'av1');
});

test('a hardware encoder that cannot keep up with the frame rate is passed over', async () => {
  const pick = await pickCodec(['h264', 'av1'], 60, machine({ h264: { hw: 40, sw: 5 }, av1: { sw: 6 } }).find);
  assert.equal(pick?.enc, 'h264');
  assert.equal(pick?.hw, false);
  assert.match(pick!.why, /H\.264 on the graphics card took 40 ms a frame/);
});

test('a codec that works in neither place is skipped; nothing working gives null', async () => {
  const only = await pickCodec(['av1', 'h264'], 60, machine({ h264: { sw: 4 } }).find);
  assert.equal(only?.enc, 'h264');
  assert.equal(await pickCodec(['av1', 'h264'], 60, machine({}).find), null);
  assert.equal(await pickCodec([], 60, machine({ h264: { hw: 1 } }).find), null);
});

test('a speed that was not measured is given the benefit of the doubt', async () => {
  const pick = await pickCodec(['av1'], 60, async enc => ({ enc, ms: NaN }));
  assert.equal(pick?.enc, 'av1');
  assert.match(pick!.why, /speed not measured/);
  assert.equal(keepsUp(NaN, 60, false), true);
});

test('the budget: the whole interval for the graphics card, 60% of it for the processor', () => {
  assert.equal(Math.round(budgetMs(60, true) * 10) / 10, 16.7);
  assert.equal(Math.round(budgetMs(60, false) * 10) / 10, 10);
  assert.equal(keepsUp(10.1, 60, false), false);
  assert.equal(keepsUp(10.1, 60, true), true);
});
