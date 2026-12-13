import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fastestAnswer, BACKUP_STUN, normalizeStun, stunList, parseCandidate, countCandidates, judge, diagnoseFailure } from '../src/core/ice-diagnose.ts';

test('a server name starting with "stun" is still given the stun: scheme', () => {
  assert.equal(normalizeStun('stun.l.google.com:19302'), 'stun:stun.l.google.com:19302');
  assert.equal(normalizeStun('stun:stun.cloudflare.com:3478'), 'stun:stun.cloudflare.com:3478');
  assert.equal(normalizeStun(' stuns:example.org:5349 '), 'stuns:example.org:5349');
});

test('backup servers are added once and never twice', () => {
  assert.deepEqual(stunList('', true), []);
  assert.deepEqual(stunList('stun.l.google.com:19302', false), ['stun:stun.l.google.com:19302']);
  assert.deepEqual(stunList('stun.l.google.com:19302', true), ['stun:stun.l.google.com:19302', ...BACKUP_STUN.filter(b => b !== 'stun:stun.l.google.com:19302')]);
  assert.deepEqual(stunList('stun.example.org:3478', true), ['stun:stun.example.org:3478', ...BACKUP_STUN]);
  // Another port of the same host is another server
  assert.deepEqual(stunList('stun.cloudflare.com:53', true).filter(u => u.includes('cloudflare')), ['stun:stun.cloudflare.com:53', 'stun:stun.cloudflare.com:3478']);
  for (const want of ['stun.telnyx.com:3478', 'stun.m-online.net:3478', 'stun.hot-chilli.net:3478', 'stun.fitauto.ru:3478', 'stun.stunprotocol.org:3478', 'stun.nextcloud.com:443', 'stun.nextcloud.com:3478'])
    assert.ok(BACKUP_STUN.includes(`stun:${want}`), want);
  assert.equal(new Set(BACKUP_STUN).size, BACKUP_STUN.length);
});

test('candidates are read, with and without a base address', () => {
  assert.deepEqual(parseCandidate('a=candidate:1 1 udp 1686052607 203.0.113.5 54321 typ srflx raddr 192.168.1.2 rport 54000 generation 0'),
    { type: 'srflx', ip: '203.0.113.5', port: 54321, proto: 'udp', raddr: '192.168.1.2', rport: 54000 });
  const sdp = ['a=candidate:1 1 udp 1 abcd-1234.local 5000 typ host', 'a=candidate:2 1 udp 1 2001:db8::1 5000 typ host', 'a=candidate:3 1 udp 1 203.0.113.5 5000 typ srflx raddr 0.0.0.0 rport 0'].join('\r\n');
  assert.deepEqual(countCandidates(sdp), { host: 2, srflx: 1, relay: 0, hidden: true, ipv6: true });
});

const p = (server: string, base: string, mapped: string) => ({ server, base, mapped, ms: 50 });

test('same mapping from two servers is a cone NAT, a new port per server is symmetric', () => {
  assert.equal(judge([p('a', '10.0.0.2:5000', '1.2.3.4:6000')], [], 1, 2).kind, 'cone');
  assert.equal(judge([p('a', '10.0.0.2:5000', '1.2.3.4:6000'), p('b', '10.0.0.2:5000', '1.2.3.4:6001')], [], 0, 2).kind, 'symmetric');
});

test('one answering server is not called a cone NAT', () => {
  const v = judge([p('a', '10.0.0.2:5000', '1.2.3.4:6000')], [{ server: 'b', code: 701, text: 'timed out' }], 0, 2);
  assert.equal(v.kind, 'unknown');
  assert.match(v.advice, /b/);
});

test('no answer at all is blocked; two public addresses are a VPN', () => {
  assert.equal(judge([], [{ server: 'a', code: 701, text: '' }, { server: 'b', code: 701, text: '' }], 0, 2).kind, 'blocked');
  assert.equal(judge([p('a', 'x:1', '1.1.1.1:5'), p('b', 'y:2', '2.2.2.2:6')], [], 0, 2).kind, 'multi-ip');
});

test('an IPv4 and an IPv6 address are a dual-stack phone, not a VPN', () => {
  const v = judge([p('a', '10.0.0.2:5000', '1.2.3.4:6000'), p('b', '[fd00::2]:5001', '2a02:ce0:1002:ae62::1:6001')], [], 0, 2);
  assert.notEqual(v.kind, 'multi-ip');
  assert.equal(judge([p('a', '[fd00::2]:5001', '2a02::1:6001'), p('b', '[fd00::2]:5001', '2a02::2:6001')], [], 0, 2).kind, 'multi-ip');
});

test('a failure says what was missing', () => {
  const none = { host: 2, srflx: 0, relay: 0, hidden: false, ipv6: false };
  const some = { host: 1, srflx: 1, relay: 0, hidden: false, ipv6: false };
  assert.match(diagnoseFailure(none, some), /we offered no public address/);
  assert.match(diagnoseFailure(some, none), /they offered no public address/);
  assert.match(diagnoseFailure(some, some, { pairs: 4, sent: 40, received: 0 }), /none was answered/);
  assert.match(diagnoseFailure(some, some, { pairs: 0, sent: 0, received: 0 }), /no address pair/);
});

test('the fastest server that answered is picked, and none when nothing answered', () => {
  assert.deepEqual(fastestAnswer([{ ok: false }, { ok: true, ms: 120 }, { ok: true, ms: 31 }, { ok: false, ms: 5 }]), { ok: true, ms: 31 });
  assert.equal(fastestAnswer([{ ok: false }, { ok: false }]), undefined);
  assert.equal(fastestAnswer([]), undefined);
});
