import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ratesFor, ratesOf, tuneVideo, floorFor } from '../src/core/sdp-rates.ts';

test('the floor is low enough for a weak link and the start is what it always was without an uplink', () => {
  // The old floor was max/8 up to 2000: a 32 Mbit stream could not go below 2 Mbit/s
  assert.deepEqual(ratesFor(32), { start: 8000, min: 800, max: 32000 });
  assert.deepEqual(ratesFor(8), { start: 4000, min: 500, max: 8000 });
  assert.deepEqual(ratesFor(2), { start: 1500, min: 300, max: 2000 });
  assert.deepEqual(ratesFor(200), { start: 8000, min: 800, max: 200000 });
});

test('a known uplink lowers the start and never raises it', () => {
  assert.equal(ratesFor(32, 3_000_000).start, 1800);
  assert.equal(ratesFor(32, 5_000_000).start, 3000);
  // an uplink that carries the usual start changes nothing
  assert.equal(ratesFor(32, 100_000_000).start, 8000);
  assert.equal(ratesFor(8, 100_000_000).start, 4000);
  // a very small estimate is not a reason to start at a trickle
  assert.equal(ratesFor(32, 1_000_000).start, 800);
  // the floor stays where it was, the uplink says nothing about it
  assert.equal(ratesFor(32, 3_000_000).min, 800);
});

test('an uplink that is not a number is ignored', () => {
  for (const u of [null, NaN, 0, -5, Infinity]) assert.deepEqual(ratesFor(16, u), ratesFor(16));
});

test('min <= start <= max for every offered bitrate and any uplink', () => {
  for (const mbit of [0.1, 0.5, 1, 2, 4, 8, 16, 32, 64, 200]) {
    for (const up of [null, 1e5, 1e6, 3e6, 12e6, 1e9]) {
      const r = ratesFor(mbit, up);
      assert.ok(r.min <= r.start && r.start <= r.max, `${mbit} Mbit, uplink ${up}: ${JSON.stringify(r)}`);
      assert.ok(r.min > 0);
    }
  }
});

const SDP = [
  'v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:97 rtx/90000', 'a=fmtp:97 apt=96',
  'a=rtpmap:98 H264/90000', 'a=fmtp:98 profile-level-id=640c1f;packetization-mode=1', 'a=rtpmap:99 red/90000', ''
].join('\r\n');

test('only the real codecs of the video section get the parameters', () => {
  const out = tuneVideo(SDP, { start: 8000, min: 800, max: 32000 });
  const extra = 'x-google-start-bitrate=8000;x-google-min-bitrate=800;x-google-max-bitrate=32000';
  assert.ok(out.includes(`a=fmtp:98 profile-level-id=640c1f;packetization-mode=1;${extra}`));
  // VP8 had no parameter line: it gets one right after its name
  assert.ok(out.includes(`a=rtpmap:96 VP8/90000\r\na=fmtp:96 ${extra}`));
  // retransmission, redundancy and sound are left alone
  assert.ok(out.includes('a=fmtp:97 apt=96\r\n'));
  assert.ok(!out.includes(`a=fmtp:111 minptime=10;useinbandfec=1;${extra}`));
  assert.ok(!out.includes(`a=fmtp:97 apt=96;${extra}`));
  assert.ok(!out.includes(`a=rtpmap:99 red/90000\r\na=fmtp:99`));
});

test('what an offer asks for is read back, and a second pass changes nothing', () => {
  const r = ratesFor(32, 4_000_000);
  const out = tuneVideo(SDP, r);
  assert.deepEqual(ratesOf(out), r);
  assert.equal(tuneVideo(out, r), out);
  assert.equal(ratesOf(SDP), null);
});

test('a description from a sender that wrote no floor gets the floor this version would have chosen', () => {
  const sdp = 'a=fmtp:98 x-google-start-bitrate=4000;x-google-max-bitrate=16000';
  assert.deepEqual(ratesOf(sdp), { start: 4000, min: floorFor(16000), max: 16000 });
});
