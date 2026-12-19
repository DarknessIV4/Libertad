// What can be done with a saved group, from the rail, the start screen, the group windows and Rooms
import { p2p } from './p2p.svelte.ts';
import { groups } from './groups.svelte.ts';
import { ui } from './ui.svelte.ts';
import { menu, type MenuItem } from './menu.svelte.ts';
import { myCallIn, mayDo, above, canOpenRoles, callInChannel, chatUnder, mainVoice } from './group-helpers.ts';
import { wireChannel, isHome } from '../core/group-roles.ts';
import { store } from './settings.svelte.ts';
import { session } from './session.svelte.ts';
import { voice } from './audio/voice.svelte.ts';
import { openProfile, cardBackgroundMenu } from './actions.ts';
import { anchorOf, type CardAnchor } from './anchored-card.ts';
import { bgPause } from './still.svelte.ts';
import { hiddenCards } from './hidden-cards.svelte.ts';
import { OFFLINE_SESSION } from './offline-self.ts';
import type { P2pSavedGroup } from '../core/p2p-wire.ts';

export const inGroupCall = (g: P2pSavedGroup): boolean => !!myCallIn(g);

// How a call in a saved group can be started: 'everyone' rings the members who are online; 'alone' starts it with only me in it and rings
// nobody (the others see the call is on and can join). The one that is on is kept in the settings; '' asks each time.
export type CallMode = 'everyone' | 'alone';
export const callDefault = (): CallMode | '' => (store.settings.groupCallStart === 'everyone' || store.settings.groupCallStart === 'alone' ? store.settings.groupCallStart : '');
// One default at most: turning one on turns the other off; turning the one that is on off leaves none
export function setCallDefault(mode: CallMode | ''): void {
  store.settings.groupCallStart = mode;
  store.saveSettings();
}
// Right-clicking a Start call button: the choice, with the switches for the default (nothing to choose once a call is on)
export function askCall(e: MouseEvent, g: P2pSavedGroup, ch = ''): void {
  ch = ch || mainVoice(g);
  if (callInChannel(g, ch) || inGroupCall(g)) return;
  e.preventDefault();
  e.stopPropagation();
  ui.callChoiceCh = ch;
  ui.callChoice = g.id;
}
// The hint of a Start call button
export function callTitle(g: P2pSavedGroup, ch = ''): string {
  ch = ch || mainVoice(g);
  if (callInChannel(g, ch) || inGroupCall(g)) return '';
  const d = callDefault();
  return d === 'everyone' ? 'Start call and ring everyone (right-click to change)' : d === 'alone' ? 'Start call with only you in it (right-click to change)' : 'Choose how to start the call';
}

// Starts the group's call, or joins the one that is on. A new call is started the way asked (mode), else the default, else the choice is shown.
// ch: the voice channel ('' is the group's own Call); without it, the group's own Call, or the channel of the call that is on when that is the only one
export async function callOrJoin(g: P2pSavedGroup, mode?: CallMode, channel?: string): Promise<void> {
  if (inGroupCall(g)) return;
  if (!p2p.state.running) {
    ui.prompt = {
      title: 'You are offline', label: '', input: 'none', confirm: 'OK',
      text: 'You have to be online to join or start a call, or to send messages in this group. Go online in Friends.',
      onsubmit: () => {}
    };
    return;
  }
  // The group's own Call (or, when it was removed, the first voice channel that is left)
  const ch = channel ?? (callInChannel(g, mainVoice(g)) ? mainVoice(g) : (g.call?.ch || mainVoice(g)));
  if (callInChannel(g, ch)) { await p2p.joinGroupCall(g.id, ch); return; }
  const how = mode ?? callDefault();
  if (!how) { ui.callChoiceCh = ch; ui.callChoice = g.id; return; }
  await p2p.callGroup(g.id, how === 'everyone', ch);
}

// ch: the label of that voice channel's button; without it, of the group as a whole (any call)
export const callLabel = (g: P2pSavedGroup, ch?: string): string => {
  const mine = myCallIn(g);
  if (ch === undefined) return mine ? 'In the call' : g.call ? 'Join call' : 'Start call';
  return mine && (mine.channel ?? '') === ch ? 'In the call' : callInChannel(g, ch) ? 'Join call' : 'Start call';
};

// Right-click on a channel, the group's own Call and Chat included: add its chat (a voice channel), rename or delete it (for those who may).
// id: the id the group's rules know the channel by (GroupChannel.id)
export function channelMenu(e: MouseEvent, g: P2pSavedGroup, ch: { id: string; name: string; kind: 'text' | 'voice' }): void {
  const edit = mayDo(g, 'editChannels');
  // Settings first, for everyone: who may see the channel and what may be done in it (only those who may edit channels can change them)
  const items: MenuItem[] = [{ label: 'Settings', action: () => { ui.channelSettings = { group: g.id, channel: ch.id }; } }];
  // A chat channel under a voice channel: the chat shown in the middle while in that call (one for each voice channel)
  if (ch.kind === 'voice' && mayDo(g, 'createChannels') && !chatUnder(g, wireChannel(ch.id))) items.push({ label: 'Add a chat channel', action: () => addChannel(g, 'text', ch.id) });
  if (edit) {
    const fail = (err: string) => { if (err) ui.prompt = { title: 'Could not change the channel', label: '', input: 'none', confirm: 'OK', text: err, onsubmit: () => {} }; };
    items.push(
      { label: 'Rename channel', action: () => { ui.prompt = { title: 'Rename channel', label: 'Channel name', confirm: 'Save', maxlength: 24, initial: ch.name, onsubmit: v => { if (v.trim() && v.trim() !== ch.name) void p2p.groupRoles(g.id, { t: 'renameChannel', id: ch.id, name: v.trim() }).then(fail); } }; } },
      { label: 'Delete channel', danger: true, action: () => {
        ui.prompt = {
          title: 'Delete channel', label: '', input: 'none', confirm: 'Delete', danger: true,
          text: `Delete ${ch.kind === 'voice' ? 'the voice channel' : '#'}${ch.name}? It is removed for everyone in the group${ch.kind === 'text' ? ', and what was written in it goes from every computer that gets the news' : ''}.${isHome(ch.id) ? ' It can not be made again, but you can add other channels.' : ''}`,
          onsubmit: () => { void p2p.groupRoles(g.id, { t: 'delChannel', id: ch.id }).then(fail); }
        };
      } }
    );
  }
  e.preventDefault();
  e.stopPropagation();
  menu.show(e, items);
}

// Puts a channel before or after another one of the same kind (a drag in the channel list): the whole list goes out in the new order
export function moveChannel(g: P2pSavedGroup, from: string, to: string, after: boolean): void {
  if (!mayDo(g, 'editChannels') || from === to) return;
  // Every channel that is there, the group's own Call and Chat among them, in the order shown
  const all = g.roles?.order ?? [];
  const rest = all.filter(x => x !== from);
  const at = rest.indexOf(to);
  if (at < 0 || !all.includes(from)) return;
  rest.splice(after ? at + 1 : at, 0, from);
  void p2p.groupRoles(g.id, { t: 'orderChannels', ids: rest });
}

// Adds a channel (a chat or a voice one): asks its name, then makes it through the group's rules (answers why not, when it is not allowed)
// parent: the voice channel a chat channel goes under (the chat of that call)
export function addChannel(g: P2pSavedGroup, kind: 'text' | 'voice', parent = ''): void {
  ui.prompt = {
    title: kind === 'voice' ? 'New voice channel' : parent ? 'New chat channel for the call' : 'New chat channel', label: 'Channel name', confirm: 'Create', maxlength: 24,
    onsubmit: v => {
      const name = v.trim();
      if (!name) return;
      void p2p.groupRoles(g.id, { t: 'channel', name, kind, ...(parent && { parent }) }).then(err => {
        if (err) ui.prompt = { title: 'Could not add the channel', label: '', input: 'none', confirm: 'OK', text: err, onsubmit: () => {} };
      });
    }
  };
}

export function renameGroup(g: P2pSavedGroup): void {
  ui.prompt = { title: 'Rename group', label: 'Name', confirm: 'Save', initial: g.name, onsubmit: v => { if (v.trim()) void p2p.renameGroup(g.id, v.trim()); } };
}

// The Invite window, in the middle of the screen
export function inviteToGroup(g: P2pSavedGroup): void {
  ui.groupInvite = g.id;
}

export function leaveGroup(g: P2pSavedGroup): void {
  ui.prompt = {
    title: 'Leave group', label: '', input: 'none', confirm: 'Leave', danger: true,
    text: `Leave ${g.name}? It is removed from this computer. Someone in the group has to call you in again for you to be back.`,
    onsubmit: () => { if (inGroupCall(g)) void p2p.leaveGroup(); void p2p.forgetGroup(g.id); }
  };
}

// The entries of a group's menu (also the top of the menu of the channel list's free space)
export function groupMenuItems(g: P2pSavedGroup): MenuItem[] {
  return [
    { header: true, label: g.name },
    { label: 'Open', action: () => groups.open(g.id) },
    { label: callLabel(g), disabled: inGroupCall(g) || !!p2p.call || (!!p2p.state.group && !inGroupCall(g)), action: () => { groups.open(g.id); void callOrJoin(g); } },
    { separator: true, label: '' },
    ...(mayDo(g, 'invite') ? [{ label: 'Invite...', disabled: !p2p.state.running || !!p2p.call || (!!p2p.state.group && !inGroupCall(g)), action: () => inviteToGroup(g) }] : []),
    { label: 'Rename...', action: () => renameGroup(g) },
    ...(canOpenRoles(g) ? [{ label: 'Roles...', action: () => { ui.groupRoles = g.id; } }] : []),
    { label: 'Leave group...', danger: true, action: () => leaveGroup(g) }
  ];
}

export function groupMenu(e: MouseEvent, g: P2pSavedGroup): void {
  menu.show(e, groupMenuItems(g));
}

// ---- The people of a group: the same menu and the same click as a person in a server, without what a group does not have ----
// A person as the group windows know them (the member list on the right and the call under the group's name on the left).
// id: their number in the call I am in, when they are in it (the volume, the mute and the card are theirs only then).
export interface GroupPerson { key: string; name: string; self: boolean; friend?: string; online: boolean; id?: number }

// My own card in the call (the background I chose, which only I see: the others' are not sent in a group)
export const SELF_BG = { hash: 'group-self', name: 'self' };

// Opens the card of a person in a group: where it was clicked (the card opens beside it, as a server's does), when that is known
export type ShowCard = (p: GroupPerson, at?: CardAnchor) => void;

// Click on a person: my own card as in the servers; anyone else's is the card of the group (showCard opens it): a friend's profile, or for
// someone who is not a friend yet their name and the Add Friend button (see GroupMemberCard)
export function openPersonProfile(p: GroupPerson, at: Element | { x: number; y: number }, showCard: ShowCard): void {
  if (p.self) openProfile(session.self ? session.self.session : OFFLINE_SESSION, at);
  else showCard(p, anchorOf(at));
}

// The menu of a person, as the one of a person in a server, but only what exists in a group. Left out, because a group has no server:
// Server mute, Server deafen, Priority speaker, Register, Make admin, Ban, Move to my channel, Change name, Set nickname, Deafen for me,
// Pause Background of others (their card backgrounds are not sent) and Information. The one rule of a group that works like the
// server's admin rules: whoever started the call (its admin) can remove people from it, and nobody else sees that entry.
export function groupMemberItems(g: P2pSavedGroup, p: GroupPerson, showCard: ShowCard): MenuItem[] {
  const call = myCallIn(g);
  const inCall = p.id != null && !!call?.members.some(m => m.id === p.id);
  const items: MenuItem[] = [{ header: true, label: p.name }];
  items.push({ label: 'View profile', action: () => openPersonProfile(p, menu.last, showCard) });
  if (p.self) {
    const paused = bgPause.paused(SELF_BG);
    items.push(
      { label: 'Change Card Background', action: () => menu.showAt(menu.last.x, menu.last.y, cardBackgroundMenu()) },
      {
        label: 'Pause Background', checked: paused,
        action: () => {
          if (paused) { bgPause.setUser(SELF_BG, false); bgPause.setAll(false); return; }
          menu.showAt(menu.last.x, menu.last.y, [
            { header: true, label: 'Pause Background' },
            { label: 'Stop for this user', action: () => bgPause.setUser(SELF_BG, true) },
            { label: 'Stop for all users', action: () => bgPause.setAll(true) }
          ]);
        }
      },
      { label: 'Mute', checked: p2p.muted, action: () => p2p.setMuted(!p2p.muted) },
      { label: 'Deafen', checked: p2p.deafened, action: () => p2p.setDeafened(!p2p.deafened) }
    );
  } else {
    const id = p.id ?? -1;
    const card = { hash: p.key, name: p.name };
    // Their card, volume and mute exist while they are in the call I am in
    if (inCall) {
      items.push(
        { label: 'Hide card', checked: hiddenCards.has(card), action: () => hiddenCards.set(card, !hiddenCards.has(card)) },
        { label: 'Mute for me', checked: voice.memberMuted(p.key), action: () => voice.setMemberMute(id, p.key, !voice.memberMuted(p.key)) },
        {
          label: 'Volume',
          slider: { value: voice.memberVolume(p.key), min: 0, max: 2, step: 0.05, reset: 1, format: v => `${Math.round(v * 100)}%`, oninput: v => voice.setMemberVolume(id, p.key, v) }
        }
      );
    }
    // Online and not in the call: ring them in (the button of the member list)
    if (!inCall && p.online) {
      const busy = !!p2p.call || (!!p2p.state.group && !call);
      items.push({ label: 'Ring into the call', disabled: busy || !p2p.state.running, action: () => void p2p.inviteToGroup(g.id, { members: [p.key] }) });
    }
    if (inCall && call?.role === 'admin') {
      items.push({ separator: true, label: '' }, { label: 'Remove from the call', danger: true, action: () => void p2p.kick(id) });
    }
    // What the group's roles allow me to do to this person (src/core/group-roles.ts): only what I am allowed and above them for
    const mod = above(g, p.key);
    const member = call?.members.find(m => m.id === id);
    const tell = (title: string, text: string) => { ui.prompt = { title, label: '', input: 'none', confirm: 'OK', text, onsubmit: () => {} }; };
    const run = (r: Promise<string>) => void r.then(e => { if (e) tell('Could not do that', e); });
    if (mod && inCall && member && mayDo(g, 'muteDeafen')) {
      items.push(
        { separator: true, label: '' },
        { label: member.muted ? 'Lift mute' : 'Mute for everyone', action: () => run(p2p.groupMod(g.id, p.key, member.muted ? 'unmute' : 'mute')) },
        { label: member.deafened ? 'Lift deafen' : 'Deafen for everyone', action: () => run(p2p.groupMod(g.id, p.key, member.deafened ? 'undeafen' : 'deafen')) }
      );
    }
    if (mod && inCall && mayDo(g, 'kick') && call?.role !== 'admin') {
      items.push({ label: 'Remove from the call', danger: true, action: () => run(p2p.groupMod(g.id, p.key, 'kickCall')) });
    }
    if (mod && mayDo(g, 'kick')) {
      items.push({
        label: 'Kick from group...', danger: true,
        action: () => { ui.prompt = { title: 'Kick from group', label: '', input: 'none', confirm: 'Kick', danger: true, text: `Remove ${p.name} from ${g.name}? They can be invited back.`, onsubmit: () => run(p2p.groupRoles(g.id, { t: 'kick', member: p.key })) }; }
      });
    }
    if (mod && mayDo(g, 'ban')) {
      items.push({
        label: 'Ban from group...', danger: true,
        action: () => { ui.prompt = { title: 'Ban from group', label: '', input: 'none', confirm: 'Ban', danger: true, text: `Ban ${p.name} from ${g.name}? Every member's app refuses them until someone with the power takes the ban back.`, onsubmit: () => run(p2p.groupRoles(g.id, { t: 'ban', member: p.key })) }; }
      });
    }
    if (mod && mayDo(g, 'editRoles')) items.push({ separator: true, label: '' }, { label: 'Roles...', action: () => { ui.groupRoles = g.id; } });
  }
  items.push({ separator: true, label: '' }, { label: 'Copy name', action: () => navigator.clipboard.writeText(p.name) });
  return items;
}

export function groupMemberMenu(e: MouseEvent, g: P2pSavedGroup, p: GroupPerson, showCard: ShowCard): void {
  menu.show(e, groupMemberItems(g, p, showCard));
}
