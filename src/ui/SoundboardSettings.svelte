<script module lang="ts">
  // Where the soundboard menu was when the window opened, to put it back when it closes
  let back: { x: number; y: number } | null = null;
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { ui } from '../lib/ui.svelte.ts';
  import { soundboardLibrary as lib, type SortKey, type GroupKey } from '../lib/soundboard-library.svelte.ts';

  // The soundboard's settings, a window in the middle of the app (the soundboard menu steps aside and comes back). Only the interface for now:
  // how the songs are ordered, whether the sections are made from the songs' tags instead of the folders, and the order of the sections.
  // Every choice is applied at once.
  untrack(() => { if (ui.soundboardMenu) { back = ui.soundboardMenu; ui.soundboardMenu = null; } });
  function close() {
    ui.soundboardSettings = false;
    if (back) { ui.soundboardMenu = back; back = null; }
  }

  const SORTS: { id: SortKey; label: string }[] = [
    { id: 'name', label: 'Displayed text' }, { id: 'title', label: 'Title' }, { id: 'artist', label: 'Artist' }, { id: 'album', label: 'Album' }
  ];
  const GROUPS: { id: GroupKey; label: string }[] = [
    { id: 'album', label: 'Album' }, { id: 'artist', label: 'Artist' }, { id: 'genre', label: 'Genre' }, { id: 'folder', label: 'Folder' }, { id: 'year', label: 'Year' }
  ];
  const v = $derived(lib.view);
  const top = $derived(lib.sections);
  const modeLabel = $derived(GROUPS.find(g => g.id === lib.mode)?.label ?? 'Folder');

  // The tags are read when the settings need them
  $effect(() => { if (lib.needsTags) void lib.loadTags(lib.allPaths); });
</script>

<Modal title="Soundboard settings" onclose={close} width={480}>
  <h3>Interface</h3>

  <div class="row">
    <label class="lab" for="sbs-sort">Sort by</label>
    <div class="ctl">
      <select id="sbs-sort" value={v.sort} onchange={e => lib.setView({ sort: e.currentTarget.value as SortKey })}>
        {#each SORTS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
      </select>
      <select aria-label="Direction" value={v.desc ? 'desc' : 'asc'} onchange={e => lib.setView({ desc: e.currentTarget.value === 'desc' })}>
        <option value="asc">A-Z</option>
        <option value="desc">Z-A</option>
      </select>
    </div>
  </div>
  <p class="hint">How the songs are ordered inside each section. Title, Artist and Album come from the songs' tags; songs without them go last.</p>

  <div class="row">
    <span class="lab">Group by</span>
    <div class="ctl">
      <select aria-label="Group by" value={v.groupBy} disabled={!v.group} onchange={e => lib.setView({ groupBy: e.currentTarget.value as GroupKey })}>
        {#each GROUPS as g (g.id)}<option value={g.id}>{g.label}</option>{/each}
      </select>
      <label class="sw-row" title={v.group ? 'Group by is on' : 'Group by is off'}>
        <span class="sw"><input type="checkbox" role="switch" aria-label="Group by" checked={v.group} onchange={e => lib.setView({ group: e.currentTarget.checked })} /><span class="track" aria-hidden="true"></span></span>
      </label>
    </div>
  </div>
  <p class="hint">When on, the sections are made from the songs' tags instead of the folders. Songs without that tag are in an Unspecified section. Folder is the usual sections.</p>

  <div class="row head">
    <span class="lab">Sections ordering</span>
    <button class="btn reset" onclick={() => lib.resetOrder()} disabled={!(v.orders[lib.mode]?.length)}>Reset</button>
  </div>
  <p class="hint">The order of the sections for {v.group ? `grouping by ${modeLabel.toLowerCase()}` : 'folders'}; each way of grouping keeps its own order.</p>
  {#if !top.length}
    <p class="empty">No sections yet. Add music to the playlist first.</p>
  {:else}
    <ul class="order">
      {#each top as s, i (s.id)}
        <li>
          <Icon name={s.kind === 'local' ? 'volume' : s.kind === 'group' ? 'list' : s.kind === 'youtube' ? 'watch' : 'folder'} size={14} />
          <span class="name" title={s.name}>{s.name}</span>
          <span class="count">{s.total}</span>
          <button class="icon-btn up" aria-label="Move {s.name} up" title="Move up" disabled={i === 0} onclick={() => lib.moveSection(s.id, -1)}><Icon name="chevron-down" size={14} /></button>
          <button class="icon-btn" aria-label="Move {s.name} down" title="Move down" disabled={i === top.length - 1} onclick={() => lib.moveSection(s.id, 1)}><Icon name="chevron-down" size={14} /></button>
        </li>
      {/each}
    </ul>
  {/if}

  {#snippet footer()}
    <button class="btn primary" onclick={close}>Done</button>
  {/snippet}
</Modal>

<style>
  h3 { margin: 6px 0 10px; font-size: 12px; font-weight: 650; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-faint); }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 12px; }
  .row.head { margin-top: 18px; }
  .lab { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
  .ctl { display: flex; align-items: center; gap: 8px; }
  .ctl select { width: auto; min-width: 120px; }
  .hint { margin: 4px 0 0; font-size: 12px; color: var(--text-dim); }
  .reset { padding: 4px 12px; }
  .empty { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .order { list-style: none; margin: 8px 0 0; padding: 0; max-height: 260px; overflow-y: auto; }
  .order li { display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 2px 4px 2px 8px; font-size: 14px; }
  .order li:hover { background: var(--bg-hover); }
  :global(:root[data-rounded]) .order li { border-radius: var(--r-item); }
  .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { flex: none; font-size: 12px; color: var(--text-dim); }
  .order .icon-btn { flex: none; width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; }
  .order .icon-btn:disabled { opacity: 0.3; }
  .order .up :global(svg) { transform: rotate(180deg); }
  .sw-row { margin: 0; display: flex; align-items: center; cursor: pointer; }
  .sw { --tr: 0px; --kr: 0px; position: relative; flex: none; width: 36px; height: 20px; }
  :global(:root[data-rounded]) .sw { --tr: calc(var(--round, 0) * 10px); --kr: max(1px, calc(var(--round, 0) * 10px - 2px)); }
  .sw input { position: absolute !important; inset: 0; width: 100% !important; height: 100% !important; margin: 0 !important; opacity: 0; cursor: pointer; z-index: 1; }
  .track { position: absolute; inset: 0; background: var(--line-strong, var(--line)); border-radius: var(--tr) !important; transition: background 120ms var(--ease); pointer-events: none; }
  .track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; background: #fff; border-radius: var(--kr) !important; transition: transform 120ms var(--ease); }
  .sw input:checked + .track { background: var(--accent); }
  .sw input:checked + .track::after { transform: translateX(16px); }
  .sw input:focus-visible + .track { outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); outline-offset: 2px; }
</style>
