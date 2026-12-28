// The messages between the page (the Capacitor WebView) and the Mumble backend running in nodejs-mobile.
//
// They travel over the capacitor-nodejs channel (NodeJS.send / NodeJS.addListener in the page, `bridge`'s
// channel.send / channel.addListener in Node). The channel serializes every argument as JSON, so bytes are
// sent as base64 strings and decoded on the other side.
//
// Used by mobile/nodejs/src (the backend) and src/lib/native-android.ts (the page). Types and names only.

export const CH = {
  hello: 'mm:hello',   // page -> backend, repeated until the backend answers with `ready`; also resets the backend
  ready: 'mm:ready',   // backend -> page
  call: 'mm:call',     // page -> backend, answered with `reply`
  reply: 'mm:reply',   // backend -> page
  cast: 'mm:cast',     // page -> backend, no answer (bytes to send, UDP keys)
  event: 'mm:event',   // backend -> page: connection events
  p2p: 'mm:p2p'        // backend -> page: friends and calls over HyperDHT (state, call audio, call setup messages, profiles)
} as const;

// Calls that are answered (the Electron app's ipcRenderer.invoke)
export type CallMethod =
  | 'platformInfo'
  | 'describeCerts'
  | 'pingServer'
  | 'localAddresses'
  | 'youtubeSearch'
  | 'publicServers'
  | 'identities.list'
  | 'identities.create'
  | 'identities.importP12'
  | 'identities.findMumble'
  | 'identities.importMumble'
  | 'identities.exportP12'
  | 'identities.exportShare'
  | 'identities.importShare'
  | 'identities.setDefault'
  | 'identities.rename'
  | 'identities.remove'
  | 'identities.finishSetup'
  | 'identities.pairJoin'
  | 'identities.pairSend'
  | 'identities.pairClose'
  | 'identities.bundleIn'
  | 'identities.bundleOut'
  | 'identities.importBundle'
  | 'identities.groupsOut'
  | 'identities.groupsIn'
  | DevicesCall
  | DeveloperCall
  | 'open'
  | 'udpClientNonce'
  | 'native.link'
  | P2pCall
  | TorrentCall;

// Linked devices (the desktop app's `devices` IPC; see mobile/nodejs/src/devices.ts)
export type DevicesCall = 'devices.state' | 'devices.start' | 'devices.add' | 'devices.remove' | 'devices.rename' | 'devices.send';

// Settings > Developer (the desktop app's `developer` IPC, the part a phone has; see mobile/nodejs/src/developer.ts)
export type DeveloperCall =
  | 'developer.report'
  | 'developer.live'
  | 'developer.activity'
  | 'developer.storage'
  | 'developer.crashes'
  | 'developer.logTail'
  | 'developer.logText'
  | 'developer.setVerbose'
  | 'developer.dhtInfo';

// Friends and calls over HyperDHT (the desktop app's `p2p` IPC; see mobile/nodejs/src/p2p.ts). Pictures and call packets travel as base64.
export type P2pCall =
  | 'p2p.state'
  | 'p2p.start'
  | 'p2p.stop'
  | 'p2p.addFriend'
  | 'p2p.acceptRequest'
  | 'p2p.declineRequest'
  | 'p2p.removeFriend'
  | 'p2p.renameFriend'
  | 'p2p.setAcceptRequests'
  | 'p2p.serverSent'
  | 'p2p.serverRequest'
  | 'p2p.serverAnswer'
  | 'p2p.call'
  | 'p2p.accept'
  | 'p2p.decline'
  | 'p2p.hangUp'
  | 'p2p.sendChat'
  | 'p2p.groupStart'
  | 'p2p.groupInvite'
  | 'p2p.groupAccept'
  | 'p2p.groupDecline'
  | 'p2p.groupLeave'
  | 'p2p.groupEnd'
  | 'p2p.groupKick'
  | 'p2p.sgCreate'
  | 'p2p.sgForget'
  | 'p2p.sgHistory'
  | 'p2p.sgShare'
  | 'p2p.sgSendImage'
  | 'p2p.sgPoll'
  | 'p2p.sgVote'
  | 'p2p.sgImage'
  | 'p2p.sgFileBegin'
  | 'p2p.sgFilePiece'
  | 'p2p.sgFileEnd'
  | 'p2p.sgFileAbort'
  | 'p2p.sgFileGet'
  | 'p2p.sgFileCancel'
  | 'p2p.sgFileRead'
  | 'p2p.sgRename'
  | 'p2p.sgCall'
  | 'p2p.sgJoin'
  | 'p2p.sgInvite'
  | 'p2p.sgFriendRequest'
  | 'p2p.sgChannel'
  | 'p2p.sgRoles'
  | 'p2p.sgMod'
  | 'p2p.sgSend'
  | 'p2p.sgEdit'
  | 'p2p.sgDelete'
  | 'p2p.sgClear'
  | 'p2p.sgMessages'
  | 'p2p.sgRead'
  | 'p2p.sgTyping'
  | 'p2p.groupDevice'
  | 'p2p.groupLoad'
  | 'p2p.setBootstrap'
  | 'p2p.networkChanged'
  | 'p2p.upload'
  | 'p2p.setProfile'
  | 'p2p.setProfileText'
  | 'p2p.setPictureLimit'
  | 'p2p.profile'
  | 'p2p.profileBytes'
  | 'p2p.sendSignal'
  | 'p2p.sendGroupSignal';

// Torrent Together (the desktop app's `torrent` IPC, plus `inspectFile` and `subtitleUrl` for phones; see mobile/nodejs/src/torrent.ts)
export type TorrentCall =
  | 'torrent.inspect'
  | 'torrent.inspectFile'
  | 'torrent.absoluteEpisode'
  | 'torrent.play'
  | 'torrent.stats'
  | 'torrent.stop'
  | 'torrent.subtitles'
  | 'torrent.subtitleFile'
  | 'torrent.subtitleUrl'
  | 'torrent.findEpisodes'
  | 'torrent.searchTitles'
  | 'torrent.searchTorrents';

// Messages that are not answered (the Electron app's ipcRenderer.send)
// p2pMute: my mute and deafen in the friend call; p2pAudio: one Opus frame of it
// p2pGroupAudio: my Opus frames in a group call, those of one 20 ms tick together: GroupAudioOut[]
// p2pGroupMusic: one Opus packet of my music (the soundboard) in a group call; p2pGroupMusicName: the name of the song I play ('' for none)
export type CastMethod = 'send' | 'close' | 'udpSetup' | 'udpNonce' | 'udpSend' | 'p2pMute' | 'p2pAudio' | 'p2pGroupAudio' | 'p2pGroupMusic' | 'p2pGroupMusicName' | 'p2pGroupFx';

// What a connection reports, the same events the Electron app's preload API has
export type EventName = 'secure' | 'data' | 'close' | 'udpVoice' | 'udpState' | 'udpResync';

export interface CallMsg { id: number; method: CallMethod; args: unknown[] }
export type ReplyMsg = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };
export interface CastMsg { method: CastMethod; args: unknown[] }
export interface EventMsg { name: EventName; connId: string; args: unknown[] }

// What the friend network reports (not tied to a connection): the state, the friend's audio frames and call setup messages
// (bytes as base64), and a ping that a friend's profile changed, and a line from the device an identity is being received from (null: the link closed), and the linked devices (their state; a line from one of them: key, text)
export type P2pEventName = 'state' | 'audio' | 'groupAudio' | 'sgChat' | 'sgTyping' | 'sgFile' | 'signal' | 'groupSignal' | 'profile' | 'pair' | 'devicesState' | 'devicesLine';
// A group call's audio crosses the channel in batches, one per 20 ms tick (a JSON message with base64 for each packet is costly at
// 150 or more a second): what the phone's backend hands the page (GroupAudioIn[]) and the page the backend (GroupAudioOut[])
// music: the packet is the member's music (the soundboard), a stream of its own beside their voice
export interface GroupAudioIn { id: number; frame: number; last: boolean; b64: string; music?: boolean; fx?: boolean }
export interface GroupAudioOut { frame: number; last: boolean; level: number; b64: string }
export interface P2pEventMsg { name: P2pEventName; args: unknown[] }

// What `identities.exportP12` answers with: the page saves the file (Android has no save dialog in Node)
export interface P12Backup { name: string; bytes: string }
