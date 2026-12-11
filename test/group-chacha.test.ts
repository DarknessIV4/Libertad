import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, getCiphers, randomBytes } from 'node:crypto';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { FrameKeys, chachaAvailable, TAG_BYTES } from '../electron/group-frames.ts';

// Electron's Node (BoringSSL) has no chacha20-poly1305 in node:crypto, so group-frames.ts falls back to @noble/ciphers there.
// The two have to give the same bytes: a computer running one talks to a phone running the other.
const nodeHas = getCiphers().includes('chacha20-poly1305');

test('the fallback and node:crypto seal and open each other\'s frames', { skip: nodeHas ? false : 'node:crypto has no chacha20-poly1305 here' }, () => {
  for (const len of [0, 1, 17, 160, 1200]) {
    const key = randomBytes(32), nonce = randomBytes(12), aad = randomBytes(9), plain = randomBytes(len);
    const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG_BYTES });
    c.setAAD(aad, { plaintextLength: len });
    const viaNode = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    const viaNoble = Buffer.from(chacha20poly1305(key, nonce, aad).encrypt(plain));
    assert.deepEqual(viaNoble, viaNode, `sealed bytes differ at ${len}`);
    assert.deepEqual(Buffer.from(chacha20poly1305(key, nonce, aad).decrypt(viaNode)), plain);
    const d = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG_BYTES });
    d.setAAD(aad, { plaintextLength: len });
    d.setAuthTag(viaNoble.subarray(len));
    assert.deepEqual(Buffer.concat([d.update(viaNoble.subarray(0, len)), d.final()]), plain);
  }
});

test('the module says it can do ChaCha20-Poly1305 whichever way it is done', () => {
  assert.equal(chachaAvailable(), true);
});

test('a frame survives sealing and opening, and a changed bit or header is refused', () => {
  const secret = new Uint8Array(32).fill(7);
  const a = new FrameKeys(secret, 1n), b = new FrameKeys(secret, 1n);
  const header = new Uint8Array([1, 2, 3, 4]), opus = randomBytes(80);
  const sealed = a.seal(3, 5, header, opus);
  assert.equal(sealed.length, opus.length + TAG_BYTES);
  const ok = b.open(3, 5, header, sealed);
  assert.ok(ok.ok && Buffer.compare(Buffer.from(ok.opus), Buffer.from(opus)) === 0);
  const flipped = sealed.slice(); flipped[0] ^= 1;
  const other = new FrameKeys(secret, 1n);
  assert.deepEqual(other.open(3, 5, header, flipped), { ok: false, why: 'tag' });
  assert.deepEqual(other.open(3, 5, new Uint8Array([9, 9, 9, 9]), sealed), { ok: false, why: 'tag' });
});
