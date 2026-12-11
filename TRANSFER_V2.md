# File transfer v2 for Libertad

Drop `src/core/*.ts` and `test/*.ts` into the repo. Nothing existing was modified. `node --test test/fetch-plan.test.ts test/resume-journal.test.ts` runs 30 tests.

## What the current code does (read from `files.svelte.ts`, `file-transfer.ts`, `file-p2p.ts`)

| Problem | Where |
|---|---|
| Missing pieces are dealt out once in equal contiguous slices, so the slowest source decides the finish time | `assign()` + `split()` |
| A silent source is noticed only when nobody delivers for 45 s (`lastAt` is global, other sources reset it) | `watch()` |
| No pause. Three stalls call `fail()`, which calls `discard()` and **deletes the partial file** | `watch()`, `fail()` |
| No resume after restart: the `have` map and piece digests are memory only | `Download` |
| One bad piece is found only after the whole file, via the root hash, and cannot be blamed on a source | `finishDisk()` |
| `FILE.want` replaces the whole set, so a request written before a piece is seen arriving asks for it again | protocol |

## What is built

- **`fetch-plan.ts`**: `FetchPlan` (short leases sized to each source's measured speed; an idle source takes the tail of the slowest in proportion to speed, like Prism; end-game hedging with a budget; per-source stall detection with probation and strikes; `pause`/`resume`; `markHave`/`markMissing`). It emits the existing `FILE.want` ranges, so **no wire change**.
  - `SentLog`: the sender leaves out pieces it already sent on the same connection. This removes the repeat-request race above.
  - `LaneGovernor`: ramps parallel connections 1, 2, 4, 8, 16, 32 only while total speed rises by at least 12% per step, falls back when it doesn't, and re-probes after a calm period.
- **`resume-journal.ts`**: append-only journal beside the data file (`piece k, SHA-256`, CRC per record). Records are appended only after the data file is synced, so a crash can never leave the journal naming a piece that isn't on disk. Also `pickChecks`/`verifyPieces` for spot-checking on resume, and `acceptHashList` to verify a piece-digest list against the existing `h` (so per-piece checking needs no format change).

## Measured (simulation, 250 MB, 256 KB pieces)

The simulation models the current strategy as I read it (equal slices, 45 s stall rule). It is a model, not a network test.

| Scenario | Current-style | FetchPlan | Ideal |
|---|---|---|---|
| 4 sources 10 / 3 / 1 / 0.5 MB/s | 125.1 s | 17.7 s (0.3 MB repeated) | 17.2 s |
| 4 equal sources, 4 MB/s each | 15.7 s | 16.1 s | 15.6 s |
| 3 sources, one goes silent at 10 s | 202.2 s | 20.3 s | |
| 2 MB/s source, 8 MB/s source joins at 20 s | 125 s alone | 41.2 s | |
| 200 ms control delay, without `SentLog` | 244 pieces repeated, 22.5 s | | |
| 200 ms control delay, with `SentLog` | 1 piece repeated, 18.2 s | | |

With equal sources it is about 2.5% slower (lease top-ups). The crash model (150 seeds, random subsets of unsynced writes surviving, torn records) never produced a journal that named bad data. A control run with the order deliberately broken did, in over half the runs.

## Integration (not done; needs the app running)

1. `files.svelte.ts`: replace `Source.pieces`, `assign()`, `split()` and the stall logic with a `FetchPlan` per download. On `FILE.have` call `addSource`; in `ingest()` call `onPiece`; run `tick(now)` from the existing 2 s timer; after every call send `plan.drain()` as `FILE.want`. Replace "stall → `fail()`" with a **paused** state that keeps the partial file; only the user's Cancel deletes it.
2. Sender: filter `rt.sender.want()` through `SentLog` for direct connections, and record in `deliver` when `p2p.send()` returns true. Give each `Conn` in `file-p2p.ts` an id and call `forget(id)` in `shut()`. Do not use it for pieces that go through the Mumble server.
3. Check that `signal()` sends `FILE.want` over the open direct channel (`sendControl`) when there is one. Leases change every few seconds and must not ride Mumble's roughly one message a second.
4. Resume: the disk sink (Electron main, `filestore.ts`, which I did not read) writes the journal next to the data file, calls `Journal.flush()` every 2 to 3 s, and on start runs `open` then `pickChecks` then `verifyPieces`, calling `markMissing` for anything that fails.
5. Per-piece hashes: add a request for the digest list from any source, check it with `acceptHashList`, then verify each piece on arrival and call `plan.ban()` on a bad source.

## About "32 instances"

Prism's 32 connections go to one server that limits each connection. Here the sources are peers, and extra connections help only when something *per connection* is the limit (long path, per-flow shaping). They do nothing when the limit is the sender's upload or your download. Also, several data channels in one `RTCPeerConnection` share one SCTP association and one congestion window, so I would not expect 32 channels there to behave like 32 connections. Real parallelism is more `RTCPeerConnection`s, negotiated **in-band over the first channel** (`FRAME_CONTROL`) instead of through Mumble. `LaneGovernor` decides how many are worth having. I have not measured any of this on a real link; benchmark 1 / 4 / 8 / 16 / 32 between two real machines before choosing a default.

## Hole punching and firewalls

- **WebRTC ICE already hole-punches.** STUN gives each side its public address and both sides then send checks to each other at once. That is UDP hole punching. It fails for symmetric or carrier-grade NAT pairs.
- **HyperDHT is already in the app** (friends, calls) with its own punching, but file transfer does not use it. A second lane type over an ephemeral DHT key, exchanged through the existing Mumble signalling, would race ICE. The two fail in different cases. I believe HyperDHT copes with more NAT patterns, but I have not verified that. `dht-net.ts` mentions randomized NATs and aborted punches, which suggests the NAT type matters.
- **Race, don't sequence.** Start ICE and the DHT lane together, keep the first that opens, keep trying the others. Each lane is just a source for `FetchPlan`, so a faster lane that opens later takes over work automatically.
- **Hole punching does not help where UDP or the rendezvous servers are blocked.** That needs a TCP/TLS-shaped path: `turns:` on 443 (`parseTurn` already accepts it, and the Libertad relay can advertise extra URLs), your own STUN/bootstrap/relay lists (already in Settings), and volunteer relays reusing the "Relay for others" election from group calls. A relay peer must not be able to read or alter data. Pieces are hash-checked, and confidentiality needs end-to-end encryption on top, which does not exist for pieces today.
- **I cannot test against any real filtered network from here**, and filters differ and change. Keep lane types pluggable so a blocked one can be swapped without a protocol change, and expect to tune this empirically.
- Fallback stays as it is: pieces carried by the Mumble server, at roughly the 240 KB/s that message limits allow.

## Not verified

Existing `test/dht-net.test.ts` and `test/p2p.test.ts` could not run in my sandbox (they need `node_modules`: `ts-mls`, `node-forge`). I changed no existing file. The Svelte and Electron integration was not built or run.
