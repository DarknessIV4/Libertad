<script lang="ts">
  import Icon from './Icon.svelte';
  import { offlineAvatar } from '../lib/offline-self.ts';
  import Avatar from './Avatar.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import SoundboardBar from './SoundboardBar.svelte';
  import { soundboard as sb } from '../lib/soundboard.svelte.ts';
  import { RELAY_TIP, relayLabel, rungNote, sortedMembers, invitable, inviteText, inviteLive, memberName } from '../lib/group-ui.ts';

  // Who is in the group call, for the desktop bar (a panel next to it) and the phone's call screen (the body of the screen):
  // who speaks, who is muted, who relays, a volume and a mute of my own for each of the others, and, for the person who started the
  // call, Kick, Invite more and End call.
  let { onclose, screen = false }: { onclose?: () => void; screen?: boolean } = $props();

  const g = $derived(p2p.group);
  const friendName = (key: string) => p2p.nameOf(key);
  const rows = $derived(g ? sortedMembers(g, friendName) : []);
  const admin = $derived(g?.role === 'admin');
  const note = $derived(g ? rungNote(g) : '');
  const pending = $derived(g ? g.invites : []);
  // A member whose credential did not match the key of their link: a warning with their name
  const warned = $derived(g ? g.members.filter(m => g.warnings.includes(m.key)).map(m => memberName(m, friendName)) : []);

  // Volumes are read from the engine's settings, so a row follows what is set
  const vol = (key: string) => voice.memberVolume(key);

  let inviting = $state(false);
  let picked = $state<string[]>([]);
  let invited = $state<number | null>(null);
  const canInvite = $derived(g ? invitable(p2p.state.friends, g) : []);
  async function invite() {
    invited = await p2p.inviteGroup(picked);
    picked = [];
    inviting = false;
  }
  let confirmEnd = $state(false);
</script>

{#if g}
<div class="panel" class:screen role="group" aria-label="People in {g.name}">
  {#if !screen}
    <div class="head">
      <strong title={g.name}>{g.name}</strong>
      <span class="count">{rows.length}</span>
      {#if onclose}<button class="icon-btn" aria-label="Close" title="Close" onclick={onclose}><Icon name="x" size={14} /></button>{/if}
    </div>
  {/if}
  <p class="relay" title={RELAY_TIP}><Icon name="info" size={13} /> {relayLabel(g, friendName)}{#if g.iRelay && g.relays.length > 1} (with {g.relays.length - 1} more){/if}</p>
  {#if note}<p class="note">{note}</p>{/if}
  {#if g.adminGone}<p class="note warn">The person who started this call is gone. The call goes on, but nobody can join or be removed.</p>{/if}
  {#each warned as n (n)}<p class="note warn">{n}'s identity did not match their connection. Their voice may not be who it claims.</p>{/each}
  {#if !g.keyed}<p class="note">Setting up the keys of this call…</p>{/if}

  <ul class="members">
    {#each rows as r (r.m.id)}
      <li class:self={r.self}>
        <Avatar name={r.name} size={32} speaking={voice.groupTalking(r.m.id)} src={r.self ? offlineAvatar() : r.m.friend ? p2p.avatarOf(r.m.friend) : null} />
        <div class="who">
          <span class="name" title={r.name}>{r.name}{#if r.self} (you){/if}</span>
          <span class="tags">
            {#if r.admin}<span>Started the call</span>{/if}
            {#if r.relay}<span>Relay</span>{/if}
            {#if r.m.deafened}<span class="mark" title="Deafened"><Icon name="headphones-off" size={12} /></span>
            {:else if r.m.muted}<span class="mark" title="Muted"><Icon name="mic-off" size={12} /></span>{/if}
          </span>
        </div>
        {#if !r.self}
          <input class="vol" type="range" min="0" max="2" step="0.05" value={vol(r.m.key)} aria-label="Volume of {r.name}" title="Volume of {r.name}"
            oninput={e => voice.setMemberVolume(r.m.id, r.m.key, Number(e.currentTarget.value))} ondblclick={() => voice.setMemberVolume(r.m.id, r.m.key, 1)} />
          <button class="icon-btn" class:on={voice.memberMuted(r.m.key)} aria-pressed={voice.memberMuted(r.m.key)} aria-label={voice.memberMuted(r.m.key) ? `Unmute ${r.name} for me` : `Mute ${r.name} for me`}
            title={voice.memberMuted(r.m.key) ? 'Unmute for me' : 'Mute for me'} onclick={() => voice.setMemberMute(r.m.id, r.m.key, !voice.memberMuted(r.m.key))}>
            <Icon name={voice.memberMuted(r.m.key) ? 'volume-off' : 'volume'} size={16} />
          </button>
          {#if admin}<button class="icon-btn" aria-label="Remove {r.name} from the call" title="Remove from the call" onclick={() => p2p.kick(r.m.id)}><Icon name="x" size={16} /></button>{/if}
        {/if}
      </li>
      <!-- The music a person plays (the soundboard), a line under them: its name, and what I hear of it (apart from their voice) -->
      {#if screen && (r.self ? sb.playing && sb.current : r.m.music)}
        {@const mine = r.self}
        {@const mv = mine ? sb.volume : voice.memberMusicVolume(r.m.key)}
        {@const silent = mine ? sb.muted || sb.volume === 0 : voice.memberMusicMuted(r.m.key) || mv === 0}
        <li class="music">
          <Icon name="volume" size={14} />
          <span class="name" title={mine ? sb.current!.name : r.m.music}>{mine ? sb.current!.name : r.m.music}</span>
          <input class="vol" type="range" min="0" max="1" step="0.01" value={silent ? 0 : mv} aria-label="Music volume" title="Music volume"
            oninput={e => { const v = Number(e.currentTarget.value); if (mine) sb.setVolume(v); else voice.setMemberMusicVolume(r.m.id, r.m.key, v); }} />
          <button class="icon-btn" class:on={silent} aria-pressed={silent} aria-label={silent ? 'Unmute the music' : 'Mute the music'} title={silent ? 'Unmute the music' : 'Mute the music'}
            onclick={() => { if (mine) sb.toggleMute(); else voice.setMemberMusicMute(r.m.id, r.m.key, !voice.memberMusicMuted(r.m.key)); }}>
            <Icon name={silent ? 'volume-off' : 'volume'} size={16} />
          </button>
        </li>
      {/if}
    {/each}
  </ul>
  {#if screen}<div class="player"><SoundboardBar /></div>{/if}

  {#if admin && pending.length}
    <ul class="invites" aria-label="Invitations">
      {#each pending as i (i.key)}<li><span class="name">{i.name}</span><span class="state" class:live={inviteLive(i)}>{inviteText(i.state)}</span></li>{/each}
    </ul>
  {/if}

  {#if admin}
    {#if inviting}
      <div class="picker">
        {#if canInvite.length}
          {#each canInvite as f (f.key)}
            <label class="check"><input type="checkbox" value={f.key} bind:group={picked} /> {f.name}</label>
          {/each}
        {:else}<p class="note">No friend who is online is left to invite.</p>{/if}
        <div class="row">
          <button class="btn" onclick={() => { inviting = false; picked = []; }}>Cancel</button>
          <button class="btn primary" disabled={!picked.length} onclick={invite}>Invite</button>
        </div>
      </div>
    {/if}
    {#if invited === 0}<p class="note">Nobody could be invited (the call is full, or they are not online).</p>{/if}
  {/if}

  <div class="actions">
    {#if admin}
      <button class="btn" disabled={inviting} onclick={() => { inviting = true; invited = null; }}><Icon name="plus" size={14} /> Invite more</button>
      {#if confirmEnd}
        <button class="btn danger" onclick={() => { confirmEnd = false; p2p.endGroup(); }}>End for everyone</button>
        <button class="btn" onclick={() => (confirmEnd = false)}>Cancel</button>
      {:else}
        <button class="btn danger" onclick={() => (confirmEnd = true)}>End call</button>
      {/if}
    {:else}
      <button class="btn danger" onclick={() => p2p.leaveGroup()}>Leave</button>
    {/if}
  </div>
</div>
{/if}

<style>
  .panel { display: flex; flex-direction: column; min-height: 0; font-size: 14px; }
  .head { display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 10px; border-bottom: 1px solid var(--line); font-size: 13px; }
  .head strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .head .count { margin-left: auto; color: var(--text-dim); }
  .head .icon-btn { flex: none; width: 24px; height: 24px; }
  .relay { margin: 0; padding: 8px 10px 2px; display: flex; align-items: center; gap: 6px; color: var(--text-dim); font-size: 13px; cursor: help; }
  .note { margin: 0; padding: 4px 10px; font-size: 12px; color: var(--text-dim); }
  .note.warn { color: var(--danger); }
  .members { list-style: none; margin: 0; padding: 4px 0; overflow-y: auto; min-height: 0; flex: 1; }
  .members li { display: flex; align-items: center; gap: 8px; padding: 5px 10px; }
  .members li:hover { background: var(--bg-hover); }
  .who { min-width: 0; flex: 1; display: flex; flex-direction: column; line-height: 1.3; }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tags { display: flex; gap: 6px; align-items: center; font-size: 12px; color: var(--text-dim); }
  .mark { display: inline-flex; color: var(--danger); }
  .vol { flex: none; width: 72px; }
  .members li.music { padding-top: 0; padding-left: 52px; color: var(--text-dim); font-size: 13px; }
  .members li.music .name { flex: 1; min-width: 0; }
  .player { flex: none; padding: 6px 10px 2px; }
  .icon-btn { flex: none; width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; background: none; color: var(--text); border: 0; padding: 0; cursor: pointer; }
  .icon-btn:hover { background: var(--bg-3); }
  .icon-btn.on { color: var(--danger); }
  .invites { list-style: none; margin: 0; padding: 4px 10px; border-top: 1px solid var(--line); }
  .invites li { display: flex; justify-content: space-between; gap: 8px; padding: 3px 0; font-size: 13px; color: var(--text-dim); }
  .invites .state.live { color: var(--accent); }
  .picker { padding: 6px 10px; border-top: 1px solid var(--line); display: flex; flex-direction: column; gap: 4px; max-height: 160px; overflow-y: auto; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; color: var(--text); }
  .row { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px 10px; border-top: 1px solid var(--line); }
  .screen .members li { padding: 8px 4px; }
  .screen .vol { width: 90px; }
</style>
