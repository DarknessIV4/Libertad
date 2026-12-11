<script lang="ts">
  // A drop-down list drawn here instead of the browser's own: the list is as wide as the box, a long name ends in "..." instead of
  // widening it, and the corners follow Rounded edges. Used where a <select> would have been.
  type Opt = { value: string; label: string; disabled?: boolean };
  let { id, value, options, onchange, disabled = false, label }: {
    id?: string; value: string; options: Opt[]; onchange: (value: string) => void; disabled?: boolean; label?: string;
  } = $props();

  let open = $state(false);
  let up = $state(false);
  // Where the list is drawn: in the page's top layer, under (or over) the box, so no card or panel can cut it off or cover it
  let box = $state({ left: 0, top: 0, bottom: 0, width: 0, room: 260 });
  const portal = (node: HTMLElement) => { document.body.appendChild(node); return { destroy: () => node.remove() }; };
  function place() {
    const r = root.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const need = Math.min(260, options.length * 34 + 10);
    up = below < need && above > below;
    box = { left: r.left, top: r.bottom + 4, bottom: window.innerHeight - r.top + 4, width: r.width, room: Math.max(120, Math.min(260, up ? above : below)) };
  }
  let active = $state(0);
  let root: HTMLElement;
  let face: HTMLButtonElement;
  let list = $state<HTMLElement>();
  const current = $derived(options.find(o => o.value === value));
  const listId = `dd-${Math.random().toString(36).slice(2, 9)}`;

  function show() {
    if (disabled) return;
    place();
    active = Math.max(0, options.findIndex(o => o.value === value));
    open = true;
  }
  const close = () => { open = false; };
  function pick(o: Opt) {
    if (o.disabled) return;
    close();
    face.focus();
    if (o.value !== value) onchange(o.value);
  }
  function step(d: number) {
    for (let n = 1; n <= options.length; n++) {
      const i = (active + d * n + options.length * n) % options.length;
      if (!options[i].disabled) { active = i; return; }
    }
  }
  function keys(e: KeyboardEvent) {
    if (disabled) return;
    if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) show(); else step(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Home' || e.key === 'End') {
      if (open) { e.preventDefault(); active = e.key === 'Home' ? 0 : options.length - 1; }
    } else if ((e.key === 'Enter' || e.key === ' ') && open) {
      e.preventDefault();
      if (options[active]) pick(options[active]);
    } else if (e.key === 'Tab') close();
  }
  // The page scrolling under it carries the list along; resizing closes it
  $effect(() => {
    if (!open) return;
    const move = () => place();
    window.addEventListener('scroll', move, true);
    window.addEventListener('resize', close);
    return () => { window.removeEventListener('scroll', move, true); window.removeEventListener('resize', close); };
  });
  // The list follows the arrow keys
  $effect(() => {
    if (open && list) list.children[active]?.scrollIntoView({ block: 'nearest' });
  });
</script>

<svelte:window onpointerdown={e => { if (open && !root.contains(e.target as Node) && !list?.contains(e.target as Node)) close(); }} />

<div class="dd" bind:this={root}>
  <button type="button" {id} class="face" bind:this={face} role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-controls={listId} aria-label={label}
    {disabled} onclick={() => (open ? close() : show())} onkeydown={keys}>
    <span class="txt">{current?.label ?? ''}</span>
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5l3.5 3.5 3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" /></svg>
  </button>
  {#if open}
    <ul id={listId} class="list" class:up role="listbox" bind:this={list} use:portal
      style:left="{box.left}px" style:width="{box.width}px" style:max-height="{box.room}px" style:top={up ? 'auto' : `${box.top}px`} style:bottom={up ? `${box.bottom}px` : 'auto'}>
      {#each options as o, i (o.value)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li role="option" aria-selected={o.value === value} aria-disabled={o.disabled} class:sel={o.value === value} class:act={i === active} class:off={o.disabled}
          title={o.label} onpointerenter={() => { if (!o.disabled) active = i; }} onclick={() => pick(o)}>{o.label}</li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .dd { position: relative; width: 100%; min-width: 0; }
  .face {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; text-align: left;
    font: inherit; line-height: 18px; color: var(--text); background: var(--bg-0); border: 1px solid var(--line-strong);
    padding: 8px 10px; cursor: pointer; text-transform: none; letter-spacing: 0; font-weight: 400;
    transition: border-color 120ms var(--ease), box-shadow 120ms var(--ease);
  }
  .face svg { flex: none; color: var(--text-dim); transition: transform 120ms var(--ease); }
  .face[aria-expanded='true'] svg { transform: rotate(180deg); }
  .face:hover:not(:disabled) { border-color: color-mix(in srgb, var(--line), var(--text) 22%); }
  .face:focus-visible, .face[aria-expanded='true'] { outline: none; border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .face:disabled { opacity: 0.5; cursor: default; }
  .txt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .list {
    position: fixed; z-index: 100000; margin: 0; padding: 4px; list-style: none; box-sizing: border-box;
    overflow-y: auto; background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  }
  li { padding: 7px 10px; cursor: pointer; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  li.act { background: var(--bg-hover); }
  li.sel { font-weight: 650; box-shadow: inset 2px 0 0 var(--accent); }
  li.off { opacity: 0.45; cursor: default; }
  /* app.css squares every corner with !important, so the rounded ones carry it too. The box is a pill like the other fields, the list a menu */
  :global(:root[data-rounded]) .face { border-radius: var(--r-pill) !important; }
  :global(:root[data-rounded]) .list { border-radius: var(--r-menu) !important; }
  :global(:root[data-rounded]) li { border-radius: var(--r-item) !important; }
</style>
