<script lang="ts">
  // The steps taken after a stream failed to connect: the STUN servers rated, the one switched to, the reconnect (lib/share.svelte.ts)
  import { share } from '../lib/share.svelte.ts';
  let { session }: { session: number } = $props();
  const note = $derived(share.stunNotes[session]);
</script>

{#if note?.lines.length}
  <span class="stun-note" role="status">
    {#each note.lines as line}<span class="ln">{line}</span>{/each}
    {#if note.busy}<span class="ln">...</span>{/if}
  </span>
{/if}

<style>
  .stun-note { display: block; margin-top: 10px; font-size: 12px; opacity: 0.85; }
  .ln { display: block; margin-top: 2px; }
</style>
