<script lang="ts">
  import { groups } from '../lib/groups.svelte.ts';
  import { memberLabel } from '../lib/group-helpers.ts';
  import { typingLine } from '../lib/typing-line.ts';

  // The small line above a group's message box: who is writing. Names while they fit the width of the box, then only how many.
  let { id }: { id: string } = $props();

  const group = $derived(groups.byId(id));
  const names = $derived((groups.typers[id] ?? []).flatMap(key => {
    const m = group?.members.find(x => x.key === key);
    return m?.self ? [] : [m ? memberLabel(m) : `${key.slice(0, 8)}…`];
  }));

  let row: HTMLDivElement | undefined = $state();
  let ruler: HTMLSpanElement | undefined = $state();
  let width = $state(0);
  $effect(() => {
    if (!row) return;
    const ro = new ResizeObserver(() => { width = row!.clientWidth; });
    ro.observe(row);
    width = row.clientWidth;
    return () => ro.disconnect();
  });

  // The ruler is the same text in the same font, out of sight: what it measures is what is drawn
  const line = $derived.by(() => {
    const w = width, r = ruler;
    if (!r || !names.length) return names.length ? typingLine(names, () => true) : '';
    // Room for the three dots in front
    const room = Math.max(0, w - 28);
    return typingLine(names, text => { r.textContent = text; return r.offsetWidth <= room; });
  });
</script>

<!-- The row keeps its height while nobody writes, so the messages above do not jump when a name comes and goes -->
<div class="typing" bind:this={row} aria-live="polite">
  <span class="ruler" bind:this={ruler} aria-hidden="true"></span>
  {#if line}
    <span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
    <span class="text">{line}</span>
  {/if}
</div>

<style>
  .typing { flex: none; height: 20px; display: flex; align-items: center; gap: 6px; padding: 0 2px; min-width: 0; font-size: 12px; color: var(--text-dim); position: relative; }
  .text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ruler { position: absolute; left: 0; top: 0; visibility: hidden; white-space: nowrap; pointer-events: none; font: inherit; }
  .dots { flex: none; display: inline-flex; align-items: center; gap: 3px; }
  .dots i { width: 4px; height: 4px; border-radius: 50%; background: currentColor; opacity: 0.35; animation: typing-dot 1.2s infinite ease-in-out; }
  .dots i:nth-child(2) { animation-delay: 0.15s; }
  .dots i:nth-child(3) { animation-delay: 0.3s; }
  @keyframes typing-dot { 0%, 60%, 100% { opacity: 0.35; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } }
  @media (prefers-reduced-motion: reduce) { .dots i { animation: none; opacity: 0.7; } }
</style>
