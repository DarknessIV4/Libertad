<script lang="ts">
  import { ui } from '../lib/ui.svelte.ts';
  import ShareSoundPanel from './ShareSoundPanel.svelte';

  // The sound of the screen share, as a popup over the app (right-click, or hold on a phone, the screen button while sharing)
  const q = $derived(ui.shareSound!);
  let el: HTMLDivElement | undefined = $state();
  let pos = $state({ x: 0, y: 0 });

  // Open above the button it came from, kept on screen; placed again when the content changes size
  $effect(() => {
    if (!el) return;
    const target = el;
    const place = () => {
      const r = target.getBoundingClientRect();
      pos = {
        x: Math.max(8, Math.min(q.x - r.width / 2, window.innerWidth - r.width - 8)),
        y: Math.max(8, q.y - r.height - 8)
      };
    };
    place();
    const watch = new ResizeObserver(place);
    watch.observe(target);
    return () => watch.disconnect();
  });

  const close = () => (ui.shareSound = null);
</script>

<svelte:window onkeydown={e => { if (e.key === 'Escape') close(); }} onresize={close} />

<div class="catcher" role="presentation" onmousedown={close} oncontextmenu={e => { e.preventDefault(); close(); }}></div>
<div class="pop" bind:this={el} style:left="{pos.x}px" style:top="{pos.y}px"><ShareSoundPanel onclose={close} /></div>

<style>
  .catcher { position: fixed; inset: 0; z-index: 200; }
  .pop { position: fixed; z-index: 201; width: 260px; max-width: calc(100vw - 16px); background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); }
</style>
