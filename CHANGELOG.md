# Changelog
 
All notable changes to Libertad.

## Coming Soon 0.7.0:

### Plans:

- New UI for mobile edition (this update or next update).
- Cloud saving and syncing.
- Serverless group calls.

### Non-Realistic plans for far future updates:

- Chat history, recieving messages that was sent to you while you were offline, missed calls notifications when you enter an app, other features that require a server (All might be impossible to make, but i will look deeply for any way possible), if not possible without a server, will find a way to make ppl aple to make lcoal servers for these features

## 0.6.0 - 2026-11-30

### Added:

- Torrent together to mobile, with native libVLC and subtitles.
- Friend calling to mobile.
- Download tracker for the host of file downloads.
- Tracker for viewers in Torrent together, shows the status of other viewers for the host (Ready, loading).
- QR code exporting of identities to mobile, with profile exporting, friend list exporting with their images (Not fully working yet).
- Syncing between devices seamlessly.
- Libertad can run friend online discovery in the background without having the full app open, can recieve calls while its off now, can be enabled in system settings.
- Developer tab in settings, can be enabled in system settings.
- updater for mobile.
- Enabled voice enhancement module that comes with DeepFilterNet3.

### Changed:

- Screen share and camera share on mobile, instead of encoding, decoding to another format, decoding again, which made it nearly unusable on mobile, now encodes once and sends raw encoded video to other devices, and they decode it inside their apps.
- User profile appears in "You" page in mobile.


### Fixed:

- screen share in mobile.
- DeepFilterNet3 not working in mobile.
- Screen sharing, camera, options being disabled after some cold starts.
- Random javascript errors.
- Random notifications appearing from the app.
- App failing to run Blu-ray/HEVC/DTS files, nowm converts them correctly and runs.
- Online subtitles bot working in mobile torrent together.

## 0.5.1 - 2026-11-22

### Added:

- Android edition, currently still under development, doesn't support calls or torrents, UI still bad,

### Fixed:

- Simple app fixes and UI fixes,

### Changed:

- Now doing an action in a watch together reveals your name to other viewers with the action done.


## 0.5.0 - 2026-11-16

### Added:

- **Friends and private calls.** A server-less friend network over HyperDHT: your friend code (from your identity, the same on every computer), add friends by code, accept or decline requests (declining blocks the code), turn requests off, search your friends, rename or remove them, and see who is online. Calls are peer to peer and end-to-end encrypted: ring, answer, decline, cancel, mute and deafen state, and a call timer.
- **Friend requests from a server.** Press the friend request button on someone's profile card.
- **Drag actions.**: Drag the friend call bar, or Share preview, outside the app, and it leaves the app as a separate windows, drop it back inside to snap it inside the app again, Call bar overlays over your desktop apps.
- **Screen share, camera and Watch Together inside a friend call**, with the same controls as in a channel and in draggable windows.
- **Call chat**: messages during a call with three styles (bubbles, lines, compact), GIF support, kept only until the call ends.
- **Friend profiles** (picture, banner, description) exchanged between friends and kept on your computer so they show while offline.
- **Mentions**: `@name` and `@all` (or `@everyone`) with autocomplete and their own sound; other Mumble clients see plain text.
- **Zoom on streams**: Ctrl and the mouse wheel zooms any screen, camera or Watch Together picture, drag to move, one click to reset.
- **Per-viewer stream cap**: a viewer can limit the FPS and resolution they receive, independently of the host.
- **Hardware video decoding** didn't test windows, Linux lets you choose the GPU for decoding (Preferred to use the rendering GPU)
- **Pause background** on a profile card, for one person or everybody, so GIF and video backgrounds stand on their first frame (kept only on your computer).
- **Dock the chat on the right** by dragging an empty spot of the chat to the right side.
- **Quick audio popover** from the user bar: change devices, transmit mode and levels without opening Settings.
- **Local nicknames** for other users, visible only to you.
- **Tray icon status**: the icon shows offline, idle, talking, muted or deafened.


### Changed:

- README.


## 0.4.5 - 2026-11-15

### Fixed:

- UI issues.
- Youtube iframe remaining controls.

### Added:

- Throttle When hidden.
- Open a watch together session beside screen share or camera

## 0.4.4 - 2026-11-14

### Fixed:

- Some torrent link not working, exceeding length, or reporting broken< Should work better now.
- Peers being 0 for you, while others can watch clearly, added better code and fallbacks, refreshers.
- Some UI stuff.

### Changed:

- Some UI arrangements.
- Torrent together backend.
- Better Torrent management, (For HEVC files, Better to let the Convertion finish first before starting).

### Added:

- More Noise suppression engines in Voice.
- More Voice activity options in voice.
- Admin Roles, can be given by SuperUser to other users, allows you to modify channels or move, mute/deafen people, only Registered user can be Admins.
- Choosing a Channel when joining a Server, and setting a default channel.
- Deafen for me button, making a user not able to hear you.
- Minor details.

### Removed:

- Removed web/Server Editions entirely.

## 0.4.3 - 2026-11-14

### Fixed:

- Torrent together crashing the app in v0.4.2 (due to memo looping itself).

### Added:

- Cross-room watching, people from other rooms can enter a session in another room, (can be toggled off by host).

### Changed:

- How memo saves stuff.
- Sessions indicators, Each session has their respective indicator now.
- Sharing menu, now 3 icons for each type, instead of one big menu.
- App title bar, added a custom one that follows app appearance instead of system bars.
- App tray, better arrangement, and toggle tray now actually works.
- Watching counter, Calculates correctly now, and seperates outside watchers for inside ones (in terms of rooms).
- Updater Pop-up, now a custom pop-up that follows app appearance instead of system default, and added a progress bar.

## 0.4.2 - 2026-11-13

### Fixed:

- The app sound coming inside the screen share, even with (Everything except Libertad) option on.
- Stats for nerds button appearing where it shouldn't be.
- Image options when right clicking an image in chat not working.
- Session indicator not appearing in other rooms.
- After Entering a room, not being able to enter the session already running there.
- A problem with mic not working in windows (i assume it was the mic entering idle or suspend mode, so  i fixed that).
- A problem with camera devices on windows (The app looked for cam devices only ones, missed some if there was missing permissions or a problem), now it looks for cams in more ways, and multiple times, also detects a cam that was connected whil the app is one.
- Screen share volume option not appearing in some cases.
- Menu overlays not giving an actual overlay.
- Memo showing only on registry in torrent together.
- Annoying notification sound whenever a user changes their card or avatar
- UI fixes.

### Added:

- Ability to use gifs or images in the app, as any part of customization (Profile card, member card, app BG).
- Better crop preview for everything across the customization editors.
- Added Mirror options in all editors.
- in a session (screen share, cam, watch together), you can now drag member cards panel, above or below the session preview, and also resize it.
- A save frame button, in all sessions (screen share, cam, watch together).

## 0.4.1 - 2026-11-13

### Added

- **Right-click a GIF** (in the GIF menu or in chat): "Set as profile background", "Set as user card" and "Save". In chat they sit above Delete on your own messages, and "Set as user card" is also in the menu on other people's pictures.
- **Profile card preview in the crop editor**: when you crop a picture for the banner, the lower half or the whole profile card, a card shown beside the crop displays how it will look, live, with darkness and blur applied.
- **Where it goes, in the crop menu**: setting a picture or GIF as your profile background now asks Banner, Lower half or Whole card right in the crop menu (replacing the separate step after it), and shows the preview once you choose.

### Changed

- "Use as Profile background" is now "Set as profile background".
- The profile card right-click menu has two options, **Add a background** (picture, GIF or video) and **Add a color** (Banner, Lower half or Whole profile card), instead of three separate change options. A video has no crop menu, so it asks where it goes in a small menu.
- Profile cards with no banner are blank (the app theme color) instead of showing a color from the user's name.

### Fixed

- Edit no longer appears on images, GIFs (including GIF links), videos, audio and files in chat; only on text messages.
- Removing your profile card clears the card picture, the card color and the banner together, in one update to everyone.
- Other UI fixes.

## 0.4.0 - 2026-11-12

- Changed project name to Libertad, and changed icon.
- Added an update button in system settings, and an auto-update toggle. It will ask you before updating.
- Added a custom background image for the connect screen.
- Added a download button in Torrent Together that saves a frame and downloads it for you.
- Added playback speed for Torrent Together.
- Added a memo for Torrent Together that shows the last shows watched, with their seasons and episodes.
- Fixes to the UI and GIF recents.
- Added the ability to edit or delete your sent messages.
- Added a clear chat button on right click, for your client only.
- Added the ability to quick send a message from outside the server (it connects you for a moment to send, then disconnects you).
- Better right-click menus for some panels.

## 0.3.0 - 2026-11-11

### Added

- **Watch Together**:
  - Watch YouTube videos, stream local files, and play torrent streams together in a channel.
  - Playback is synced between users for time, pause, and resume across all three sources; YouTube and local file streams also sync playback speed.
  - Built-in YouTube search and YouTube sign-in support.
  - Built-in torrent search across all Torrentio providers to find streams.
  - Automatic and manual subtitle support for torrent streams.
- **P2P file transfer over WebRTC**: Direct peer-to-peer file sharing between users, alongside improved file-saving behavior.
- **Appearance & UI customization**:
  - Custom colors in Appearance settings and custom background support.
  - Profile banners behind user pictures.
  - Rounded edges across the interface.
- **Keyboard shortcuts**.
- **Hardware acceleration** support.
- **Watching Multiple Screen Shares**: The ability to watch more than one screen share at once, each with its own controls. This doesn't apply to Watch Together, though: you can only open one Watch Together session for now, but any number of screen shares.
- **Dynamic FPS on screen sharing**: Added dynamic FPS that drops the share FPS when idle for a while, to preserve resources.
- **Per-user screen share controls**: Any user can edit their own quality and FPS for the screen share they are watching, not exceeding the parameters set by the host.
- **Hiding Member Cards**: You can hide a member card for yourself if you don't want to see it, like bot cards.
- **Keyboard Shortcuts**: Added keyboard shortcuts in settings.

### Changed

- **Screen sharing**: Replaced vague bitrate settings with clearer, improved screen-sharing controls and quality options.
- **Leaving Sessions**: For the host, the ability to leave a session (Screen Share, Watch Together) without ending the session.
- **UI & layout**: Multiple visual and layout overhauls, Removed classic and stacked layouts, didn't edit the Group interface for mobiles.
- **Avatar & Banner Sync**: The app saves your friend's avatars and banners for you locally (so the app doesn't repeatedly download them), and only compares their hash to see if an update is needed.

### Fixed

- Stacked UI elements and general interface glitches.
- Banner display and hiding behavior on profile cards.
- Fullscreen button not working.
- Pop-out missing features and the inability to fullscreen it.
- App stuck on fullscreen if the host turns off the session while users were on fullscreen.
 
## 0.2.1 - 2026-11-03
 
### Changed

- Files of 256 MB and up ask where to save when you click Download, before anything is fetched, and are written straight into that file. They no longer take twice the space.
- Closing the dialog cancels the download. Free space and the drive's file size limit are checked first.
- Stopped or failed downloads delete their part file at once.
- Save errors now show on the card, and saved large files have a "Show in folder" button.
- Large files always need a click to download, whatever the auto-download setting says.
- The file size limit is 100 GB (older notes said 2 GB).
- Saving large files has been tested on Linux only.
 

## 0.2.0 - 2026-10-17
 
### Added
 
- Linux: `install.sh` and `uninstall.sh` in the `.tar.gz`. They install for one user (`~/.local`) or for everyone (`/opt`, with sudo), with a `Libertad` command and a menu entry; running the installer again updates. Uninstalling keeps settings and identities unless `--purge` is given.
- File sharing through the Mumble server itself, with no file host: any file up to 2 GB, announced in the chat with a preview picture (all that regular Mumble clients see) and sent in pieces to the Libertad users who fetch it. Small files are fetched by themselves (up to 20 MB, Settings, Chat and files). About 12 MB a minute per sender on a server with default limits; anyone who has the file can send it, and a download shares the pieces out between up to four of them. Files sent and received are kept on the computer, up to 2 GB.
- 95 more color schemes, 100 in all: six made by hand (Forest, Ember, Ocean, Plum, Paper, High contrast) and 89 generated from a hue and an accent (`npm run themes`), 64 dark and 25 light. The picker can be narrowed by name and by dark or light.
- Voice setting "Give the microphone back while muted", on by default on phones and tablets: a Bluetooth headset then stays out of its telephone mode while you are muted, so what you hear keeps its full quality.
- A second interface, "Rooms" (Settings, Appearance, Interface), made for phones first: one screen at a time with a bar for Rooms, Chat, Voice, People and You. Rooms are a list with the people inside shown inline and a Join button; your room and a mute and deafen dock stay in reach; the voice screen shows the room as tiles with large controls. Wide windows keep the rooms next to the chosen screen. It uses the same dialogs and menus as the standard interface. Not in it yet: moving channels and people by dragging.
- Text channels (Libertad only): a channel marked as a text channel in its dialog is read and written without joining it, from any voice channel. Messages travel between Libertad clients; other Mumble clients see an ordinary channel and none of the messages. The server keeps nothing: each client keeps the last 200 messages per channel and hands the last 50 to people who connect later. Everyone on the server who uses Libertad can read them.
- Channels can be dragged in front of or behind another channel, not only into one. A line shows where the channel will land, the dragged channel is dimmed, the people under a channel count as part of its drop target, and resting on a closed channel opens it.
- Voice in browsers without an audio codec of their own (Firefox on Android): a built-in Opus codec takes over there.
- Cameras of people in your channel show by themselves, like in a video call; each one can be hidden from its right-click menu, and all of them switched off with one button.
- Camera sharing, as a second source in the screen sharing dialog, and camera rounds: several people's cameras at once in the voice tiles.
- A relay for streams in the web proxy, used automatically by the browser version and, with its address entered in Settings, by the desktop app, for networks and browsers that allow no direct connection.
- Screen sharing between Libertad users in a channel: a dialog to choose the screen or window (with preview), the sound and the quality; sound from one program or the whole system on Linux through PipeWire. Viewers watch in the voice tiles, enlarge a stream like in a meeting and set its volume. Streams go directly between clients; a STUN server can be set in Settings, Voice.
- Browser version: `npm run build:web` builds the web app and a small self-hosted proxy that bridges browsers to Mumble servers on an allowlist. Identities are kept in the browser, voice goes through the TCP tunnel. See "Browser version" in the README.
- Link previews in chat: title, description and image for web links (up to two per message), fetched by this computer when turned on in Settings, Chat and files (off by default).
- Voice tiles on small windows: when the window is too narrow for the member list, the people in your voice channel appear as tiles above the chat, light up while they talk, and keep mute and deafen at hand. The tiles can be collapsed.
- Per-person volume slider (0 to 300%) directly in the user context menu. Double-click resets it to 100%.
### Changed
 
- Profile panel: the current channel sits on its own line under the name, and the badge row wraps on narrow panels.
- Profile panel: guests no longer get a "Guest" badge; registered users keep the "Registered" badge.
- Profile panel: volume, "mute for me" and nickname moved to the user context menu, which has them for every place a user appears.
- User context menu: "Information" moved to the end of the menu.
- User information dialog updates every second, so online and idle times tick live.
- Channel tree: channels no longer show an icon in front of the name; only channels you cannot enter show a lock.
- Channel details header without the channel icon.
### Removed
 
- Uploads to a f0ckm instance, its settings (upload host, key, expiry) and link previews fetched through it. Files now go through the Mumble server.
### Fixed
 
- A description preview could open after dropping a channel and stay on screen.
- Messages sent in quick, irregular bursts could still be dropped by the server's rate limit. The client now mirrors Murmur's bucket exactly (it only leaks whole seconds and restarts its timer on every message) and queues instead of losing messages.
## 0.1.0
 
- Initial version.
