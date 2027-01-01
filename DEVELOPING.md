# Libertad developer guide

Libertad is a Svelte 5 + TypeScript app. It runs on the desktop with Electron and on Android with Capacitor plus a Node backend.

## Start

```
npm install
npm run dev      # app with hot reload; restarts Electron when main/preload change
npm run check    # type check
npm test         # unit tests
npm run build    # page to dist/, main and preload to dist-electron/
```

`package.json` lists the packaging, end-to-end and Android commands.

## Layout

| Folder | Contents | Rule |
|---|---|---|
| `src/core/` | protocols, wire formats, pure logic | no DOM, Electron or Node imports |
| `src/lib/` | app state and page-side logic | |
| `src/ui/` | Svelte components | |
| `src/ui2/` | the Rooms (phone-first) interface | |
| `src/workers/` | web workers | |
| `electron/` | desktop main process and `preload.ts` | |
| `mobile/` | Android backend, Java plugins, scripts | see `mobile/README.md` |
| `test/`, `test/e2e/` | unit and end-to-end tests | |

The page starts at `src/main.ts` → `src/App.svelte`. The desktop starts at `electron/main.ts`.

## Where each feature lives

| Feature | Start here |
|---|---|
| Mumble servers | `src/core/client.ts`, `src/lib/session.svelte.ts` |
| Polls, in saved groups and server chats | `src/ui/PollCard.svelte`, `PollDialog.svelte`, `AttachMenu.svelte`; counting in `src/core/group-wire.ts`; server side `src/core/server-poll.ts`, `src/lib/text-channels.ts`; `test/group-polls*.test.ts`, `test/server-poll.test.ts`, `test/e2e/polls.e2e.ts` |
| Voice | `src/lib/audio/voice.svelte.ts` (automatic gain control: `auto-level.ts`) |
| Friends and calls | `electron/p2p-core.ts`, `src/lib/p2p.svelte.ts` |
| Tunnel for networks that block UDP | `electron/dht-tunnel.ts`, `scripts/tunnel.mjs`, `scripts/tunnel-worker/`, `scripts/tunnel-hub.mjs`, `scripts/tunnel-server.mjs`, `test/dht-tunnel.test.ts` |
| HyperDHT over TCP | `electron/dht-tcp.ts`, `scripts/tunnel-hub.mjs`, `scripts/tunnel-server.mjs`, `test/dht-tcp.test.ts` |
| Connecting without a server | `electron/dht-direct.ts`, `test/dht-direct.test.ts` |
| Saved groups | `electron/group-core.ts`, `group-hub.ts`, `src/lib/groups.svelte.ts` |
| A dropped link between group members (no flicker, downloads go on) | `linkLost` and `feed` in `electron/group-hub.ts`, `test/group-relink.test.ts` |
| One call per voice channel (calls started at once are merged) | `converge` in `electron/group-hub.ts`, `switchTo` in `electron/group-core.ts`, `test/group-merge-net.test.ts`, `test/group-reconnect-net.test.ts` |
| Call counter in saved groups | `src/ui/CallTimer.svelte`, `since` in `electron/group-core.ts` and `group-hub.ts`, `test/group-timer-net.test.ts` |
| Screen share and camera | `src/lib/share.svelte.ts`, `src/ui/ShareDialog.svelte` |
| Viewers pointing at a shared screen (Shift + right button) | `src/core/share-pointer.ts`, `src/lib/share-pointer.svelte.ts` (also the first-time dimmed hint, `libertad.pointHintSeen`), `electron/share-pointer.ts`, `src/lib/share-screen.ts` (finds the shared screen on Wayland), `test/share-pointer.test.ts`, `test/e2e/pointer.e2e.ts` |
| Viewer-to-viewer relaying (swarm) | `src/core/swarm.ts`, `src/lib/swarm-*.ts` (sound: see below), `test/swarm*.test.ts` |
| Watch Together | `src/lib/watch-together.svelte.ts` |
| YouTube Together: player, picture watch and its fixes | `src/ui/YouTubePlayer.svelte` (`checkPicture`), `electron/yt-quality.ts` (what the frame is doing), `electron/youtube-account.ts` (header listener, failed stream requests) |
| YouTube player seen as Chrome, codecs limited to H.264 (freeze, then black, a minute in) | `src/core/yt-compat.ts` (identity, client hints, codec filter, the script run in the frame), `electron/yt-compat.ts` (attaches to the frame through the debugging protocol), `test/yt-compat.test.ts`; controls in Settings > Developer > YouTube Together |
| Torrent Together | `electron/torrent-core.ts`, `src/lib/torrent-play.svelte.ts` |
| Draw Together | `src/ui/DrawPage.svelte`, `src/lib/draw-room.svelte.ts`, `draw-render.ts`, `src/core/draw-signal.ts`, `test/draw-signal.test.ts` |
| Files | `src/core/file-transfer.ts`, `src/lib/files.svelte.ts` |
| Soundboard | `src/lib/soundboard.svelte.ts`, `src/ui/Soundboard*.svelte` |
| Size limit of the downloaded YouTube music (delete oldest) | `src/core/yt-limit.ts`, `trim` in `electron/youtube-audio.ts` (`youtube-audio-limit.json` in the app data folder), `src/ui/AddOnsSettings.svelte`, `test/yt-limit.test.ts` |
| Soundboard YouTube download and its progress bar | `electron/youtube-audio.ts` (reads yt-dlp's `PROGRESS` lines, sends `youtube:audioProgress`), `fetchPct` in `src/lib/soundboard.svelte.ts`, `src/ui/SoundboardMenu.svelte` |
| Soundboard on a server (track under the person, own music volume) | `src/lib/server-board.svelte.ts`, `src/core/board-signal.ts`, `src/ui/ServerMusicRow.svelte` |
| Linked devices | `electron/devices-core.ts`, `src/lib/device-sync.ts` |
| Updates | `electron/updater.ts`, `src/lib/android-update.ts` |

## Sound in the swarm

A seed's connection has no audio track: picture and sound both travel as signed frames on the swarm's data channel.
`src/lib/swarm-audio.ts` encodes on the sharer and decodes on the viewer, `src/core/swarm-audio-pack.ts` is the pack format,
and `SoundBuffer` in `src/core/swarm-sync.ts` puts packs back in order and evens out jitter.

- Packs always say 48 kHz (Opus decodes at that whatever the capture runs at); surround is mixed to stereo.
- A track added to a `MediaStream` by script fires no `addtrack` event, so the viewer reports it (`onSound`) and
  `share.svelte.ts` renews `watches`; without that no audio player or volume control is made.
- Nothing plays? "Stats for nerds" on the sharer says whether sound is captured, silent or failing to encode (Sound under the
  swarm block); on the viewer whether packs arrive and decode.

## Settings screens

The window, its tabs and their order are in `src/ui/SettingsDialog.svelte`. Each component below is in `src/ui/`.

| Tab | Component | Sections |
|---|---|---|
| Quick Settings | `QuickSettings.svelte` | shortcuts to other settings (`items` list) |
| Voice, Input Engine | `VoiceSettings.svelte` | devices, transmit, processing, quality |
| Sounds | `SoundSettings.svelte` | notification sounds |
| Themes, Interface | `AppearanceSettings.svelte` | colors, background, presets, transparency |
| Shortcuts | `ShortcutSettings.svelte` | keyboard shortcuts |
| Networking | `NetworkingSettings.svelte` | screen sharing, relaying, firewall, chat and files, embeds |
| Groups | `GroupsSettings.svelte` | message history, writing, sharing history |
| System | `SettingsDialog.svelte`; `AndroidSystem.svelte` on Android | GPU, display, startup, updates |
| Developer | `DeveloperSettings.svelte`, `DeveloperMore.svelte` | logs, diagnostics, tests |
| Customization | `CustomizationSettings.svelte` | profile card, description |
| Identities | `IdentityList.svelte`, `DevicesSettings.svelte` | certificates, linked devices |
| Accounts | `AccountsSettings.svelte` | account sign-ins |
| Add-Ons | `AddOnsSettings.svelte` | torrent providers, YT-DLP, Draw Together, update source |

## Where settings are stored

| What | Defined in | Saved in |
|---|---|---|
| General settings | `Settings` and `defaults` in `src/lib/settings.svelte.ts` | `localStorage libertad.settings` |
| Voice | `VoiceSettings` and `defaults` in `src/lib/audio/voice.svelte.ts` | `libertad.voice` |
| Notification sounds | `src/lib/audio/sounds.svelte.ts` | `libertad.sounds` |
| Saved servers, pins, nicknames | `SettingsStore` in `settings.svelte.ts` | `libertad.servers`, `.pins`, `.nicknames` |
| Desktop startup options | `system:*` handlers in `electron/main.ts` | `system.json` in the app data folder |
| YouTube player identity and codecs | `parseCompat` in `src/core/yt-compat.ts`, `yt:setCompat` in `electron/yt-compat.ts` | `youtube-player.json` in the app data folder |

Feature-specific state uses its own `libertad.*` key; search for the key to find its owner. Read and write storage with `load()` and `save()` from `src/lib/storage.ts`.

## How to edit

### Add a general setting

1. In `src/lib/settings.svelte.ts`, add the field to `Settings` and its value to `defaults`.
2. If only certain values are valid, check them in `fix()`.
3. Add the control to the tab's component. On change, set `store.settings.name`, then call `store.saveSettings()`.
4. Optional: add it to `items` in `QuickSettings.svelte`.

All settings are saved together, so changing a default does not change it for people who already have saved settings.

For a voice setting, edit `voice.svelte.ts` and change it with `voice.update({ ... })`.

### Add a color theme

1. In `settings.svelte.ts`, add the id to `ThemeId` and an entry to `THEMES`.
2. In `src/themes.css`, copy a `:root[data-theme="..."]` block, including its `[data-theme-preview]` selector, and change the colors.

The custom theme is built in `src/lib/theme.ts`.

### Add or change a keyboard shortcut

Edit `ShortcutId`, `SHORTCUTS` and `runShortcut()` in `src/lib/shortcuts.svelte.ts`.

### Add a desktop function

1. Add an `ipcMain.handle` in `electron/main.ts`.
2. Expose it in `electron/preload.ts` (`window.libertadNative`).
3. Add its type in `src/lib/native.ts`, and call it only when `desktop` is not null.
4. If Android needs it too, add it in `src/lib/native-android.ts` and `mobile/nodejs/src/`.

### Change Draw Together

| To change | Edit |
|---|---|
| Page sizes and limits | `DRAW_PRESETS`, `DRAW_MIN`, `DRAW_MAX` in `src/lib/draw-size.ts` |
| Maximum zoom | `ZOOM_MAX` in `DrawPage.svelte` |
| Number of ruler lines | `LINE_COUNT` in `DrawPage.svelte` |
| What a stroke looks like | `src/lib/draw-render.ts` |
| Save and Send to chat | `src/lib/draw-export.ts`, `exportPage` in `DrawPage.svelte` |
| Clear layer (the one in use) | `clearLayer` in `DrawPage.svelte` |
| Color palette (the 16 colors, how many last used) | `PALETTE`, `RECENT_MAX` in `src/core/draw-colors.ts`; `test/draw-colors.test.ts` |
| Sharing and send rate | `src/lib/draw-room.svelte.ts` |

## Rules

- Use Svelte 5 runes. Comments say why, not what.
- Files imported by Node tests use `.ts` import extensions, with no enums or parameter properties.
- Do not edit generated files: `mumble-pb.js`, `mumble-udp-pb.js` (use `npm run proto`), `dist*/`, `android/`.
- The content security policy is in `index.html`. A new external host may need adding there.
- Sanitize incoming HTML through `src/lib/html.ts`.
- Add tests for new protocol logic in `test/`, and end-to-end steps in `test/e2e/`.

## Tunnel for networks that block UDP

HyperDHT needs UDP. `electron/dht-tunnel.ts` wraps the friend node so that a link which does not connect directly is made
through a tunnel over TLS. Friends, friend calls, group calls and saved groups use it. Linked devices and pairing do not.

Run a tunnel in one of two ways:

- Cloudflare: `cd scripts/tunnel-worker && npx wrangler deploy`. The free plan has daily limits, and a lot of call time can reach them.
- Your own server: `TLS_CERT=... TLS_KEY=... PORT=443 node scripts/tunnel.mjs`.

Then put its `wss://` address in `DEFAULT_TUNNELS` (`src/core/dht-net.ts`) before building, or have both people type it in
Settings > Networking. A device only reaches others who are on the same tunnel.

## HyperDHT over TCP

`electron/dht-tcp.ts` runs a second HyperDHT node beside the UDP one. Its datagrams go over one TLS WebSocket to a relay
(a friend with `direct:on`, or `UDP=1 node scripts/tunnel.mjs`; the Cloudflare Worker cannot send UDP), which sends them on
as real UDP. Dialing tries UDP first, then this, with the tunnel behind both. A server is announced over TCP only while no
DHT node answers over UDP, and the other side needs no update to reach it. A friend's relay lets in only friend keys and
never sends to private addresses. Friends, calls and saved groups use it; pairing does not. Tests: `test/dht-tcp.test.ts`.

## Without a server

`direct:on` (Settings > Networking, "Connect without a server when UDP is blocked") is `electron/dht-direct.ts`. Each
device listens on TCP 8443 (desktop: Settings > Developer > Network Ports, which also opens the firewall; phone: `direct:PORT`) and asks the router to forward 443 or that port. Addresses are
published on `PUBLIC_TRACKERS` (`src/core/dht-net.ts`); `tracker:URL` lines replace them. Public trackers come and go, so
check that list now and then. It needs one reachable person in the link: one of the two, or a friend of both. Tests:
`test/dht-direct.test.ts`.
