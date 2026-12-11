import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packAudio, unpackAudio } from '../src/core/swarm-audio-pack.ts';

const pk = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

test('a pack round-trips', () => {
  const b = packAudio({ channels: 2, sampleRate: 48000, packets: [pk(120, 1), pk(5, 2), pk(300, 3)] })!;
  const r = unpackAudio(b)!;
  assert.equal(r.channels, 2); assert.equal(r.sampleRate, 48000);
  assert.deepEqual(r.packets.map(p => p.length), [120, 5, 300]);
  assert.equal(r.packets[2][0], 3);
});

test('bad packs are refused without throwing', () => {
  assert.equal(packAudio({ channels: 3, sampleRate: 48000, packets: [pk(5)] }), null);
  assert.equal(packAudio({ channels: 2, sampleRate: 44100, packets: [pk(5)] }), null);
  assert.equal(packAudio({ channels: 2, sampleRate: 48000, packets: [] }), null);
  assert.equal(packAudio({ channels: 2, sampleRate: 48000, packets: [pk(2000)] }), null);
  const good = packAudio({ channels: 2, sampleRate: 48000, packets: [pk(50)] })!;
  assert.equal(unpackAudio(good.slice(0, good.length - 1)), null);
  const extra = new Uint8Array(good.length + 1); extra.set(good);
  assert.equal(unpackAudio(extra), null);
  const wrongVersion = good.slice(); wrongVersion[0] = 9;
  assert.equal(unpackAudio(wrongVersion), null);
  const hugeCount = good.slice(); hugeCount[6] = 200;
  assert.equal(unpackAudio(hugeCount), null);
  for (let i = 0; i < 200; i++) { const junk = new Uint8Array(Math.floor(Math.random() * 40)).map(() => Math.floor(Math.random() * 256)); assert.doesNotThrow(() => unpackAudio(junk)); }
});
