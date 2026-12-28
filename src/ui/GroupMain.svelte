<script lang="ts">
  import Icon from './Icon.svelte';
  import GroupStage from './GroupStage.svelte';
  import GroupLog from './GroupLog.svelte';
  import { dropFiles } from '../lib/drop-files.ts';
  import GroupComposer from './GroupComposer.svelte';
  import { groups } from '../lib/groups.svelte.ts';
  import { groupLine, chatTitle } from '../lib/group-helpers.ts';
  import { chatDock, isChatEmpty } from '../lib/chat-dock.svelte.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { customBackgroundItems } from '../lib/custom-bg-menu.ts';
  import type { P2pSavedGroup } from '../core/p2p-wire.ts';

  // The middle of a group, laid out like a server's chat: the header, the people of the call across the top, the messages, the box to write in
  // docked: the chat sits on the right (see GroupChatPanel); this is then the people of the call alone, filling the middle
  let { group, showMenu, onmenu, onpanel, docked = false, callTimer = false }: { group: P2pSavedGroup; showMenu: boolean; onmenu: () => void; onpanel: () => void; docked?: boolean; callTimer?: boolean } = $props();

  // What is on screen is seen: the messages that came in while it was are marked read
  $effect(() => {
    groups.setVisible(!document.hidden);
    const on = () => groups.setVisible(!document.hidden);
    document.addEventListener('visibilitychange', on);
    return () => { document.removeEventListener('visibilitychange', on); groups.setVisible(false); };
  });
  let composer = $state<ReturnType<typeof GroupComposer>>();
  // The chat channel on screen ('' : the group's own Chat)
  const chName = $derived(chatTitle(group, groups.textChannel(group.id)));
</script>

<!-- Right-click on the empty places of the chat (not on a message, a button or the message box): the custom background, for this computer -->
<section class="chat" aria-label="Group chat" use:dropFiles={(f: File[]) => { if (!docked) composer?.dropped(f); }} onpointerdown={e => { if (!docked) chatDock.pointerDown(e); }}
  oncontextmenu={e => { if (!e.defaultPrevented && (isChatEmpty(e.target) || (e.target instanceof Element && e.target.matches('.stage, .stage > header, .stage .liner, .stage .tiles, .stage .row, .stage .keys, .composer')))) menu.show(e, customBackgroundItems('middle')); }}>
  {#if !docked}
  <header class="cheader">
    {#if showMenu}<button class="icon-btn" onclick={onmenu} aria-label="Open group"><Icon name="menu" /></button>{/if}
    <Icon name="hash" size={20} />
    <h1>{chName || group.name}</h1>
    <span class="topic">{chName ? group.name : groupLine(group)}</span>
    <span class="grow"></span>
    <button class="icon-btn" onclick={onpanel} title="Members" aria-label="Members"><Icon name="users" /></button>
  </header>
  {/if}

  <GroupStage {group} {callTimer} fill={docked} onmembers={showMenu ? onpanel : undefined} />

  {#if !docked}
  <div class="logbox">
    <GroupLog id={group.id}>
      {#snippet empty()}
        <div class="empty">
          <h2>Welcome to {group.name}</h2>
          <p>Everyone in this group holds its key. Any of you can start a call, join one that is on, or ring another member, even one who is not your friend. Messages go straight to whoever is online and are kept on each computer.</p>
        </div>
      {/snippet}
    </GroupLog>
  </div>
  <GroupComposer bind:this={composer} id={group.id} placeholder={chName ? `Message #${chName}` : `Message ${group.name}`} />
  {/if}
</section>

<style>
  .logbox { position: relative; flex: 1 1 0; min-height: var(--chat-min, 200px); display: flex; flex-direction: column; }
  .chat { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; background: var(--panel-middle, var(--bg-2)); border-left: 5px solid transparent; }
  .chat::before { content: ''; position: absolute; left: -5px; top: 0; bottom: 0; width: 5px; background: var(--panel-divider, rgb(0 0 0 / 0.4)); backdrop-filter: blur(var(--panel-blur, 10px)); pointer-events: none; }
  header { height: var(--header-h); flex: none; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 16px; border-bottom: 1px solid var(--line); color: var(--text-faint); background-color: color-mix(in srgb, var(--panel-middle, var(--bg-2)) var(--panel-solid, 100%), transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); }
  h1 { flex: 0 1 auto; max-width: 60%; font-size: 15px; font-weight: 650; margin: 0; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .topic { flex: 1 1 0; font-size: 13px; color: var(--text-dim); padding-left: 12px; margin-left: 4px; border-left: 1px solid var(--line); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .grow { flex: 1; }
  .topic + .grow { flex: 0; }
  @media (max-width: 600px) { .topic { display: none; } h1 { max-width: none; } .topic + .grow { flex: 1; } }
  .empty { padding: 40px 20px 8px; max-width: 640px; }
  .empty h2 { margin: 0 0 6px; font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
  .empty p { margin: 0; color: var(--text-dim); }
</style>
