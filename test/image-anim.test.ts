import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAnimatedImage } from '../src/core/image-anim.ts';

const bytes = (...parts: (string | number[])[]): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) out.push(...(typeof p === 'string' ? [...p].map(c => c.charCodeAt(0)) : p));
  return Uint8Array.from(out);
};
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const chunk = (type: string, len: number) => bytes(u32(len), type, new Array(len).fill(0), [0, 0, 0, 0]);

test('GIFs are treated as moving', () => {
  assert.equal(isAnimatedImage(bytes('GIF89a', [1, 0, 1, 0])), true);
  assert.equal(isAnimatedImage(bytes('GIF87a')), true);
});

test('WebP moves only when the animation flag is set', () => {
  const head = (flags: number) => bytes('RIFF', u32(100), 'WEBP', 'VP8X', u32(10).reverse(), [flags, 0, 0, 0]);
  assert.equal(isAnimatedImage(head(0x02)), true);
  assert.equal(isAnimatedImage(head(0x10)), false);
  // a plain lossy or lossless WebP has no VP8X chunk
  assert.equal(isAnimatedImage(bytes('RIFF', u32(100), 'WEBP', 'VP8 ', u32(10), [0, 0, 0, 0, 0, 0])), false);
});

test('a PNG moves when an acTL chunk comes before the picture data', () => {
  const animated = bytes(PNG, [...chunk('IHDR', 13)], [...chunk('acTL', 8)], [...chunk('IDAT', 20)]);
  const still = bytes(PNG, [...chunk('IHDR', 13)], [...chunk('IDAT', 20)], [...chunk('acTL', 8)]);
  assert.equal(isAnimatedImage(animated), true);
  assert.equal(isAnimatedImage(still), false);
});

test('JPEG, empty and cut-off input are not moving', () => {
  assert.equal(isAnimatedImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])), false);
  assert.equal(isAnimatedImage(new Uint8Array(0)), false);
  assert.equal(isAnimatedImage(bytes(PNG, u32(1_000_000), 'IHDR')), false);
  assert.equal(isAnimatedImage(bytes('RIFF', u32(4), 'WEBP')), false);
});
