# AV1 and swarm: progress against LIBERTAD_AV1_SWARM_HANDOFF.md

Nothing here was run in a real app or on a network. Only Node unit tests and a type check were run.

## Done
- Phase 1 (code only): AV1 is tried first, only when `shareAv1` is on and the graphics card reports a power-efficient AV1
  encoder. Default off. Screen share (`share.svelte.ts`) and Watch Together (`watch-stream.ts` via `hw-codec.ts`).
  `tuneVideo()` already matched AV1 (checked). Checkbox "Use AV1 when supported" in the Share dialog (desktop block).
- R7: `src/core/codec-ladder.ts`: codec order and the step-down controller. NOT yet wired to a live encoder.
- R13: `src/core/seats.ts`: seat limits, admission, hysteresis, wait queue, N_max. Simulated at N = 8, 32, 64, 256.
- R14: `src/core/swarm-transport.ts`: `SignalTransport` and the Mumble and call profiles. `MumbleTransport` is not built.
- R4: `src/core/swarm-setup.ts`: setup scheduler on the 15 + 4/s bucket, neighbor chooser, unreachable pairs.
- R1, R12: `src/core/swarm-frames.ts` (wire format, parsers, XOR parity) and `src/core/swarm-auth.ts` (signed manifests,
  piece check, replay window, piece buffer, strikes).
- R11: `src/core/swarm-caps.ts`: `{enc, swarm, v}` negotiation and path choice. Not yet sent by any client.
- R3: `withoutRelay()` (`src/core/ice-filter.ts`) and `rtcConfig({ relay: false })`.
- R10: `src/lib/relay-budget.ts`: eligibility, budget, shared uplink estimate. Settings `relayForOthers` and
  `relayMaxUploadKbps` are NOT added yet (they belong to the group-calls merge).
- `SHARE` types 10 to 13 (swarmOffer, swarmAnswer, swarmRoster, swarmReport). Nothing sends them yet.

## Round 2 done (off by default, `Libertad.swarm=off` kill switch)
- Phase 2: `src/lib/frame-hub.ts` (one encoder, L1T3), `swarm-decoder.ts`.
- Phase 3: `swarm-host.ts`, `swarm-viewer.ts`, `swarm-roster.ts`, `swarm.ts` (node), integration in `share.svelte.ts`,
  consent notice (private `hello` roster), session kind (`call-media.svelte.ts` sets `'call'`), seat limits replace both
  `MAX_VIEWERS`, settings and UI.

## Not done
- Phase 0 baseline numbers and Phase 1 "AV1 smaller at equal quality" (needs the app and real screens).
- E2E with 2 to 3 Electron instances; real NAT traversal; real Murmur rate limits under load.
- Audio for non-seed swarm viewers (v1 limitation). Phase 4 Watch Together on the swarm. Group calls (spec not provided).

## [VERIFY] results (Chromium 158 headless, localhost)
- Ed25519 WebCrypto: works. AV1, H.264, VP9 `L1T3` encode: supported; `forceScreenContentTools` accepted for AV1.
- Real FrameHub -> SwarmNode -> SwarmDecoder: 0 dependency breaks, byte-exact, AV1 and H.264.
- Over real RTCDataChannels with a relay hop (sharer -> A -> B, unreliable channels): 128 AV1 and 176 H.264 frames
  delivered byte-exact to both, 0 bad pieces. Runtime bitrate change forced one extra keyframe.
- Not checked: Electron 44 itself, Murmur multi-receiver counting, AV1 `decFps` reading 0 in one probe (picture decoded;
  probably measurement timing).

## Deviations and findings
- Replay rule (R1): manifests are accepted out of order inside a 256-frame window, with duplicates and older ones
  rejected, because pieces reach a viewer through different neighbors. Strictly increasing arrival would reject honest ones.
- R4 acceptance: 16 viewers joining within 2 s settle in about 2.3 s in the model, because each viewer has its own
  signaling bucket. One sender doing all 32 links alone would need over 15 s (tested). This is why the sharer sends one
  roster message and viewers choose neighbors themselves.
- R13 simulation uses a sharer uplink of 100 Mbit, a 4 Mbit stream, and an uplink mix of 30% 1, 40% 6, 30% 30 Mbit. It is a
  model of the capacity formula, not a measurement of any network.
- `CLAUDE.md`, `server/turn.ts` and the group-calls spec were not in the archive. Rules were taken from the hand-off.
- The tree already has 17 type errors and 25 warnings, and 3 failing tests (themes, torrent-core, one more), before
  these changes. Nothing was added to them. "0 errors, 0 warnings" is not reachable until those are fixed.

## [OWNER] decisions taken as defaults
- `shareAv1` default off. Latency target 300 ms. Swarm off by default (nothing enables it yet).
- eta 0.7, phi 0.8, rho 1.25, parity 1/8, `shareMaxViewers` default 64 (setting not added yet), `relayMaxUploadKbps` 4000.

## Update: defaults changed by owner request
`shareSwarm` and `shareAv1` now default to true, `shareMaxViewers` to 16. Share dialog toggles are stacked in one column. The kill switch `Libertad.swarm=off` still works.

## Update: follow the host's bitrate
The roster now carries `rate` (the sharer's bitrate, kbit/s). Setting `swarmMatchHost` (default on, checkbox in the viewer notice and in Settings): a forwarding viewer passes on up to 1.5x that rate, if the device is eligible (relayForOthers, not metered, battery). Off: the old `relayMaxUploadKbps` rule. Also fixes a placeholder: the forward budget used a fixed 4000 kbit/s stream rate before.
Seeds the host cannot reach are demoted to ordinary members; stats rows show who feeds a viewer.

## Update: sound through the swarm
Sound is Opus (WebCodecs AudioEncoder), packed 5 x 20 ms per frame (core/swarm-audio-pack.ts), signed and forwarded like video frames with FLAG_AUDIO. Audio frames share the frame numbering (hub.alloc), skip the picture sequencer, and are excluded from the keyframe catch-up. Seeds no longer get an audio track on their connection. Verified in headless Chromium: 50 packs host -> A -> B over real data channels, 250 packets decoded at both, 0 late. Not done: lining sound up with the picture (no lip-sync correction), sound for Watch Together.

## Update: sound and picture sync (swarm)
Picture and sound are now stamped on one clock at the sharer, and a viewer holds the faster one back (`src/core/swarm-sync.ts`, unit tested). Sound packs are 60 ms instead of 100 ms. The overlay row "Sound and picture" shows the measured difference. Not measured on real hardware: the output delay of the sound device. Owner knob: `localStorage Libertad.syncTrim` (ms, positive holds the picture longer). The direct WebRTC path syncs by itself; the Android raw path is unchanged.

## Update: Phase 4, Watch Together "Stream from host" on the swarm
Same swarm as a shared screen, fed from the host player's captured picture and sound (`src/core/watch-stream.ts`). New `WATCH` types 40 to 44 (swarmWatch, swarmRoster, swarmReport, swarmOffer, swarmAnswer). Viewer asks with its decode caps; the host answers with the private hello (notice), the roster, or `{swarm:0}` (then direct). A seed makes its own data-channel link to the host (viewer-initiated, like the ordinary stream). Everything falls back to today's direct stream: capped viewer, "Watch directly", old host (8 s silence), no decoder, no picture in time. Same settings and notice as a screen (`shareSwarm`, `shareMaxViewers`, `shareAv1`; the notice moved to `src/lib/swarm-notice.ts`). The "Stream from host" tab shows the same three controls. A paused film repeats its last picture once a second (frame-hub), so late joiners get a keyframe and viewers do not read the quiet as a stopped picture. Sound goes through the swarm and uses the sync from the previous update.
Not run in the app. Inherited: the sharer's uplink estimate comes from viewer connections with media, so with only seed links nobody beyond the seeds is admitted until one direct viewer exists.
