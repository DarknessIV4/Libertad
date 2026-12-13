<script lang="ts">
  import Icon from './Icon.svelte';
  import GroupLog from './GroupLog.svelte';
  import { dropFiles } from '../lib/drop-files.ts';
  import GroupComposer from './GroupComposer.svelte';
  import ResizeHandle from './ResizeHandle.svelte';
  import { groups } from '../lib/groups.svelte.ts';
  import { chatTitle } from '../lib/group-helpers.ts';
  import { chatDock, isChatEmpty } from '../lib/chat-dock.svelte.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { customBackgroundItems } from '../lib/custom-bg-menu.ts';
  import type { P2pSavedGroup } from '../core/p2p-wire.ts';

  // The group's chat docked on the right, where the member list is (which it hides), like the chat of a server (see ChatPanel)
  let { group }: { group: P2pSavedGroup } = $props();
  const maxW = () => Math.max(280, Math.min(900, Math.round(window.innerWidth * 0.6)));

  // What is on screen is seen: the messages that came in while it was are marked read
  $effect(() => {
    groups.setVisible(!document.hidden);
    const on = () => groups.setVisible(!document.hidden);
    document.addEventListener('visibilitychange', on);
    return () => { document.removeEventListener('visibilitychange', on); groups.setVisible(false); };
  });
  let composer = $state<ReturnType<typeof GroupComposer>>();
  const chName = $derived(chatTitle(group, groups.textChannel(group.id)));
</script>

<aside class="cpanel" aria-label="Group chat" use:dropFiles={(f: File[]) => composer?.dropped(f)} style:width="{chatDock.width}px" onpointerdown={e => chatDock.pointerDown(e)}
  oncontextmenu={e => { if (isChatEmpty(e.target)) menu.show(e, customBackgroundItems('right')); }}>
  <ResizeHandle bind:width={chatDock.width} edge="left" min={280} max={maxW} initial={380} storageKey="libertad.chatPanelWidth" label="Resize chat" />
  <header class="cheader">
    <Icon name="hash" size={20} />
    <h1>{chName || group.name}</h1>
    <span class="grow"></span>
    <button class="icon-btn" onclick={() => chatDock.set('middle')} title="Move the chat back to the middle" aria-label="Move the chat back to the middle"><Icon name="back" /></button>
  </header>
  <div class="logbox">
    <GroupLog id={group.id}>
      {#snippet empty()}
        <div class="empty">
          <h2>Welcome to {group.name}</h2>
          <p>Everyone in this group holds its key. Messages go straight to whoever is online and are kept on each computer.</p>
        </div>
      {/snippet}
    </GroupLog>
  </div>
  <GroupComposer bind:this={composer} id={group.id} placeholder={chName ? `Message #${chName}` : `Message ${group.name}`} />
</aside>

<style>
  .cpanel { --rh-shift: 2.5px; position: relative; max-width: 100%; height: 100%; flex: none; display: flex; flex-direction: column; min-height: 0; background: var(--panel-right, var(--bg-2)); border-left: 5px solid transparent; }
  .cpanel::before { content: ''; position: absolute; left: -5px; top: 0; bottom: 0; width: 5px; background: var(--panel-divider, rgb(0 0 0 / 0.4)); backdrop-filter: blur(var(--panel-blur, 10px)); pointer-events: none; }
  .logbox { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
  header { height: var(--header-h); flex: none; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 16px; border-bottom: 1px solid var(--line); color: var(--text-faint); background-color: color-mix(in srgb, var(--panel-right, var(--bg-2)) var(--panel-solid, 100%), transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); }
  h1 { flex: 0 1 auto; min-width: 0; font-size: 15px; font-weight: 650; margin: 0; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .grow { flex: 1; align-self: stretch; }
  .empty { padding: 28px 16px 8px; }
  .empty h2 { margin: 0 0 6px; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
  .empty p { margin: 0; color: var(--text-dim); }
</style>
