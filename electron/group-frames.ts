// Group calls, Step 3: the keys of one epoch and the encryption of each audio frame.
//
// MLS (electron/group-mls.ts) gives every member the same secret for an epoch (its exporter). From it each sender gets a key of its own,
// so a (key, nonce) pair is never used twice: the key is unique per sender and epoch, and the nonce is the sender's packet counter.
//
//   base   = MLS-Exporter('libertad-call-media-v1', callId, 32)
//   key_s  = HKDF-SHA256-Expand(base, 'key'   || u16(sender), 32)
//   salt_s = HKDF-SHA256-Expand(base, 'nonce' || u16(sender), 12)
//   nonce  = salt_s XOR (u32(seq) zero-extended to 96 bits)
//   frame  = ChaCha20-Poly1305(key_s, nonce, aad = the 14 header bytes, plaintext = Opus)  ->  ciphertext followed by a 16-byte tag
//
// This file imports node:crypto and nothing else (the serverless check of the spec, 2.1 rule 4, covers it).
import { createCipheriv, createDecipheriv, createHmac, getCiphers } from 'node:crypto';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';

export const TAG_BYTES = 16;
export const NONCE_BYTES = 12;
export const MEDIA_LABEL = 'libertad-call-media-v1';
// How many packets behind the newest of a sender are still accepted (each once)
export const REPLAY_WINDOW = 64;

const ALGO = 'chacha20-poly1305';

// HKDF-Expand (RFC 5869) for at most 32 bytes, which is one block: T(1) = HMAC(PRK, info || 0x01)
export function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  if (length < 1 || length > 32) throw new RangeError('hkdfExpand makes at most 32 bytes here');
  const block = createHmac('sha256', prk).update(info).update(Buffer.from([1])).digest();
  return new Uint8Array(block.subarray(0, length));
}

const infoOf = (label: string, sender: number): Uint8Array => {
  const out = new Uint8Array(label.length + 2);
  for (let i = 0; i < label.length; i++) out[i] = label.charCodeAt(i);
  out[label.length] = (sender >> 8) & 0xff;
  out[label.length + 1] = sender & 0xff;
  return out;
};

// ChaCha20-Poly1305 (RFC 8439): the 12-byte nonce, and the 16-byte tag after the ciphertext. Node's own implementation when the
// runtime has it; Electron's Node (BoringSSL) has no chacha20-poly1305 in node:crypto at all, so there it is @noble/ciphers. Both
// produce the same bytes, so a computer running either talks to a phone running the other.
const nodeHasChacha = (() => { try { return getCiphers().includes(ALGO); } catch { return false; } })();

function aeadSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plain: Uint8Array): Uint8Array {
  if (!nodeHasChacha) return chacha20poly1305(key, nonce, aad).encrypt(plain);
  const c = createCipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
  c.setAAD(aad, { plaintextLength: plain.length });
  const body = Buffer.concat([c.update(plain), c.final()]);
  return new Uint8Array(Buffer.concat([body, c.getAuthTag()]));
}

// Throws when the tag is not good
function aeadOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array {
  if (!nodeHasChacha) return chacha20poly1305(key, nonce, aad).decrypt(sealed);
  const n = sealed.length - TAG_BYTES;
  const d = createDecipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
  d.setAAD(aad, { plaintextLength: n });
  d.setAuthTag(Buffer.from(sealed.buffer, sealed.byteOffset + n, TAG_BYTES));
  return new Uint8Array(Buffer.concat([d.update(Buffer.from(sealed.buffer, sealed.byteOffset, n)), d.final()]));
}

// Whether this runtime can do ChaCha20-Poly1305 at all (never a fall back to plain: a runtime that cannot has to say so)
export function chachaAvailable(): boolean {
  try {
    const key = new Uint8Array(32).fill(1), nonce = new Uint8Array(NONCE_BYTES).fill(2), aad = new Uint8Array([1, 2, 3]);
    const sealed = aeadSeal(key, nonce, aad, new TextEncoder().encode('test'));
    return Buffer.from(aeadOpen(key, nonce, aad, sealed)).toString() === 'test';
  } catch {
    return false;
  }
}

interface SenderKey { key: Uint8Array; salt: Uint8Array; max: number; bits: bigint; seen: boolean }

export type OpenResult = { ok: true; opus: Uint8Array } | { ok: false; why: 'short' | 'replay' | 'tag' };

// The keys of one epoch. Created from the exporter secret, used to seal my own frames and open everybody's.
export class FrameKeys {
  readonly epoch: bigint;
  // The low 16 bits that travel in the frame header
  readonly low: number;
  private base: Uint8Array;
  private senders = new Map<number, SenderKey>();

  constructor(base: Uint8Array, epoch: bigint) {
    if (base.length !== 32) throw new RangeError('the media secret is 32 bytes');
    this.base = base;
    this.epoch = epoch;
    this.low = Number(epoch & 0xffffn);
  }

  private of(sender: number): SenderKey {
    let k = this.senders.get(sender);
    if (!k) {
      k = { key: hkdfExpand(this.base, infoOf('key', sender), 32), salt: hkdfExpand(this.base, infoOf('nonce', sender), NONCE_BYTES), max: -1, bits: 0n, seen: false };
      this.senders.set(sender, k);
    }
    return k;
  }

  private nonce(k: SenderKey, seq: number): Buffer {
    const n = Buffer.from(k.salt);
    // The counter is a 32-bit number zero-extended to 96 bits: it meets the last four bytes of the salt
    n.writeUInt32BE((n.readUInt32BE(8) ^ (seq >>> 0)) >>> 0, 8);
    return n;
  }

  // My own frame: ciphertext followed by the tag. header is the 14 plain bytes, which are authenticated.
  seal(sender: number, seq: number, header: Uint8Array, opus: Uint8Array): Uint8Array {
    const k = this.of(sender);
    return aeadSeal(k.key, this.nonce(k, seq), header, opus);
  }

  // Someone's frame. A packet inside the window that was seen already, or older than the window, is refused before any work is done;
  // the window moves only for a packet whose tag was good, so a forged packet can not push it.
  open(sender: number, seq: number, header: Uint8Array, sealed: Uint8Array): OpenResult {
    if (sealed.length < TAG_BYTES) return { ok: false, why: 'short' };
    const k = this.of(sender);
    if (this.stale(k, seq)) return { ok: false, why: 'replay' };
    let opus: Uint8Array;
    try {
      opus = aeadOpen(k.key, this.nonce(k, seq), header, sealed);
    } catch {
      return { ok: false, why: 'tag' };
    }
    this.note(k, seq);
    return { ok: true, opus };
  }

  private stale(k: SenderKey, seq: number): boolean {
    if (!k.seen) return false;
    if (seq > k.max) return false;
    const behind = k.max - seq;
    if (behind >= REPLAY_WINDOW) return true;
    return ((k.bits >> BigInt(behind)) & 1n) === 1n;
  }

  private note(k: SenderKey, seq: number): void {
    if (!k.seen || seq > k.max) {
      const shift = k.seen ? seq - k.max : REPLAY_WINDOW;
      k.bits = shift >= REPLAY_WINDOW ? 1n : ((k.bits << BigInt(shift)) | 1n) & ((1n << BigInt(REPLAY_WINDOW)) - 1n);
      k.max = seq;
      k.seen = true;
    } else {
      k.bits |= 1n << BigInt(k.max - seq);
    }
  }

  // Forget the secrets once the epoch is over
  wipe(): void {
    this.base.fill(0);
    for (const k of this.senders.values()) { k.key.fill(0); k.salt.fill(0); }
    this.senders.clear();
  }
}
