# Libertad for Android: Mumble backend

The Android app is the same Svelte page in a **Capacitor** WebView, plus a Node backend running inside **nodejs-mobile**
(started by the `capacitor-nodejs` plugin). This folder is the first part: Mumble server support, Torrent Together, and **Friends with calls over HyperDHT**.

```
page (Capacitor WebView)                      backend (nodejs-mobile, Node 18)
src/core/client.ts  (Mumble protocol)         mobile/nodejs/src/main.ts
src/lib/native-android.ts  ── JSON channel ── connections.ts  → electron/tls-transport.ts, udp-voice.ts, ocb2.ts
                                              identities.ts   → electron/identity-store.ts
                                              (also certs.ts, publist.ts: pings, public list)
```

The backend reuses the desktop modules in `electron/` as they are (they only use Node), so a fix there reaches both apps.
Nothing from Electron is involved.

## Files

| File | What |
|---|---|
| `capacitor.config.ts` | Capacitor + capacitor-nodejs settings (`webDir: dist-android`, `nodeDir: nodejs`) |
| `mobile/nodejs/src/*` | the backend: channel, connections (TLS + UDP voice), identities, calls |
| `mobile/shared/protocol.ts` | message names/types shared by page and backend |
| `mobile/scripts/build-node.mjs` | esbuild bundle → `dist-android/nodejs/index.js` (target node18) |
| `mobile/test/backend.test.ts` | end-to-end test against a mock Mumble server |
| `src/lib/native-android.ts` | page side: `PlatformApi` + `Transport` backed by the backend |
| `src/lib/android-service.ts` | page side of the foreground service (start while connected, stop after) |
| `mobile/android/templates/*.java` | `LibertadForegroundService` + `LibertadServicePlugin` (Capacitor plugin) |
| `src/lib/android-capture.ts` | `getDisplayMedia` for Android: native screen encoder in, canvas video track out |
| `mobile/android/templates/LibertadCapture*.java` | MediaProjection + MediaCodec service and its Capacitor plugin |
| `src/lib/raw-video.ts`, `src/lib/raw-frames.ts` | screen share as the phone's own H.264 over a data channel (below) |
| `src/lib/android-pip.ts` | picture-in-picture, page side: which picture is on screen, and the app reduced to just it in the small window |
| `mobile/android/templates/LibertadPipPlugin.java` | picture-in-picture, native side (the activity enters the small window) |
| `mobile/android/apply.mjs` | adds them to `android/`: classes, manifest, `MainActivity` (safe to re-run) |

## Setup

The zip already contains the edited `package.json` (Capacitor dependencies and the scripts below) and the edited
`src/lib/native.ts` (the hook-up). Unzip it over the project root, then:

```sh
npm install                 # also downloads the plugin tarball into node_modules/capacitor-nodejs; nothing to place by hand
npx cap add android         # once: makes android/
npm run build:android       # page + Node backend + native files into android/, then Gradle: release/Libertad-<version>-android.apk
npx cap run android         # optional: install and run on a phone or emulator (or `npx cap open android` for Android Studio)
```

`build:android` needs **JDK 21** in `JAVA_HOME` and stops with a message if the shell uses another Java. `npm run android:prepare`
does only the first part (no Gradle).

`capacitor-nodejs` is NOT the npm package of that name (an unrelated old one). It is a GitHub release, referenced in
`package.json` by this link, which npm downloads on `npm install`:
https://github.com/hampoelz/capacitor-nodejs/releases/download/v1.0.0-beta.10/capacitor-nodejs.tgz
(source and docs: https://github.com/hampoelz/Capacitor-NodeJS). `npx cap sync` links it into `android/` by itself.
Node's own `require('bridge')` is provided by the runtime inside the app, so there is nothing to install for it.

Scripts added: `build:android` (everything, ends with the APK), `android:prepare` (everything except Gradle), `android:setup` (only the service step), `test:mobile`, `check:mobile`.

## The hook-up (already done in `src/lib/native.ts`; for reference)

```ts
// 1. with the other imports
import { androidPlatform, androidTransport } from './native-android.ts';

// 2. in interface PlatformApi, next to pingServer
publicServers(url: string): Promise<PublicServer[]>;

// 3.
export const native: PlatformApi | null = desktop ?? androidPlatform();

// 4. in openTransport
return desktop ? new ElectronTransport(desktop, host, port, identityId) : androidTransport(host, port, identityId);
```

`desktop` stays `null` on Android, exactly as in a browser, so every desktop-only feature stays off. Connecting,
identities, server pings and `UserInfoDialog` go through `native`/`openTransport` and now work.

## Rooms interface by default on Android

The app has two interfaces (Settings → Appearance): Standard, and Rooms, which shows one screen at a time and was made for
phones. `settings.svelte.ts` starts the interface as Rooms when `isAndroid()` (`src/lib/platform.ts`, true only inside the
Capacitor Android app) and as Standard everywhere else. It is only a default: a choice the user makes is saved and wins,
and desktop is unchanged.

## Optional: "Browse public servers" on Android

`Home.svelte` and `ServerRail.svelte`: import `native` too (`import { desktop, native } from '../lib/native.ts'`) and change the
Browse button's `{#if desktop}` to `{#if native}`. `PublicServers.svelte`: `import { desktop as native, ...` → `import { native, ...`.

## Background connection (foreground service)

Android freezes a backgrounded app within minutes, which stops Node and drops the server. While at least one Mumble
server is connected, `native-android.ts` starts `LibertadForegroundService`, and stops it when the last one closes
(nothing to wire in the UI). It also updates the notification ("Connected to host" / "Connected to 2 servers").

- **Type:** `microphone` when RECORD_AUDIO is granted (the microphone keeps working in the background), otherwise `specialUse`
  (listening only). The first connection asks for the microphone, then for notifications on Android 13+. Denying either
  still connects.
- **Holds** a partial wake lock and a Wi-Fi lock for the keepalives and voice, and puts audio in communication mode
  (loudspeaker by default; a headset or Bluetooth device in use is never overridden). `setAndroidSpeakerphone(on)` from
  `native-android.ts` switches loudspeaker/earpiece; no button uses it yet.
- **Swiping the app away** keeps the service when "Keep the app online for friend discovery in the background" is on (and stops it otherwise). If the phone ends the process anyway, an alarm (`LibertadWatchdog`) and `START_STICKY` start the service again.
- **Opening the app while the service runs** used to crash it: nodejs-mobile starts Node once per process and a new Activity started it again. `apply.mjs` patches two files of `capacitor-nodejs` (`mobile/android/patches/`) so a new Activity joins the running Node, and the app hides with `moveTaskToBack` instead of finishing.
- **Google Play:** `specialUse` needs a declaration in the Play Console (the manifest carries the subtype text). Sideloaded
  builds are unaffected.
- The notification icon is a system one; add a monochrome `res/drawable/ic_stat_libertad` and use it in
  `LibertadForegroundService.buildNotification`.

`apply.mjs` takes the package from `android/app/build.gradle`'s `namespace`, so it follows the appId. It refuses to
rewrite a `MainActivity.java` you have changed; add `registerPlugin(LibertadServicePlugin.class);` before `super.onCreate(...)` yourself then.

## App icon

`mobile/android/icons/` holds the launcher icons (old, round, adaptive foreground, background colour), drawn from the same 32x32
pixel art as `scripts/make-icon.py` (as it is set, black and white). `apply.mjs` copies them over Capacitor's default icon on every
`npm run build:android`. To change the icon, change the PNGs there; to redo them from a changed `make-icon.py`, regenerate the
icon and scale it to 48/72/96/144/192 px (`ic_launcher`, `ic_launcher_round`) and 108/162/216/324/432 px (`ic_launcher_foreground`,
the art at 70% on the background colour).

## Settings → System on Android

`src/ui/AndroidSystem.svelte` (shown by `SettingsDialog.svelte` on Android only; the desktop System tab is unchanged): loudspeaker /
earpiece switch (kept on the phone, applied at once while connected), shortcuts to Android's battery, notification and app
permission pages (`LibertadServicePlugin.openSettings`), and "connect on start".

## Screen sharing, watching, camera

- **Watching** a share and **the camera** need no native code: they are plain WebRTC and `getUserMedia` in the WebView.
  Capacitor's WebView client asks for the CAMERA/RECORD_AUDIO runtime permission by itself; `apply.mjs` adds `CAMERA` to the
  manifest (the camera is optional for installing the app). Setup messages still travel as Mumble plugin data (a 1.4+ server),
  the picture goes peer to peer; none of it uses the Node backend, HyperDHT or friends.
- **Sharing the screen** is the one missing browser feature (the WebView has no `getDisplayMedia`). `src/lib/android-capture.ts`
  installs one on Android: `LibertadCapturePlugin` shows the system "start recording?" dialog, `LibertadCaptureService`
  (foreground service type `mediaProjection`) encodes the screen with MediaCodec to H.264, frames arrive as base64 events, are
  decoded with WebCodecs into a canvas, and `canvas.captureStream()` is returned. `share.svelte.ts` and `ShareDialog.svelte`
  are unchanged and treat it like a desktop capture. Stopping from the notification or the system ends the track.
- Wished size/frame rate from the dialog are honoured (never enlarged, 16-px aligned); 3 Mbit/s into the encoder, and the page
  re-encodes for WebRTC, so expect warm phones on long shares.
- **Sound of the phone** (Android 10+): `AudioPlaybackCapture` of media/game audio, 48 kHz stereo PCM in 20 ms events, played by an
  AudioWorklet into the stream's audio track. Needs RECORD_AUDIO (asked when sharing with sound); without it, or on Android 9,
  the share has no sound. Libertad's own audio is excluded (a watched share is not sent back) and apps that opt out of
  capture stay silent. Mumble voice is not captured.
- **Rotation:** the service builds a new encoder for the new shape and swaps it into the virtual display; its keyframe carries a
  new SPS and the page's decoder is configured again. The viewers' picture changes size.
- **Camera in the background:** `src/lib/android-camera.ts` wraps `getUserMedia`; while a camera track is live it tells
  `LibertadServicePlugin.setCamera`, which adds service type `camera` to the connection service (Android 11+ requires it).
  Needs a connected server (the service) and the app visible when the camera starts. Whether the WebView then keeps delivering
  frames with the screen off or another app in front is up to Chromium and must be tried on a phone.
- Tested here: the page side in real Chromium with a fake encoder (picture, sound, rotation, stop, native stop, refusal, one capture at a time, camera keeper).
  **Not tested: the Java and the H.264 path on a real phone.**

## Torrent Together (libVLC in the app, external player as fallback)

Same feature as on the desktop: someone starts a torrent in the channel, the others join it, and everyone watches the same file.

- **Download:** the desktop's own engine (`electron/torrent-core.ts`, unchanged) runs in the Node backend (`mobile/nodejs/src/torrent.ts`). It serves the file on `http://127.0.0.1:<port>/<token>/...` with range requests, so seeking works while it downloads. The calls have the desktop's names (`torrent.inspect`, `play`, `stats`, `subtitles`, `findEpisodes`, `searchTitles`, `searchTorrents`), so the share dialog, search and episode queue are the same code on both apps (`torrentApi` in `src/lib/native.ts`).
- **Playing:** the page does not use its own `<video>` here. `LibertadPlayerPlugin` opens that address in the phone's video player (VLC, MX Player, mpv, Just Player ...), which decodes everything the desktop's ffmpeg does (HEVC, AV1, DTS, AC3, any container) and shows the subtitle tracks inside the file. No transcoder is built for the phone. Online subtitles (OpenSubtitles etc.) are served to the player as a local `.srt`; VLC and MX Player take it at start.
- **The player (default, in the app):** libVLC (`org.videolan.android:libvlc-all`, added to `android/app/build.gradle` by `apply.mjs`) in `LibertadVlcPlugin.java`. Its picture is a native view laid over the WebView at the rectangle of the `.stage` slot in `TorrentExternal.svelte` (`followRect` keeps it there while scrolling and hides it under dialogs). `NativeVideo` in `src/lib/android-vlc.ts` looks like a `<video>` to `watch-together.svelte.ts` (play, pause, seek, speed, events), so the desktop's sync code drives it unchanged: play, pause, resume and seeking are shared both ways. The page draws the controls (play/pause, ±10 s, slider, full screen, Next); the Audio and Subtitles menus list the tracks inside the file plus the online subtitles, which are loaded into the player.
- **Fallback (like Stremio):** "Use another player" opens the file in VLC, MX Player, mpv ... at the party's position. Pausing or seeking *inside* it is not seen by the page, so it is not shared. It is also used automatically when the build has no libVLC plugin.
- **APK size:** libvlc-all carries every processor type (about +100 MB). To keep one, set `ndk { abiFilters 'arm64-v8a' }` under `defaultConfig` in `android/app/build.gradle`.
- **Build:** `webtorrent-node18` (a devDependency, `npm:webtorrent@^2.8.5`) is bundled into the backend, because the desktop's WebTorrent 3 needs Node 22 and nodejs-mobile is Node 18. `package.json` pins `uint8-util` to 2.2.5 for that package only (2.3 breaks WebTorrent 2.8). The native WebRTC addon and uTP are left out (`webrtc-stub.ts`): ws/wss trackers and WebRTC peers are not used on the phone; udp/http trackers and the DHT are.
- **Test:** `MOBILE_TEST_NODE=/path/to/node18 npm run test:mobile` runs `mobile/test/torrent.test.ts`: the real backend bundle on Node 18, a local tracker and seeder, and range reads of the served file.
- **Not tested on a device:** both Java plugins (compiled only against stubs), the libVLC version/API (`LIBVLC` in `apply.mjs`; change it if Gradle can't resolve 3.7.6), seek confirmation timing, the native view's position under system bars, DNS and UDP behaviour of the DHT inside nodejs-mobile, and each player's handling of the extras. External players that target Android 9+ may refuse cleartext `http://127.0.0.1` (Stremio has the same limit); VLC and MX Player accept it.

## Tests

`npm run test:mobile` bundles the backend, runs it as a child process and drives it with the real page-side code over IPC
(standing in for the plugin's JSON channel) against a mock TLS + OCB2-UDP server. Covers TLS and certificates, a 200 KB
echo, encrypted UDP ping and voice both ways, server ping, identities (create, back up, restore, rename, remove), public
list parsing, refused connections and page reload. It passes with the backend on Node 22 and on Node 18.20.8.
`MOBILE_TEST_NODE=/path/to/node` picks the Node the backend runs on.

## Not done yet / known risks

- **The Android Java was not compiled or run here.** There is no Android SDK in my environment. `apply.mjs` is tested on a
  real `cap add android` template (idempotent, valid manifest) and the Capacitor calls are checked against the plugin's source,
  but the first Gradle build is its first compile. Needs a real phone: background survival with the screen off, Doze, the
  permission prompts, loudspeaker/headset routing, and microphone capture in the WebView (`getUserMedia`).
- **The plugin is on its way out.** `hampoelz/Capacitor-NodeJS` says it is no longer recommended for new projects and is stuck
  on Node 18.20. Only `channel.ts` (`require('bridge')`) and `capacitorBridge()` in `native-android.ts` know about it, so
  replacing it with nodejs-mobile wired up by your own small Capacitor plugin changes those two spots.
- **JSON bridge.** Bytes cross as base64 in JSON. Voice is ~50 small packets/s each way, fine in principle, but measure on a
  real phone. If it is too heavy, swap the bridge for a WebSocket on 127.0.0.1 (binary frames); `Bridge` is the only seam.
- **Public list.** Mumble's list CDN refuses non-browser TLS clients (HTTP 501 for Node). The backend sends browser headers,
  which is untested against the real server. If it still 501s, fetch the list in the page with Capacitor's native HTTP.
- **Identity backup** is written to `Documents/Libertad/` with `@capacitor/filesystem`; check it on a real device (Android 11+
  storage rules). The Share sheet is the fallback.
- **Voice in the page.** Microphone permission, audio routing and Opus in the WebView are the page's job and are not touched
  here. `getDisplayMedia` does not exist in Android WebView; see Screen sharing below.
- Friends and calls (HyperDHT/WebRTC) and file sharing are not part of this backend yet. Torrent Together is (see above).
- `data dir`: the backend uses the folder `getDataPath()` returns, plus `libertad/`, for `identities.json` (mode 600).

## Background service: stay online for friends with the app closed

Settings, System has two checkboxes above "Connect to the last channel on app startup":

- **Keep the app online for friend discovery in the background** (off until chosen). Turning it on also goes online and turns on
  "Go online when the app starts". The foreground service (`LibertadForegroundService`) is what stays; being online no longer keeps
  it alive on its own without this choice.
- **Show a notification while online in the background** (on until chosen, needs the first). Off: Android still requires a
  notification for a foreground service, so it moves to a minimal channel (`libertad_background`: no status bar icon, silent,
  hidden on the lock screen). A server connection or a call always shows the normal one. The person can also dismiss it on Android 13+.

How it works:

| Part | File |
|---|---|
| Two choices, kept on the phone and copied to native `SharedPreferences` (the boot receiver reads them with no page) | `src/lib/android-service.ts` (`backgroundPref`), `LibertadBackgroundPrefs.java` |
| Boot / app update: starts only the service | `LibertadBootReceiver.java` |
| Closes the app 15 s after it is left, when only friend discovery runs (no server, no call). Counted natively; picture-in-picture does not count as left | `LibertadServicePlugin.java` (`setBackground`, `handleOnStop`), `src/lib/android-background.ts` |
| Incoming call with the app closed: backend POSTs to the service on 127.0.0.1 (secret in a header), the service raises a full-screen "Incoming call" notification that opens the answer / decline screen | `mobile/nodejs/src/ring.ts`, `LibertadRingServer.java`, `LibertadForegroundService.java` |
| Autostart page of makers that have one | `openSettings({ what: 'autostart' })` |

- The ring address reaches the backend through `native.link` (the page learns it when it starts the service), so no other app can fake a call.
- The app is shown over the lock screen only for the visit a call started, and `handleOnStop` takes that back.
- **Boot:** friend discovery runs in the Node backend, which starts together with the app's Activity. After a boot the service
  therefore tries to open the app once (the page goes online, then the app closes itself after 4 s). Android often refuses to open
  an Activity from the background; then the notification says "Tap to go online for friends".
- **Not tested on a device:** the Java (not compiled here), that the Node backend keeps running after the Activity is finished and
  is found again by the next one, the boot launch on each Android version, and full-screen intents on Android 14+ (the person may need
  to allow "Full-screen notifications" in the app's notification settings; without it the call shows as a heads-up).
- Tests: `mobile/test/background.test.ts` (ring notifier against a local listener, the two choices, quiet notification rule).

## Picture-in-picture (the pop-out button, and leaving the app)

A WebView can not give a `<video>` a window of its own (no `requestPictureInPicture`, no `window.open`), so on Android it is the
whole activity that becomes Android's small window that stays on top of everything. The page then hides everything but the
picture, which fills that window; coming back to the big window puts the page back as it was.

- **The button** (pop-out icon on a screen share, a camera, or watch together: YouTube, a streamed file) enters it at once.
- **Leaving the app** (home, recents) while a picture is *playing* enters it by itself: Android 12+ from the params
  (`setAutoEnterEnabled`), older phones from `MainActivity.onUserLeaveHint`. A paused picture does not go along.
- **Pictures:** screens and cameras of a server's voice channel (`VoiceStage`), friend calls (`CallStage`), watch together. With
  several, full screen wins, then watch together, then the first that plays.
- **The small window** has the system's own buttons (back to the app, close). The picture's controls are not in it. It
  closes by itself when the picture ends.
- **Setup:** `npm run build:android` runs `apply.mjs`, which copies `LibertadPipPlugin`, registers it, adds
  `android:supportsPictureInPicture="true"` (and the `configChanges` it needs) to the activity, and adds `onUserLeaveHint` and
  `onPictureInPictureModeChanged` to `MainActivity` (which must not have its own). Safe to re-run.
- **Permission:** Android has no pop-up for "Picture-in-picture" (unlike the camera); it is a switch on its own settings page,
  and some makers (Xiaomi, Realme, ...) leave it off for every app. Pressing the button with it off shows a dialog of the app
  ("Allow picture-in-picture", Open the page / Not now), opens that page for Libertad, and when the person comes back with
  it on, the small window opens by itself. Leaving the app does not ask (it cannot: the app is going), so allow it once
  with the button.
- **If it still does not open,** the message at the top of the stage says why, in Android's own words (the plugin returns the
  reason). "Not in this build" means the native part is old: `npm run build:android`, then `npx cap run android`. Logcat tag: `LibertadPip`.
- `src/lib/android-pip.ts` restyles the picture (`position: fixed` over the window, `html.libertad-pip`) rather than moving it:
  a `<video>` or an iframe that is moved in the page can stop or reload.

### Plugin handles must not be "thenable"

`registerPlugin()` returns a Proxy that answers to every property name, `then` included. A Promise (or `async` function) that
resolves with that Proxy therefore hangs for ever. Always get a plugin through `loadPlugin()` in `src/lib/capacitor-plugin.ts`,
which wraps it, and give native calls from buttons a `withTimeout()`.

### Full screen on Android

`LibertadServicePlugin.setImmersive` hides the bars, draws over the notch / camera hole, and takes away the padding that
Capacitor's SystemBars plugin and AppCompat keep around the page (they pad by the display cutout even when the bars are hidden).
If a phone still shows a bar or leaves a strip, it falls back to the older window flags. Settings, System, "Test full screen"
reports what happened, including how far the page starts from the corner of the screen.


## Friends and calls (HyperDHT)

The **Friends** tab (where People was; the server's people list is its second segment, "On server") is the desktop Friends window
for a phone: go online, add a friend by code, accept requests, call, view a friend's card. A call opens `src/ui2/CallScreen.svelte`
(ringing, mute, deafen, screen/camera share, Watch Together, messages, and a fold-to-bar button so the app stays usable).

```
page: src/lib/p2p.svelte.ts (same store as desktop) ── p2pApi ──► native-android.ts createP2pApi
                                                                  │ JSON channel (CH.p2p events, p2p.* calls, p2pAudio/p2pMute casts)
backend: mobile/nodejs/src/p2p.ts ── electron/p2p-core.ts (shared with desktop) ── hyperdht
```

- Same rules as desktop: answering a call (or a call becoming active) leaves every server; connecting to a server ends an active call.
- Share, camera and Watch Together in a call reuse `lib/call-media.svelte.ts`; their setup messages ride the call's connection.
- `hyperdht`, `sodium-native` and `udx-native` cannot be bundled. `build-node.mjs` copies them (and their dependencies) into
  `dist-android/nodejs/node_modules`, keeping only the `android-*` prebuilds (about 18 MB before compression).
- The Android prebuilds are linked to `libnode.so` at build time (`patchelf --add-needed`), because nodejs-mobile loads Node privately and an addon would otherwise fail with `cannot locate symbol napi_...`. The build needs `patchelf` (`pip install patchelf`).
- The foreground service now also runs while you are online for friends, while a call rings, and during a call.
- Profile pictures follow the same limit as on desktop (Settings, largest picture to fetch); they cross the channel to the backend in 192 KB pieces.
- Tests: `node --test mobile/test/p2p.test.ts` (two phone backends on a local DHT, through the real page code; also loads the built bundle).

**Not verified on a device**: loading the `.node` addons inside nodejs-mobile / capacitor-nodejs, and microphone behaviour during
a call in the background. There is no heads-up/full-screen incoming-call notification yet (only the service notification text).


## Screen share: the phone's H.264 sent as it is

A video track made from the capture would be decoded, drawn on a canvas and encoded again by the WebView, which a phone
cannot do at 1440p60. When the viewer can decode H.264 with WebCodecs (desktop and Android viewers both can), the encoder's
frames go to it unchanged over a WebRTC data channel (`raw-video.ts`, wire format in `raw-frames.ts`); the viewer decodes
them and shows the picture as a video track, so the rest of the app does not know the difference. The sound is still an
ordinary audio track in the same connection.

- **Negotiation:** a viewer that can decode sends `{"raw":1}` with its `watch` request; the sender (only an Android screen
  share has raw frames) answers with an offer that has a data channel instead of a video section. Older clients send a bare
  `watch` and get the video track as before.
- **Fallback:** a viewer that cannot decode, one that set its own fps/height cap (a capped picture needs scaling, which only
  the video track can do), and one whose decoder fails or sees no picture for 15 s are all served the video track. The viewer
  asks for it by sending `watch` without the flag; setting or removing a cap switches the stream by itself.
- **Adaptation (what WebRTC's video machinery would have done):** the channel is ordered but unreliable (`maxRetransmits: 0`).
  The sender watches how much is waiting in the channel and what the viewer reports lost, lowers the encoder's bitrate quickly
  and raises it slowly (never above the Share dialog's bitrate), drops frames it cannot send in time, and has the encoder make
  a keyframe when a viewer joins or loses a frame (`keyFrame` / `setBitrate` on the `LibertadCapture` plugin).
- **Preview:** the canvas the page decodes for the person's own preview is drawn at a few frames a second while nobody
  needs it at full rate.
- **Statistics:** the "stats for nerds" overlay shows this stream's picture, bitrate, waiting data and lost frames.
- **Tests:** `test/raw-frames.test.ts` (format, loss), `mobile/test/raw-video.test.ts` (sender logic with a fake channel),
  `mobile/test/raw-video.e2e.test.ts` (a phone, a data channel and a viewer in one Chromium, with frames dropped on the way).
