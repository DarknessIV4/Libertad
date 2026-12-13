<script lang="ts">
  import Icon from './Icon.svelte';
  import { store, type SavedServer } from '../lib/settings.svelte.ts';
  import { session, sessions } from '../lib/session.svelte.ts';
  import Avatar from './Avatar.svelte';
  import { openProfile } from '../lib/actions.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { OFFLINE_SESSION, offlineName, offlineAvatar } from '../lib/offline-self.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { defaultRooms } from '../lib/default-room.svelte.ts';
  import { desktop } from '../lib/native.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { makeServerIcon } from '../lib/images.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import { groupMenu } from '../lib/group-actions.ts';
  import { notifications } from '../lib/notifications.svelte.ts';

  let { onadd, onedit, onsettings, onbrowse }:
    { onadd: () => void; onedit: (s: SavedServer) => void; onsettings: () => void; onbrowse: () => void } = $props();

  const initials = (label: string) =>
    label.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';

  const stateOf = (id: string) => sessions.byServer(id)?.status ?? 'idle';
  const unreadOf = (id: string) => {
    const s = sessions.byServer(id);
    return s && sessions.activeId !== id ? Object.values(s.unread).reduce((a, b) => a + b, 0) : 0;
  };

  // Drag and drop reordering
  let dragging = $state<string | null>(null);
  let dropIndex = $state<number | null>(null);

  function onDragOver(e: DragEvent, i: number) {
    if (!dragging) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    dropIndex = e.clientY < r.top + r.height / 2 ? i : i + 1;
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    if (dragging && dropIndex !== null) {
      const from = store.servers.findIndex(s => s.id === dragging);
      store.moveServer(dragging, dropIndex > from ? dropIndex - 1 : dropIndex);
    }
    dragging = null;
    dropIndex = null;
  }

  // Icon picked from the tile's context menu
  let iconPicker: HTMLInputElement;
  let iconFor = '';
  async function pickIcon() {
    const file = iconPicker.files?.[0];
    iconPicker.value = '';
    if (file && iconFor) store.setServerIcon(iconFor, await makeServerIcon(file).catch(() => undefined));
  }

  function serverMenu(e: MouseEvent, s: SavedServer, i: number) {
    const state = stateOf(s.id);
    menu.show(e, [
      { header: true, label: s.label },
      state === 'idle'
        ? { label: 'Connect', action: () => sessions.open(s) }
        : { label: 'Disconnect', action: () => sessions.close(s.id) },
      ...(state === 'connected' && sessions.voiceId !== s.id ? [{ label: 'Talk here', action: () => { sessions.select(s.id); sessions.setVoice(sessions.byServer(s.id)!); } }] : []),
      { separator: true, label: '' },
      { label: 'Move up', disabled: i === 0, action: () => store.moveServer(s.id, i - 1) },
      { label: 'Move down', disabled: i === store.servers.length - 1, action: () => store.moveServer(s.id, i + 1) },
      { separator: true, label: '' },
      { label: 'Change icon...', action: () => { iconFor = s.id; iconPicker.click(); } },
      ...(s.icon ? [{ label: 'Remove icon', action: () => store.setServerIcon(s.id, undefined) }] : []),
      { label: 'Clear Default room', disabled: !defaultRooms.has(s.id), action: () => defaultRooms.clear(s.id) },
      { label: 'Edit...', action: () => onedit(s) }
    ]);
  }
</script>

<nav class="rail" aria-label="Servers" ondrop={onDrop} ondragover={e => { if (dragging) e.preventDefault(); }}>
  {#each store.servers as s, i (s.id)}
    {@const state = stateOf(s.id)}
    {@const unread = unreadOf(s.id)}
    {#if dropIndex === i && dragging}<div class="drop-line"></div>{/if}
    <button class="tile" class:active={!groups.activeId && sessions.activeId === s.id} class:live={state === 'connected'}
      class:connecting={state === 'connecting'} class:voice={sessions.voiceId === s.id && state === 'connected'}
      class:dragged={dragging === s.id}
      title="{s.label} ({s.host}){state === 'connected' ? (sessions.voiceId === s.id ? ', voice' : ', connected') : ''}"
      draggable="true"
      ondragstart={e => { dragging = s.id; e.dataTransfer?.setData('text/plain', s.id); if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'; }}
      ondragend={() => { dragging = null; dropIndex = null; }}
      ondragover={e => onDragOver(e, i)}
      onclick={() => { groups.close(); sessions.open(s); }}
      oncontextmenu={e => serverMenu(e, s, i)}>
      {#if s.icon}<img class="icon" src={s.icon} alt="" draggable="false" />{:else}{initials(s.label)}{/if}
      {#if unread}<span class="unread">{unread > 99 ? '99+' : unread}</span>{/if}
    </button>
  {/each}
  {#if desktop}
    {#each groups.list as g (g.id)}
      <button class="tile group" class:active={groups.activeId === g.id} class:live={!!g.call} title="{g.name} (group{g.call ? ', call on' : ''})"
        onclick={() => groups.open(g.id)} oncontextmenu={e => groupMenu(e, g)}>
        {initials(g.name)}
        {#if g.unread && groups.activeId !== g.id}<span class="unread">{g.unread > 99 ? '99+' : g.unread}</span>{/if}
      </button>
    {/each}
  {/if}
  {#if dropIndex === store.servers.length && dragging}<div class="drop-line"></div>{/if}
  <input bind:this={iconPicker} type="file" accept="image/*" hidden onchange={pickIcon} />
  <button class="tile add" title="Add a server" onclick={onadd}><Icon name="plus" /></button>
  {#if desktop}<button class="tile add" title="New group" onclick={() => (ui.newGroup = true)}><Icon name="users" /></button>{/if}
  <!-- The public list and its pings need the desktop app -->
  {#if desktop}<button class="tile add" title="Browse public servers" onclick={onbrowse}><Icon name="globe" /></button>{/if}
  <div class="spacer"></div>
  <button class="tile ghost bell" class:open={notifications.open} aria-label="Notifications{notifications.unreadMentions ? `, ${notifications.unreadMentions} unread mention${notifications.unreadMentions === 1 ? '' : 's'}` : ''}"
    title={notifications.unreadMentions ? `Notifications: ${notifications.unreadMentions} unread mention${notifications.unreadMentions === 1 ? '' : 's'}` : 'Notifications'} onclick={() => notifications.show()}>
    <Icon name="bell" />
    {#if notifications.unreadMentions}
      <span class="mentions"><Icon name="at" size={10} />{notifications.unreadMentions > 99 ? '99+' : notifications.unreadMentions}</span>
    {:else if notifications.unreadAnnouncements}<span class="dot" aria-hidden="true"></span>{/if}
  </button>
  {#if desktop}<button class="tile ghost" title="Friends" onclick={() => (p2p.open = true)}><Icon name="phone" />{#if p2p.requests.length}<span class="badge">{p2p.requests.length}</span>{/if}</button>{/if}
  <button class="tile ghost" title="Settings" onclick={onsettings}><Icon name="settings" /></button>
  <!-- You: your picture and card, also before any server -->
  {#if session.self}
    <button class="tile me" title="Your profile" onclick={e => openProfile(session.self!.session, e.currentTarget)}>
      <Avatar name={session.self.name} size={40} speaking={voice.transmitting} src={session.avatar(session.self.session)} />
    </button>
  {:else}
    <button class="tile me" title="Your profile" onclick={e => openProfile(OFFLINE_SESSION, e.currentTarget)}>
      <Avatar name={offlineName()} size={40} src={offlineAvatar()} />
    </button>
  {/if}
</nav>

<style>
  /* The server you are talking on leads the list, wherever it sits in your own order */
  .tile.voice { order: -1; }
  .tile.group { background: var(--bg-2); border: 1px solid var(--line); }
  .rail {
    width: 68px; flex: none; background-color: var(--glass-rail, var(--glass-0, transparent)); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); display: flex; flex-direction: column;
    align-items: center; gap: 8px; padding: 12px 0; overflow-y: auto;
  }
  .tile {
    position: relative; width: 44px; height: 44px; flex: none; display: flex; align-items: center; justify-content: center;
    background: var(--bg-3); font-weight: 650; font-size: 14px; letter-spacing: 0.02em; transition: background 120ms var(--ease), color 120ms var(--ease);
  }
  .tile:hover { background: var(--accent); color: var(--accent-text); }
  .tile.active { background: var(--accent); color: var(--accent-text); }
  .tile.active::before {
    content: ''; position: absolute; left: -12px; top: 8px; bottom: 8px; width: 4px; background: var(--text);
  }
  .tile.dragged { opacity: 0.4; }
  .badge { position: absolute; top: -4px; right: -4px; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px; background: var(--danger); color: #fff; font-size: 11px; line-height: 16px; text-align: center; }
  .icon { width: 100%; height: 100%; object-fit: cover; display: block; pointer-events: none; }
  /* Connection state: grey dot connecting, green connected, green with ring where voice runs */
  .tile.live::after, .tile.connecting::after {
    content: ''; position: absolute; right: -3px; bottom: -3px; width: 10px; height: 10px;
    background: var(--speaking); border: 2px solid var(--bg-0);
  }
  .tile.connecting::after { background: var(--text-faint); }
  .tile.voice::after { box-shadow: 0 0 0 2px var(--speaking); }
  .unread {
    position: absolute; right: -6px; top: -6px; min-width: 20px; padding: 0 4px; line-height: 16px; text-align: center;
    font-size: 10px; font-weight: 700; letter-spacing: 0; background: var(--danger); color: #fff; border: 2px solid var(--bg-0);
  }
  .drop-line { width: 44px; height: 3px; flex: none; background: var(--accent); margin: -5px 0; }
  .add { color: var(--speaking); background: var(--bg-2); }
  .add:hover { background: var(--speaking); color: var(--bg-0); }
  .ghost { background: transparent; color: var(--text-dim); }
  .ghost:hover { background: var(--bg-3); color: var(--text); }
  .bell.open { background: var(--bg-3); color: var(--text); }
  /* An @ and the number of times you were called, over the bell */
  .mentions { position: absolute; right: -5px; top: -5px; display: inline-flex; align-items: center; gap: 1px; min-width: 20px; height: 18px; padding: 0 4px; font-size: 10px; font-weight: 700; line-height: 1; letter-spacing: 0; background: var(--danger); color: #fff; border: 2px solid var(--bg-0); }
  .mentions :global(svg) { stroke-width: 2.6; }
  .dot { position: absolute; right: 8px; top: 8px; width: 9px; height: 9px; background: var(--accent); border: 2px solid var(--bg-0); }
  .me { background: transparent; }
  .me:hover { background: transparent; }
  .spacer { flex: 1; }
</style>
