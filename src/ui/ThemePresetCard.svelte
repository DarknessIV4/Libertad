<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import PresetMock from './PresetMock.svelte';
  import { themePresets, type ThemePreset, type PresetMedia } from '../lib/theme-presets.svelte.ts';
  import { THEMES } from '../lib/settings.svelte.ts';

  let { p, busy, onapply, onrename, onreplace, ondelete }:
    { p: ThemePreset; busy: boolean; onapply: () => void; onrename: () => void; onreplace: () => void; ondelete: () => void } = $props();

  // The preset's background files, drawn in the small preview and the larger one; given back when the card goes
  let media = $state.raw<PresetMedia>({});
  let gone = false;
  onMount(() => {
    // svelte-ignore state_referenced_locally
    const id = p.id;
    void themePresets.media(id).then(m => { if (gone) themePresets.revokeMedia(m); else media = m; });
  });
  onDestroy(() => { gone = true; themePresets.revokeMedia(media); });

  const themeName = (id: string) => (id === 'custom' ? 'Custom' : THEMES.find(t => t.id === id)?.name ?? id);
  // A line under the name: the color scheme, and how many backgrounds it brings
  const note = $derived.by(() => {
    const n = Object.keys(p.bgs).length + (p.custom && Object.keys(p.custom.panelColors).length ? 1 : 0) + (p.homeColor ? 1 : 0);
    return n ? `${themeName(p.theme)}, ${n} ${n === 1 ? 'background' : 'backgrounds'}` : themeName(p.theme);
  });

  // The login screen has a background of its own (a picture or a color)
  const hasLogin = $derived(!!p.bgs.home || !!p.homeColor);
  // ...and it is not the very same picture the server has
  const sameAsServer = $derived.by(() => {
    const a = p.bgs.home, b = p.bgs.whole, ma = media.home, mb = media.whole;
    if (!a || !b || !ma || !mb) return false;
    return a.mime === b.mime && a.darkness === b.darkness && a.blur === b.blur && ma.size === mb.size && JSON.stringify(a.crop) === JSON.stringify(b.crop)
      && !p.bgs.left && !p.bgs.middle && !p.bgs.right;
  });

  // A bigger preview after the pointer rests on the card for a second
  let tip = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let card = $state<HTMLDivElement>();
  let tipEl = $state<HTMLDivElement>();
  let pos = $state({ x: 0, y: 0 });
  function enter() { clearTimeout(timer); timer = setTimeout(() => { tip = true; }, 1000); }
  function leave() { clearTimeout(timer); tip = false; }
  onDestroy(() => clearTimeout(timer));

  // Beside the card on the side with room, level with its top, kept inside the window
  $effect(() => {
    if (!tip || !card || !tipEl) return;
    const r = card.getBoundingClientRect(), w = tipEl.offsetWidth, h = tipEl.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight, EDGE = 8, GAP = 10;
    let x = r.right + GAP;
    if (x + w > vw - EDGE) x = r.left - GAP - w;
    if (x < EDGE) x = Math.max(EDGE, Math.min((vw - w) / 2, vw - w - EDGE));
    pos = { x, y: Math.max(EDGE, Math.min(r.top, vh - h - EDGE)) };
  });

  // Out of the dialog, so its edges do not cut the preview
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return { destroy() { node.remove(); } };
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="preset" bind:this={card} role="group" aria-label={p.name} onmouseenter={enter} onmouseleave={leave} onmousedown={leave}>
  <button class="apply" disabled={busy} onclick={onapply} aria-label="Apply preset {p.name}" title="Apply this preset">
    <!-- The small preview is the start screen when the preset has a background for it, else the server -->
    <PresetMock {p} {media} view={hasLogin ? 'login' : 'app'} />
    <span class="name">{p.name}</span>
    <span class="note">{note}</span>
  </button>
  <div class="pact">
    <button disabled={busy} onclick={onrename}>Rename</button>
    <button disabled={busy} onclick={onreplace} title="Replace this preset with what you have now">Replace</button>
    <button class="rm" onclick={ondelete}>Delete</button>
  </div>
</div>

{#if tip}
  <div class="tip" use:portal bind:this={tipEl} style:left="{pos.x}px" style:top="{pos.y}px" role="tooltip">
    {#if hasLogin && !sameAsServer}
      <figure>
        <figcaption>Login screen</figcaption>
        <PresetMock {p} {media} big view="login" />
      </figure>
      <figure>
        <figcaption>Server</figcaption>
        <PresetMock {p} {media} big />
      </figure>
    {:else}
      <figure>
        <figcaption>{hasLogin ? 'Login screen and server' : p.name}</figcaption>
        <PresetMock {p} {media} big />
      </figure>
    {/if}
  </div>
{/if}

<style>
  .preset { display: flex; flex-direction: column; border: 1px solid var(--line); background: var(--bg-0); }
  .apply { display: flex; flex-direction: column; gap: 2px; padding: 8px; text-align: left; border: 0; background: transparent; color: var(--text); }
  .apply:disabled { opacity: 0.6; }
  .name { font-weight: 600; margin-top: 6px; }
  .note { font-size: 12px; color: var(--text-dim); }
  .pact { display: flex; margin-top: auto; border-top: 1px solid var(--line); }
  .pact button { flex: 1; padding: 4px 0; font-size: 12px; border: 0; background: transparent; color: var(--text-dim); }
  .pact button + button { border-left: 1px solid var(--line); }
  .pact button:hover:not(:disabled) { background: var(--accent); color: var(--accent-text); }
  .pact button.rm:hover { background: var(--danger); color: #fff; }
  .pact button:disabled { opacity: 0.45; }
  .tip { position: fixed; z-index: 500; width: 340px; display: flex; flex-direction: column; gap: 10px; padding: 10px; pointer-events: none;
    background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); animation: pop 110ms var(--ease); }
  figure { margin: 0; display: flex; flex-direction: column; gap: 5px; }
  figcaption { font-size: 12px; font-weight: 650; color: var(--text-dim); }
  @keyframes pop { from { opacity: 0; } }
</style>
