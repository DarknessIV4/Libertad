<script lang="ts">
  import { elapsedOf } from '../lib/time.ts';

  // How long a saved group's call has been on, counted from its start by this device's clock
  let { since }: { since: number } = $props();
  let now = $state(Date.now());
  $effect(() => {
    now = Date.now();
    const id = setInterval(() => { now = Date.now(); }, 500);
    return () => clearInterval(id);
  });
</script>

<span class="timer" title="How long this call has been on">{elapsedOf(now - since)}</span>

<style>
  .timer { flex: none; font-size: 12px; font-weight: 500; color: var(--text-dim); font-variant-numeric: tabular-nums; }
</style>
