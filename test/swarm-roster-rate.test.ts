import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeRoster, encodeRoster } from '../src/core/swarm-roster.ts';

test('roster carries the sharer bitrate and rejects nonsense', () => {
  const base = { v: 1 as const, seq: 1, epoch: 1, stream: 'AAAAAAAAAAA=', alg: 'Ed25519' as const, pub: 'A'.repeat(44), codec: 'av01.0.09M.08', enc: 'av1' as const, seeds: [1], forwarders: [], leaves: [], caps: {} };
  assert.equal(decodeRoster(encodeRoster({ ...base, rate: 20000 }))?.rate, 20000);
  assert.equal(decodeRoster(encodeRoster(base))?.rate, undefined);
  assert.equal(decodeRoster(encodeRoster({ ...base, rate: -5 }))?.rate, undefined);
  assert.equal(decodeRoster(encodeRoster({ ...base, rate: 1e12 }))?.rate, undefined);
});
