import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import { generateIdentity, identityToShare, identityFromShare } from '../electron/identity.ts';
import { qrMatrix, splitParts, PartCollector } from '../src/lib/qr.ts';

// What a camera sees of a code: dark/light squares, `cell` pixels each, with the quiet zone
function picture(m: boolean[][], cell: number) {
  const quiet = 4, size = (m.length + quiet * 2) * cell, data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let r = 0; r < m.length; r++) for (let c = 0; c < m.length; c++) if (m[r][c])
    for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) { const i = (((r + quiet) * cell + y) * size + (c + quiet) * cell + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0; }
  return { data, size };
}

test('an identity goes through the codes of the parts and comes out the same', () => {
  const id = generateIdentity('QR test');
  const text = identityToShare(id, 'QR test');
  const parts = splitParts(text);
  assert.ok(parts.length >= 3 && parts.length <= 6, `${parts.length} parts`);
  const collector = new PartCollector();
  let whole: string | null = null;
  // Read from the pictures, as the phone does, in a shuffled order and with repeats
  for (const k of [2, 0, 0, 3 % parts.length, 1, ...parts.keys()]) {
    const m = qrMatrix(parts[k]);
    assert.ok(m.length <= 85, `a part is ${m.length} modules wide: too dense for a camera`);
    const { data, size } = picture(m, 4);
    const hit = jsQR(data, size, size, { inversionAttempts: 'dontInvert' });
    assert.ok(hit, `part ${k + 1} was not read`);
    whole = collector.add(hit.data) ?? whole;
  }
  assert.equal(whole, text);
  assert.equal(identityFromShare(whole!).identity.fingerprint, id.fingerprint);
});

test('pieces of different codes are not mixed, and nonsense is ignored', () => {
  const a = splitParts('A'.repeat(900)), b = splitParts('B'.repeat(900));
  const c = new PartCollector();
  assert.equal(c.add(a[0]), null);
  assert.equal(c.add(b[1]), null); // another showing: starts over
  assert.equal(c.have, 1);
  assert.equal(c.add('https://example.com'), null);
  assert.equal(c.add('LBTD:abcd:9/3:xx'), null);
  assert.equal(c.add(b[0]), null);
  assert.equal(c.add(b[2]), 'B'.repeat(900));
});
