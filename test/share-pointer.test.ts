import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodePoint, parsePoint, pictureBox, pointIn, displayBySize, probedDisplay, type Rgb } from '../src/core/share-pointer.ts';
import { encodeCaps, parseCaps } from '../src/core/swarm-caps.ts';
import { encodeShare, ShareAssembler, SHARE } from '../src/core/share-signal.ts';

test('a pointer position crosses the wire, and junk is ignored', () => {
  assert.deepEqual(parsePoint(encodePoint({ x: 0.25, y: 1 })), { x: 0.25, y: 1 });
  assert.equal(parsePoint(encodePoint(null)), null);
  for (const bad of ['x', '{}', '[1]', '[2,0]', '[-0.1,0]', '["0",0]', '[0,0,0]', 7, undefined, `[${'0'.repeat(80)}]`]) assert.equal(parsePoint(bad), undefined, String(bad));
});

test('the position is a fraction of the picture, not of the box around it', () => {
  // A 16:9 picture in a square box: bars above and below
  const box = pictureBox({ left: 0, top: 0, width: 160, height: 160 }, 1920, 1080)!;
  assert.deepEqual(box, { left: 0, top: 35, width: 160, height: 90 });
  assert.deepEqual(pointIn(box, 80, 80), { x: 0.5, y: 0.5 });
  assert.equal(pointIn(box, 80, 10), null);
  assert.equal(pictureBox({ left: 0, top: 0, width: 100, height: 100 }, 0, 0), null);
});

test('the server route: one packet a position, and the viewer says it can point', async () => {
  const packets = await encodeShare(SHARE.point, encodePoint({ x: 0.1234, y: 0.5678 }));
  assert.equal(packets.length, 1);
  const got = await new ShareAssembler().push(2, packets[0]);
  assert.equal(got?.type, SHARE.point);
  assert.deepEqual(parsePoint(got?.text), { x: 0.1234, y: 0.5678 });
  assert.equal(parseCaps(encodeCaps({ point: true })).point, true);
  assert.equal(parseCaps('{"raw":1}').point, false);
});

test('the shared screen is told by the colour change, also through a dark see-through square', () => {
  const marks = [{ display: 1, from: [255, 0, 255] as Rgb, to: [0, 255, 0] as Rgb }, { display: 2, from: [0, 255, 255] as Rgb, to: [255, 0, 0] as Rgb }];
  const seen = (c: Rgb, alpha: number, behind: Rgb): Rgb => c.map((v, i) => Math.round(v * alpha * 0.8 + behind[i] * (1 - alpha))) as Rgb;
  for (const alpha of [1, 0.6, 0.25]) for (const m of marks) {
    assert.equal(probedDisplay(seen(m.from, alpha, [40, 44, 60]), seen(m.to, alpha, [40, 44, 60]), marks), m.display, `${alpha}`);
  }
  // Nothing changed (a shared window), or something else moved
  assert.equal(probedDisplay([40, 44, 60], [41, 44, 60], marks), null);
  assert.equal(probedDisplay([40, 44, 60], [200, 210, 220], marks), null);
});

test('a display whose size alone fits the picture is the shared one', () => {
  const displays = [{ id: 1, width: 2560, height: 1440 }, { id: 2, width: 1920, height: 1080 }];
  assert.equal(displayBySize(1920, 1080, displays), 2);
  assert.equal(displayBySize(2559, 1441, displays), 1);
  // A window, or two displays alike
  assert.equal(displayBySize(800, 600, displays), 0);
  assert.equal(displayBySize(1920, 1080, [...displays, { id: 3, width: 1920, height: 1080 }]), 0);
});
