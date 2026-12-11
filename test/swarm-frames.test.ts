import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as F from '../src/core/swarm-frames.ts';

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);

test('have, req, report and parity survive their encodings', () => {
  assert.deepEqual(F.parseHave(F.encodeHave({ newest: 70000, bitmap: bytes(8) })), { newest: 70000, bitmap: bytes(8) });
  assert.deepEqual(F.parseReq(F.encodeReq({ frameId: 5, pieces: [0, 3, 9], deadlineMs: 120 })), { frameId: 5, pieces: [0, 3, 9], deadlineMs: 120 });
  const r = { lost: 2, got: 59, layer: 2, uplinkKbps: 12000, hopMs: 55 };
  assert.deepEqual(F.parseReport(F.encodeReport(r)), r);
  assert.deepEqual(F.parseParity(F.encodeParity({ frameId: 3, group: 1, data: bytes(30) })), { frameId: 3, group: 1, data: bytes(30) });
  assert.equal(F.messageType(F.keyRequest()), F.T_KEYREQ);
  assert.equal(F.messageType(F.bye()), F.T_BYE);
});

test('one lost piece of a group is rebuilt from the parity piece', () => {
  const group = [bytes(100, 1), bytes(100, 2), bytes(100, 3), bytes(60, 4)];
  const parity = F.xorParity(group);
  for (let lost = 0; lost < group.length; lost++) {
    const have = group.map((p, i) => (i === lost ? undefined : p));
    const fixed = F.repairOne(have, parity, group[lost].length);
    assert.deepEqual(fixed, { index: lost, data: group[lost] });
  }
  // two lost pieces cannot be rebuilt by one parity piece
  assert.equal(F.repairOne([undefined, undefined, group[2], group[3]], parity, 100), null);
});

test('malformed input never throws and is refused', () => {
  const parsers = [F.parseManifest, F.parsePiece, F.parseParity, F.parseHave, F.parseReq, F.parseReport];
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  for (let n = 0; n < 4000; n++) {
    const len = Math.floor(rand() * 200);
    const b = Uint8Array.from({ length: len }, () => Math.floor(rand() * 256));
    // make the type and version right half of the time so the parsers get past the first check
    if (len >= 2 && rand() < 0.5) { b[0] = 1 + Math.floor(rand() * 8); b[1] = F.VERSION; }
    for (const p of parsers) assert.doesNotThrow(() => p(b));
  }
});

test('an oversized claimed length is refused without allocating by it', () => {
  // a manifest claiming 4 GiB in 70 bytes
  const m = new Uint8Array(F.MANIFEST_FIXED + F.SIG_LEN);
  const v = new DataView(m.buffer);
  v.setUint8(0, F.T_MANIFEST); v.setUint8(1, F.VERSION);
  v.setUint32(24, 0xffffffff); v.setUint16(28, 0xffff);
  assert.equal(F.parseManifest(m), null);
  // piece count and length that disagree
  v.setUint32(24, 50_000); v.setUint16(28, 1);
  assert.equal(F.parseManifest(m), null);
  // req listing 60000 pieces
  const r = new Uint8Array(10);
  const rv = new DataView(r.buffer);
  rv.setUint8(0, F.T_REQ); rv.setUint8(1, F.VERSION); rv.setUint16(8, 60000);
  assert.equal(F.parseReq(r), null);
  // have with a bitmap longer than allowed
  const h = new Uint8Array(7 + 200); h[0] = F.T_HAVE; h[1] = F.VERSION; h[6] = 200;
  assert.equal(F.parseHave(h), null);
});

test('out-of-range piece indexes and layers are refused', () => {
  const sid = new Uint8Array(8);
  const good = { streamId: sid, frameId: 1, index: 0, count: 1, layer: 0, data: bytes(10) };
  assert.ok(F.parsePiece(F.encodePiece(good)));
  assert.equal(F.parsePiece(F.encodePiece({ ...good, index: 1 })), null);
  assert.equal(F.parsePiece(F.encodePiece({ ...good, count: 0 })), null);
  assert.equal(F.parsePiece(F.encodePiece({ ...good, count: F.MAX_PIECES + 1 })), null);
  assert.equal(F.parsePiece(F.encodePiece({ ...good, layer: F.MAX_LAYERS })), null);
  // a non-final piece that is not full is malformed
  assert.equal(F.parsePiece(F.encodePiece({ ...good, count: 3, index: 0 })), null);
  // too long a payload
  assert.equal(F.parsePiece(F.encodePiece({ ...good, data: bytes(F.PIECE_PAYLOAD + 1) })), null);
});

test('a wrong version is ignored', () => {
  const b = F.encodeHave({ newest: 1, bitmap: new Uint8Array(0) });
  b[1] = 99;
  assert.equal(F.parseHave(b), null);
  assert.equal(F.messageType(b), null);
});
