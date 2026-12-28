<script module lang="ts">
  // Where the soundboard menu was before the first of the windows in a row opened
  let back: { x: number; y: number } | null = null;
</script>

<script lang="ts">
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { ui } from '../lib/ui.svelte.ts';
  import { soundboardLibrary, type SoundboardLibrary, type PendingFolder } from '../lib/soundboard-library.svelte.ts';

  // A folder was added that has folders under it: which of them to add, and whether they go inside the folder's section (on) or become
  // main sections of their own (off). It sits in the middle of the app, over the soundboard menu, which is put back when this is done.
  // `lib`: the library the folder is being added to (the playlist's, or the effects')
  let { item, lib = soundboardLibrary }: { item: PendingFolder; lib?: SoundboardLibrary } = $props();

  if (ui.soundboardMenu) { back = ui.soundboardMenu; ui.soundboardMenu = null; }
  let chosen = $state<string[]>(item.folders.map(f => f.path));
  let nested = $state(true);

  const finish = (go: boolean) => {
    void lib.confirm(go ? chosen : null, nested);
    if (!lib.pending.length && back) { ui.soundboardMenu = back; back = null; }
  };
  const allOn = $derived(chosen.length === item.folders.length);
  const toggleAll = () => { chosen = allOn ? [] : item.folders.map(f => f.path); };
</script>

<Modal title="Add subfolders" onclose={() => finish(false)} width={440}>
  <p class="intro"><strong>{item.name}</strong> has folders inside it. Choose which ones to add.</p>
  <button class="all" type="button" onclick={toggleAll}>{allOn ? 'Deselect all' : 'Select all'}</button>
  <ul>
    {#each item.folders as f (f.path)}
      <li>
        <label>
          <input type="checkbox" value={f.path} bind:group={chosen} />
          <Icon name="folder" size={14} />
          <span class="name" title={f.path}>{f.name}</span>
          <span class="count">{f.total}</span>
        </label>
      </li>
    {/each}
  </ul>
  {#snippet footer()}
    <label class="sw-row"><span class="sw"><input type="checkbox" role="switch" bind:checked={nested} /><span class="track" aria-hidden="true"></span></span><span>Include subfolders inside the main section</span></label>
    <button class="btn" onclick={() => finish(false)}>Cancel</button>
    <button class="btn primary" onclick={() => finish(true)}>Add</button>
  {/snippet}
</Modal>

<style>
  .intro { margin: 4px 0 8px; font-size: 14px; color: var(--text-dim); }
  .intro strong { color: var(--text); }
  .all { margin: 0 0 4px; font-size: 12px; color: var(--accent); }
  ul { list-style: none; margin: 0; padding: 0; max-height: 280px; overflow-y: auto; }
  li label { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 2px 4px; font-size: 14px; cursor: pointer; }
  li label:hover { background: var(--bg-hover); }
  .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { flex: none; font-size: 12px; color: var(--text-dim); }
  .sw-row { margin-right: auto; display: flex; align-items: center; gap: 10px; font-size: 13px; text-align: left; cursor: pointer; }
  .sw { --tr: 0px; --kr: 0px; position: relative; flex: none; width: 36px; height: 20px; }
  :global(:root[data-rounded]) .sw { --tr: calc(var(--round, 0) * 10px); --kr: max(1px, calc(var(--round, 0) * 10px - 2px)); }
  .sw input { position: absolute !important; inset: 0; width: 100% !important; height: 100% !important; margin: 0 !important; opacity: 0; cursor: pointer; z-index: 1; }
  .track { position: absolute; inset: 0; background: var(--line-strong, var(--line)); border-radius: var(--tr) !important; transition: background 120ms var(--ease); pointer-events: none; }
  .track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; background: #fff; border-radius: var(--kr) !important; transition: transform 120ms var(--ease); }
  .sw input:checked + .track { background: var(--accent); }
  .sw input:checked + .track::after { transform: translateX(16px); }
  .sw input:focus-visible + .track { outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); outline-offset: 2px; }
</style>
