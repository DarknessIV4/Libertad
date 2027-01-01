<script lang="ts">
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import ResizeHandle from './ResizeHandle.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import { callOrJoin, callLabel, groupMenu, askCall, callTitle, groupMemberMenu, openPersonProfile, addChannel, channelMenu, moveChannel, type GroupPerson, type ShowCard } from '../lib/group-actions.ts';
  import GroupMemberCard from './GroupMemberCard.svelte';
  import GroupRelayInfo from './GroupRelayInfo.svelte';
  import CallTimer from './CallTimer.svelte';
  import SoundboardBar from './SoundboardBar.svelte';
  import { soundboard as sb } from '../lib/soundboard.svelte.ts';
  import type { CardAnchor } from '../lib/anchored-card.ts';
  import { groupLine, memberLabel, memberPicture, myCallIn, mayDo, callInChannel, channelsOf, rowsOf, chatUnder, mainVoice } from '../lib/group-helpers.ts';
  import { wireChannel } from '../core/group-roles.ts';
  import { groupMedia } from '../lib/group-media.svelte.ts';
  import { watchTogether } from '../lib/watch-together.svelte.ts';
  import { soundMenu } from '../lib/sound-menu.ts';
  import { tip } from '../lib/tip.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { customBackgroundItems } from '../lib/custom-bg-menu.ts';
  import { offlineAvatar } from '../lib/offline-self.ts';
  import type { P2pSavedGroup } from '../core/p2p-wire.ts';

  // The left panel of a group, laid out like a server's channel list: the group's name and state, its "channels" (the call, which has
  // the people in it under it, and the chat), and under them my own microphone and headphones while I am in the call.
  // resizable: false in the phone drawer, which keeps a fixed width
  let { group, resizable = true, onnavigate }: { group: P2pSavedGroup; resizable?: boolean; onnavigate: () => void } = $props();

  // The soundboard row of the bar at the bottom needs this much in one line. Rounded edges inset that bar, hence the CSS min-width too
  const MIN_W = 264, DEFAULT_W = 276;
  const maxW = () => Math.max(MIN_W, Math.min(520, window.innerWidth - 520));
  let width = $state(Math.max(MIN_W, Number((() => { try { return localStorage.getItem('libertad.sidebarWidth'); } catch { return null; } })()) || DEFAULT_W));

  let relayInfo = $state(false);
  const running = $derived(p2p.state.running);
  const call = $derived(myCallIn(group));
  // Me, in the bar under the list (like the server's): my name and picture, and where I am
  const me = $derived(group.members.find(m => m.self));
  const myName = $derived(me ? memberLabel(me) : 'You');
  const myLine = $derived(call ? (call.state === 'active' ? 'In the call' : 'Joining the call…') : running ? 'Online' : 'Offline');

  // The small Start call button works like the big one: with a default switched on (in the choice window) it starts the call that way
  // at once; with none it opens the choice; with a call on it joins it. Right-click opens the choice any time no call is on.
  function startOrJoin(ch = '') {
    void callOrJoin(group, undefined, ch);
    onnavigate();
  }
  // The channels, the group's own Call and Chat among them (each has an id of its own: rename, remove and rearrange work on all of them; a call or a
  // message names the group's own with '', see wireChannel). Chats made for a voice channel hang under it.
  const voiceChannels = $derived(channelsOf(group, 'voice'));
  // The list as shown: voice and chat channels in one order, which can be changed by dragging
  const rows = $derived(rowsOf(group));
  const textNow = $derived(groups.textChannel(group.id));
  // The voice channel my call is in; a channel that was deleted while the call goes on is the group's own Call again (the first voice channel when that is gone too)
  const callCh = $derived.by(() => { const at = call?.channel ?? ''; return voiceChannels.some(c => wireChannel(c.id) === at) ? at : mainVoice(group); });
  const openText = (ch: string) => { groups.selectText(group.id, ch); onnavigate(); };
  // Rearranging: hold a channel (the group's own Call and Chat too) and drag it before or after any other, voice or chat (for those with the power to edit channels)
  const canEdit = $derived(mayDo(group, 'editChannels'));
  let dragging = $state<{ id: string; kind: 'voice' | 'text' } | null>(null);
  let over = $state<{ id: string; after: boolean } | null>(null);
  const dragStart = (e: DragEvent, id: string, kind: 'voice' | 'text') => {
    dragging = { id, kind };
    e.dataTransfer?.setData('text/plain', id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  };
  const dragOver = (e: DragEvent, id: string, kind: 'voice' | 'text') => {
    if (!dragging || dragging.id === id) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    over = { id, after: e.clientY > r.top + r.height / 2 };
  };
  const dragEnd = () => { dragging = null; over = null; };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    if (dragging && over) moveChannel(group, dragging.id, over.id, over.after);
    dragEnd();
  };

  // Right-click on free space of the list (rows keep their own menus): add a voice or a chat channel (for those who may), and the custom background, for this computer
  // (the group's own menu is on its name above)
  function listMenu(e: MouseEvent) {
    const free = e.target instanceof Element && e.target.matches('.scroll, .tree');
    if (!free) return;
    const add = mayDo(group, 'createChannels')
      ? [{ label: 'Add a voice channel', action: () => addChannel(group, 'voice') }, { label: 'Add a chat channel', action: () => addChannel(group, 'text') }]
      : [];
    menu.show(e, customBackgroundItems('left', add));
  }
  // Screen share, camera and Watch Together, as in the server's user bar and in a friend call. They work once the call is active (the
  // sharing runs on the call's own session, see GroupCallMedia) and end with it.
  const canShare = $derived(groupMedia.supported);
  const screenOn = $derived(groupMedia.screenOn);
  const cameraOn = $derived(groupMedia.cameraOn);
  const watchOn = $derived(groupMedia.watchOn);
  const watchInvite = $derived(groupMedia.hostInvite !== null);
  const watchTitle = $derived(watchOn ? (watchTogether.isHostWithParty ? 'End watch together' : 'Leave watch together')
    : watchInvite ? `Join watch together with ${groupMedia.nameOf(groupMedia.hostInvite!)}` : 'Start a watch together');
  const blocked = $derived(!!p2p.call || (!!p2p.state.group && !call));
  // Who is in the call: from my own roster when I am in it, otherwise the members of the group the call's size can not name
  const inCall = $derived((call?.members ?? []).map(m => {
    const g = group.members.find(x => x.key === m.key);
    const name = g ? memberLabel(g) : m.friend ? p2p.nameOf(m.friend) : m.name || 'Member';
    const self = m.id === call?.me;
    const person: GroupPerson = { key: m.key, name, self, friend: g?.friend ?? m.friend, online: true, id: m.id };
    return { id: m.id, name, self, person, src: self ? offlineAvatar() : g ? memberPicture(g) : m.friend ? p2p.avatarOf(m.friend) : null, muted: m.muted, key: m.key, music: m.music ?? '' };
  }));
  // Clicking a person in the call opens their profile card and right-clicking opens their menu, as for a person in a server's channel
  let card = $state<{ person: GroupPerson; at?: CardAnchor } | null>(null);
  const showCard: ShowCard = (p, at) => (card = { person: p, at });
</script>

<aside class="sidebar" style:width={resizable ? `${width}px` : undefined}>
  {#if resizable}<ResizeHandle bind:width edge="right" min={MIN_W} max={maxW} initial={DEFAULT_W} storageKey="libertad.sidebarWidth" label="Resize channel list" />{/if}
  <header>
    <button class="title" oncontextmenu={e => groupMenu(e, group)} onclick={e => groupMenu(e, group)} title="Group menu">
      <strong><Icon name="users" size={14} />{group.name}</strong>
      <span class="status">{#if running}<span class="dot"></span>{/if}{groupLine(group)}</span>
    </button>
    <button class="icon-btn" title="Close group" aria-label="Close group" onclick={() => groups.close()}><Icon name="x" size={18} /></button>
  </header>

  <div class="scroll" role="presentation" oncontextmenu={listMenu}>
    <ul class="tree">
      <!-- Voice channels (the group's own Call among them) and chat channels (the group's own Chat among them), in one list: each is a call of its own, with the people in it under it while I am in it -->
      {#each rows as v (v.id)}
       {#if v.kind === 'voice'}
        {@const w = wireChannel(v.id)}
        {@const on = callInChannel(group, w)}
        <li>
          <div class="row" role="presentation" class:live={!!on} class:dragged={dragging?.id === v.id} class:drop-before={over?.id === v.id && !over.after} class:drop-after={over?.id === v.id && over.after}
            draggable={canEdit} ondragstart={e => dragStart(e, v.id, 'voice')} ondragover={e => dragOver(e, v.id, 'voice')} ondrop={drop} ondragend={dragEnd}
            oncontextmenu={e => channelMenu(e, group, { id: v.id, name: v.name, kind: 'voice' })}>
            <Icon name="channel" size={18} />
            <span class="label timed"><span class="chname">{v.name}</span>{#if on?.since !== undefined}<CallTimer since={on.since} />{/if}</span>
            {#if on && !(call && callCh === w)}<span class="count">{on.size}</span>{/if}
            <button class="mini" disabled={blocked || !!call} title={callTitle(group, w)} onclick={() => startOrJoin(w)} oncontextmenu={e => askCall(e, group, w)}>{callLabel(group, w)}</button>
          </div>
          {#if call && callCh === w}
            <ul class="users">
              {#each inCall as u (u.id)}
                <li>
                  <button class="person" title="Profile of {u.name}"
                    onclick={e => openPersonProfile(u.person, e.currentTarget, showCard)}
                    oncontextmenu={e => groupMemberMenu(e, group, u.person, showCard)}>
                    <Avatar name={u.name} size={22} src={u.src} speaking={voice.groupTalking(u.id) || (u.self && voice.transmitting && !p2p.muted)} />
                    <span class="label">{u.name}{u.self ? ' (you)' : ''}</span>
                    {#if u.muted}<Icon name="mic-off" size={13} />{/if}
                  </button>
                </li>
                <!-- The music a person plays (the soundboard), as a branch under them: its name, and the sound control to the right of it. The music is a
                     stream of its own beside their voice: the volume and the mute here are only what I hear of it (mine for my own, set apart for each person) -->
                {#if u.self ? sb.playing && sb.current : u.music}
                  {@const vol = u.self ? sb.volume : voice.memberMusicVolume(u.key)}
                  {@const silent = u.self ? sb.muted || sb.volume === 0 : voice.memberMusicMuted(u.key) || voice.memberMusicVolume(u.key) === 0}
                  {@const title = u.self ? sb.current!.name : u.music}
                  <li class="music">
                    <span class="label" {title}>{title}</span>
                    <span class="vol">
                      <input class="vol-range" type="range" min="0" max="1" step="0.01" value={silent ? 0 : vol} style:--pct="{(silent ? 0 : vol) * 100}%"
                        aria-label="Music volume" title="Music volume" oninput={e => { const v = Number(e.currentTarget.value); if (u.self) sb.setVolume(v); else voice.setMemberMusicVolume(u.id, u.key, v); }} />
                      <button class="icon-btn vol-btn" class:off={silent} aria-pressed={silent} title={silent ? 'Unmute the music' : 'Mute the music'} aria-label={silent ? 'Unmute the music' : 'Mute the music'}
                        onclick={() => { if (u.self) sb.toggleMute(); else voice.setMemberMusicMute(u.id, u.key, !voice.memberMusicMuted(u.key)); }}><Icon name={silent ? 'volume-off' : 'volume'} size={15} /></button>
                    </span>
                  </li>
                {/if}
              {/each}
            </ul>
          {/if}
          <!-- The chat made for this voice channel: shown in the middle while in its call -->
          {#if chatUnder(group, w)}
            {@const c = chatUnder(group, w)!}
            <button class="row child" class:current={textNow === c.id} onclick={() => openText(c.id)} oncontextmenu={e => channelMenu(e, group, { id: c.id, name: c.name, kind: 'text' })}>
              <Icon name="hash" size={16} /><span class="label">{c.name}</span>
            </button>
          {/if}
        </li>
       {:else}
        {@const t = v}
        {@const w = wireChannel(t.id)}
        <li>
          <button class="row" class:current={textNow === w} class:dragged={dragging?.id === t.id} class:drop-before={over?.id === t.id && !over.after} class:drop-after={over?.id === t.id && over.after}
            draggable={canEdit} ondragstart={e => dragStart(e, t.id, 'text')} ondragover={e => dragOver(e, t.id, 'text')} ondrop={drop} ondragend={dragEnd}
            onclick={() => openText(w)} oncontextmenu={e => channelMenu(e, group, { id: t.id, name: t.name, kind: 'text' })}>
            <Icon name="hash" size={18} /><span class="label">{t.name}</span>
            {#if t.home && group.unread && !(groups.activeId === group.id)}<span class="badge">{group.unread}</span>{/if}
          </button>
        </li>
       {/if}
      {/each}
    </ul>
  </div>

  <footer class="me">
    <div class="profile" title={myName}>
      <Avatar name={myName} size={32} speaking={!!call && voice.transmitting && !p2p.muted} src={offlineAvatar()} />
      <span class="who">
        <strong>{myName}</strong>
        <span>{myLine}</span>
      </span>
    </div>
    <SoundboardBar />
    <div class="tools">
      <!-- Mute and deafen work before the call too: the call then starts with them set -->
      <button class="icon-btn" class:on={p2p.muted} aria-pressed={p2p.muted} title={p2p.muted ? 'Unmute' : 'Mute'} aria-label={p2p.muted ? 'Unmute' : 'Mute'} onclick={() => p2p.setMuted(!p2p.muted)}><Icon name={p2p.muted ? 'mic-off' : 'mic'} size={18} /></button>
      <button class="icon-btn" class:on={p2p.deafened} aria-pressed={p2p.deafened} title={p2p.deafened ? 'Undeafen' : 'Deafen'} aria-label={p2p.deafened ? 'Undeafen' : 'Deafen'} onclick={() => p2p.setDeafened(!p2p.deafened)}><Icon name={p2p.deafened ? 'headphones-off' : 'headphones'} size={18} /></button>
      <button use:tip class="icon-btn" class:live={screenOn} disabled={!call || (!screenOn && !canShare)}
        title={screenOn ? 'Stop sharing your screen (right-click or hold for sound)' : 'Share your screen or a window'} aria-pressed={screenOn}
        aria-label={screenOn ? 'Stop sharing your screen' : 'Share your screen or a window'} onclick={() => groupMedia.toggle('screen')} oncontextmenu={e => soundMenu(e, screenOn)}><Icon name="screen" size={18} /></button>
      <button use:tip class="icon-btn" class:live={cameraOn} disabled={!call || (!cameraOn && !canShare)}
        title={cameraOn ? 'Stop sharing your camera' : 'Share your camera'} aria-pressed={cameraOn}
        aria-label={cameraOn ? 'Stop sharing your camera' : 'Share your camera'} onclick={() => groupMedia.toggle('camera')}><Icon name="camera" size={18} /></button>
      <button use:tip class="icon-btn" class:live={watchOn} class:invite={watchInvite} disabled={!call || (!watchOn && !watchInvite && !canShare)}
        title={watchTitle} aria-pressed={watchOn} aria-label={watchTitle} onclick={() => groupMedia.toggle('watch')}><Icon name="watch" size={18} /></button>
      <button class="icon-btn info" title="Relay and connections" aria-label="Relay and connections" onclick={() => (relayInfo = true)}><Icon name="info" size={18} /></button>
      {#if call}
        <button class="icon-btn danger" title="Leave call" aria-label="Leave call" onclick={() => p2p.leaveGroup()}><Icon name="phone-off" size={18} /></button>
      {/if}
    </div>
  </footer>
</aside>
{#if relayInfo}<GroupRelayInfo group={call} onclose={() => (relayInfo = false)} />{/if}
{#if card}<GroupMemberCard {group} person={card.person} at={card.at} onclose={() => (card = null)} />{/if}

<style>
  .sidebar { --rh-shift: 2.5px; position: relative; width: 276px; min-width: calc(264px + 2 * var(--r-inset, 0px)); flex: none; display: flex; flex-direction: column; background: var(--panel-left, var(--bg-1)); min-height: 0; }
  header { height: var(--header-h); flex: none; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 0; border-bottom: 1px solid var(--line); background-color: color-mix(in srgb, var(--panel-left, var(--bg-1)) var(--panel-solid, 100%), transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); }
  .title { flex: 1; min-width: 0; align-self: stretch; display: flex; flex-direction: column; justify-content: center; gap: 1px; padding-left: 16px; text-align: left; transition: background 120ms var(--ease); }
  .title:hover { background: rgb(255 255 255 / 0.05); }
  .title strong { display: flex; align-items: center; gap: 6px; font-size: 15px; font-weight: 650; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .status { font-size: 12px; color: var(--text-dim); display: flex; align-items: center; gap: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .dot { flex: none; width: 7px; height: 7px; background: var(--speaking); }
  .scroll { flex: 1; overflow-y: auto; padding: 8px; }
  ul { list-style: none; margin: 0; padding: 0; }
  .row { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 4px 8px; color: var(--text-dim); text-align: left; transition: background 100ms var(--ease), color 100ms var(--ease); }
  :global(:root[data-rounded]) .row { border-radius: var(--r-item) !important; }
  .row:hover { background: var(--bg-hover); color: var(--text); }
  .row.child { padding-left: 30px; min-height: 28px; }
  .row.dragged { opacity: 0.4; }
  .row.drop-before { box-shadow: 0 -2px 0 var(--accent); }
  .row.drop-after { box-shadow: 0 2px 0 var(--accent); }
  .row.current { background: var(--bg-hover); color: var(--text); }
  .row.live { color: var(--text); }
  .row.live :global(svg) { color: var(--speaking); }
  .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .label.timed { display: flex; align-items: center; gap: 8px; }
  .chname { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { flex: none; font-size: 12px; color: var(--text-dim); }
  .mini { flex: none; padding: 2px 10px; font-size: 12px; background: var(--bg-3); }
  .mini:hover:not(:disabled) { background: var(--accent); color: var(--accent-text); }
  .users { margin: 2px 0 6px 20px; }
  .users li { display: flex; align-items: center; min-height: 28px; color: var(--text); }
  /* A branch under a person: a line from their picture down to it */
  .users li.music { position: relative; margin-left: 11px; padding-left: 16px; min-height: 26px; gap: 6px; font-size: 12px; color: var(--text-dim); }
  .users li.music::before { content: ''; position: absolute; left: 0; top: 0; height: 50%; width: 12px; border-left: 1px solid var(--line-strong); border-bottom: 1px solid var(--line-strong); }
  .vol { flex: none; display: inline-flex; align-items: center; }
  .vol-btn { width: 24px; height: 24px; color: var(--accent); }
  .vol-btn.off, .vol-btn.off:hover { color: var(--text-dim); }
  /* The slider is there when the pointer rests on the sound control (or it has the keyboard) */
  .vol-range { -webkit-appearance: none; appearance: none; width: 0; height: 14px; margin: 0; padding: 0; opacity: 0; cursor: pointer; transition: width 140ms var(--ease), opacity 140ms var(--ease), margin 140ms var(--ease); }
  .vol:hover .vol-range, .vol:focus-within .vol-range { width: 64px; margin: 0 4px; opacity: 1; }
  .vol-range::-webkit-slider-runnable-track { height: 4px; background: linear-gradient(to right, var(--accent) var(--pct, 0%), var(--bg-3) var(--pct, 0%)); }
  .vol-range::-moz-range-track { height: 4px; background: var(--bg-3); }
  .vol-range::-moz-range-progress { height: 4px; background: var(--accent); }
  .vol-range::-webkit-slider-thumb { -webkit-appearance: none; width: 10px; height: 10px; margin-top: -3px; background: var(--text); border: 0; }
  .vol-range::-moz-range-thumb { width: 10px; height: 10px; background: var(--text); border: 0; border-radius: 0; }
  /* One rule per engine: a selector list holding a pseudo-element the browser does not know is dropped whole, which left the thumb square */
  :global(:root[data-rounded]) .vol-range::-webkit-slider-runnable-track { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .vol-range::-moz-range-track { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .vol-range::-moz-range-progress { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .vol-range::-webkit-slider-thumb { border-radius: var(--r-tile); }
  :global(:root[data-rounded]) .vol-range::-moz-range-thumb { border-radius: var(--r-tile); }
  .person { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; min-height: 28px; padding: 2px 8px; color: var(--text); text-align: left; transition: background 100ms var(--ease); }
  .person:hover { background: var(--bg-hover); }
  :global(:root[data-rounded]) .person { border-radius: var(--r-item) !important; }
  .badge { flex: none; min-width: 18px; text-align: center; background: var(--danger); color: #fff; font-size: 11px; font-weight: 700; padding: 0 5px; line-height: 18px; }
  /* You on top, the buttons in one row below, spread over the width: the same bar as under a server's channel list */
  .me { flex: none; display: flex; flex-direction: column; gap: 4px; padding: 6px 8px 6px; background-color: var(--glass-0, transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); border-top: 1px solid var(--line); }
  .tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; }
  .tools .icon-btn { width: 30px; }
  .profile { min-width: 0; display: flex; align-items: center; gap: 10px; padding: 4px; text-align: left; }
  .who { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
  .who strong, .who span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .who strong { font-weight: 600; }
  .who span { font-size: 12px; color: var(--text-dim); }
  .icon-btn.on { color: var(--danger); }
  .icon-btn.danger, .icon-btn.danger:hover { color: var(--danger); }
  .info, .info:hover { color: var(--warn); }
  .live, .live:hover { color: var(--speaking); }
  .icon-btn.invite { color: var(--accent, var(--speaking)); }
</style>
