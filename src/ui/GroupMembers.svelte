<script lang="ts">
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import ResizeHandle from './ResizeHandle.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { renameGroup, groupMemberMenu, openPersonProfile, type GroupPerson } from '../lib/group-actions.ts';
  import GroupMemberCard from './GroupMemberCard.svelte';
  import { menu } from '../lib/menu.svelte.ts';
  import { customBackgroundItems } from '../lib/custom-bg-menu.ts';
  import { memberLabel, memberPicture, myCallIn, mayDo, memberColor, rolesOfMember, canOpenRoles } from '../lib/group-helpers.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import type { P2pSavedGroup } from '../core/p2p-wire.ts';

  // The people of the group, like the member list of a server: who is online, who is in the call, a button to ring each, and Invite for
  // more (friends who are not in the group, and members who are not in the call). embedded: inside Rooms, a full screen with no edge to drag.
  let { group, onclose, embedded = false }: { group: P2pSavedGroup; onclose?: () => void; embedded?: boolean } = $props();

  const MIN_W = 240, DEFAULT_W = 300;
  const maxW = () => Math.max(MIN_W, Math.min(900, window.innerWidth - 420));
  let width = $state(Math.max(MIN_W, Number((() => { try { return localStorage.getItem('libertad.groupPanelWidth'); } catch { return null; } })()) || DEFAULT_W));

  const call = $derived(myCallIn(group));
  const here = $derived(new Set(call?.members.map(m => m.key) ?? []));
  const running = $derived(p2p.state.running);
  const rows = $derived([...group.members].sort((a, b) => Number(b.self) - Number(a.self) || Number(here.has(b.key)) - Number(here.has(a.key)) || Number(b.online) - Number(a.online) || memberLabel(a).localeCompare(memberLabel(b))));
  const inCallRows = $derived(rows.filter(m => here.has(m.key)));
  const online = $derived(rows.filter(m => !here.has(m.key) && (m.online || m.self)));
  const offline = $derived(rows.filter(m => !here.has(m.key) && !m.online && !m.self));

  let rung = $state<number | null>(null);
  // Who could be invited here: members who are not in the call, and (by the group's roles) friends who are not in the group
  const memberFriends = $derived(new Set(group.members.map(m => m.friend).filter(Boolean)));
  const canMembers = $derived(group.members.filter(m => !m.self && m.online && !here.has(m.key)));
  const canFriends = $derived(mayDo(group, 'invite') ? p2p.state.friends.filter(f => f.status === 'friend' && f.online && !memberFriends.has(f.key)) : []);
  const busyElsewhere = $derived(!!p2p.call || (!!p2p.state.group && !call));
  const ring = (key: string) => { rung = null; void p2p.inviteToGroup(group.id, { members: [key] }); };
  // Clicking a person shows their profile card (their picture, banner and description as this computer kept them, so also while they are
  // offline): a friend's card from the friend network, mine as in the servers. Someone who is not a friend has a card too, with the button to add them.
  // Right-clicking one opens the same menu as a person in a server (see groupMemberItems for what a group leaves out).
  let card = $state<GroupPerson | null>(null);
  const showCard = (p: GroupPerson) => (card = p);
  const asPerson = (m: (typeof rows)[number]): GroupPerson => ({ key: m.key, name: memberLabel(m), self: m.self, friend: m.friend, online: m.online || m.self, id: call?.members.find(x => x.key === m.key)?.id });
  const open = (m: (typeof rows)[number], el: Element) => openPersonProfile(asPerson(m), el, showCard);

  // Right-click on free space of the list (not on a person, a button or a box): the custom background, for this computer
  function freeMenu(e: MouseEvent) {
    const t = e.target;
    if (!(t instanceof Element) || t.closest('li, button, input, label, .picker')) return;
    menu.show(e, customBackgroundItems('right'));
  }
  const sub = (m: (typeof rows)[number]) => {
    const state = m.self ? 'You' : here.has(m.key) ? 'In the call' : m.online ? 'Online' : 'Offline';
    const roles = rolesOfMember(group, m.key).map(r => r.name);
    return [state, ...(group.roles?.owner === m.key ? ['Owner'] : roles)].join(', ');
  };
</script>

{#snippet person(m: (typeof rows)[number])}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <li class:offline={!m.online && !m.self} oncontextmenu={e => groupMemberMenu(e, group, asPerson(m), showCard)}
    role="button" tabindex="0" title="Profile of {memberLabel(m)}"
    onclick={e => open(m, e.currentTarget)} onkeydown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(m, e.currentTarget); } }}>
    <span class="face">
      <Avatar name={memberLabel(m)} size={32} speaking={here.has(m.key) && !!call && (voice.groupTalking(call.members.find(x => x.key === m.key)?.id ?? -1) || (m.self && voice.transmitting))} src={memberPicture(m)} />
      <span class="pip" class:on={m.online || m.self} aria-hidden="true"></span>
    </span>
    <span class="who">
      <span class="name" title={memberLabel(m)} style:color={memberColor(group, m.key)}>{memberLabel(m)}</span>
      <span class="sub">{sub(m)}{m.friend && !m.self ? ', friend' : ''}</span>
    </span>
    {#if !m.self && m.online && !here.has(m.key)}
      <button class="icon-btn" title="Ring {memberLabel(m)} into the call" aria-label="Ring {memberLabel(m)}" disabled={busyElsewhere || !running} onclick={e => { e.stopPropagation(); ring(m.key); }}><Icon name="phone" size={16} /></button>
    {/if}
  </li>
{/snippet}

<aside class="panel" class:embedded aria-label="Members" oncontextmenu={freeMenu} style:width={embedded ? undefined : `${width}px`}>
  {#if !embedded}<ResizeHandle bind:width edge="left" min={MIN_W} max={maxW} initial={DEFAULT_W} storageKey="libertad.groupPanelWidth" label="Resize panel" />{/if}
  {#if !embedded}
    <header><h2>Members ({group.members.length})</h2>{#if onclose}<button class="icon-btn" onclick={onclose} aria-label="Close"><Icon name="x" size={18} /></button>{/if}</header>
  {/if}
  <div class="scroll">
    {#if inCallRows.length}<h3>In the call ({inCallRows.length})</h3><ul>{#each inCallRows as m (m.key)}{@render person(m)}{/each}</ul>{/if}
    {#if online.length}<h3>Online ({online.length})</h3><ul>{#each online as m (m.key)}{@render person(m)}{/each}</ul>{/if}
    {#if offline.length}<h3>Offline ({offline.length})</h3><ul>{#each offline as m (m.key)}{@render person(m)}{/each}</ul>{/if}
    {#if !running}<p class="hint">You are offline, so nobody shows as online. Go online in Friends.</p>{/if}

    {#if rung === 0}<p class="hint">Nobody could be rung (the call is full, or they are not online).</p>{/if}
  </div>
  <div class="foot">
    <button class="btn" disabled={busyElsewhere || !running || (!canMembers.length && !canFriends.length && !mayDo(group, 'invite'))} onclick={() => (ui.groupInvite = group.id)}><Icon name="plus" size={14} /> Invite</button>
    <button class="btn" onclick={() => renameGroup(group)}><Icon name="pen" size={14} /> Rename</button>
    {#if canOpenRoles(group)}<button class="btn" onclick={() => (ui.groupRoles = group.id)}><Icon name="shield" size={14} /> Roles</button>{/if}
  </div>
</aside>
{#if card}<GroupMemberCard {group} person={card} onclose={() => (card = null)} />{/if}

<style>
  .panel { --rh-shift: 2.5px; position: relative; max-width: 100%; height: 100%; flex: none; display: flex; flex-direction: column; background: var(--panel-right, var(--bg-1)); border-left: 5px solid transparent; min-height: 0; }
  .panel.embedded { width: 100%; border-left: 0; flex: 1; }
  .panel::before { content: ''; position: absolute; left: -5px; top: 0; bottom: 0; width: 5px; background: var(--panel-divider, rgb(0 0 0 / 0.4)); backdrop-filter: blur(var(--panel-blur, 10px)); pointer-events: none; }
  .panel.embedded::before { display: none; }
  header { height: var(--header-h); flex: none; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 16px; border-bottom: 1px solid var(--line); color: var(--text-dim); background-color: color-mix(in srgb, var(--panel-right, var(--bg-1)) var(--panel-solid, 100%), transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); }
  h2 { flex: 1; min-width: 0; margin: 0; font-size: 15px; font-weight: 650; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 8px; }
  h3 { font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-faint); margin: 14px 8px 6px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 10px; padding: 4px 8px; min-height: 40px; }
  li:hover { background: var(--bg-hover); }
  li { cursor: pointer; }
  /* The row's box follows the roundness setting, like the rows of a server's lists */
  :global(:root[data-rounded]) li { border-radius: var(--r-item) !important; }
  li.offline { opacity: 0.6; }
  .face { position: relative; flex: none; display: inline-flex; }
  .pip { position: absolute; right: -2px; bottom: -2px; width: 10px; height: 10px; border-radius: 50%; background: var(--text-faint); border: 2px solid var(--panel-right, var(--bg-1)); }
  .pip.on { background: var(--success); }
  .who { min-width: 0; flex: 1; display: flex; flex-direction: column; line-height: 1.3; }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { font-size: 12px; color: var(--text-dim); }
  .hint { margin: 10px 8px; font-size: 13px; color: var(--text-dim); }
  /* Opens right above the buttons, as a pop-up: it follows the windows' roundness, transparency, darkness and blur (rounded.css, glass.css: .pop) */
  /* The buttons under the list: a bar of the same glass as the one under a server's channel list (see rounded.css for its corners) */
  .foot { position: relative; flex: none; display: flex; flex-wrap: wrap; gap: 8px; padding: 8px; background-color: var(--glass-0, transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); border-top: 1px solid var(--line); }
  .foot .btn { flex: 1 1 0; }
</style>
