import type { SoundEvent } from './sounds.svelte.ts';

// One row can stand for several events: they switch, take a file and reset together; the first one is the one that plays as a preview
export type Row = { name: string; ids: SoundEvent[] };
const row = (name: string, ...ids: SoundEvent[]): Row => ({ name, ids });

export const MAIN: Row[] = [
  row('Mute / unmute', 'mute', 'unmute'),
  row('Deafen / undeafen', 'deafen', 'undeafen'),
  row('Talking while muted', 'talkingWhileMuted'),
  row('Mentioned in a group', 'groupMention')
];
export const CONNECTION: Row[] = [
  row('Servers', 'connected', 'userConnected', 'userJoined'),
  row('Friend calls', 'callConnected'),
  row('Group calls', 'groupCallConnected'),
  row('Groups', 'groupConnected')
];
export const DISCONNECTION: Row[] = [
  row('Servers', 'disconnected', 'userDisconnected', 'userLeft'),
  row('Friend calls', 'callDisconnected'),
  row('Group calls', 'groupCallDisconnected'),
  row('Groups', 'groupDisconnected')
];
export const ADVANCED: { title: string; rows: Row[] }[] = [
  { title: 'Connection', rows: [row('Connection lost', 'connectionLost', 'error')] },
  { title: 'You', rows: [row('User Interactions', 'switchedChannel', 'moved', 'kicked', 'banned', 'denied', 'userMovedIn', 'userMovedOut', 'userKicked', 'userBanned')] },
  { title: 'Screen sharing', rows: [row('Screen share started / stopped', 'shareStarted', 'shareStopped'), row('Someone started / stopped watching', 'viewerJoined', 'viewerLeft')] },
  { title: 'Chat', rows: [row('Message', 'message', 'privateMessage', 'messageSent', 'groupMessage', 'groupMessageSent', 'uploadDone', 'uploadFailed'), row('Mentioned on a server', 'mention')] },
  { title: 'Channels', rows: [row('Channel Interactions', 'channelCreated', 'channelDeleted', 'channelEdited', 'channelMoved'), row('Ringing: friend calls', 'ringFriend'), row('Ringing: group calls', 'ringGroup')] }
];

