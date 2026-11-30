<script lang="ts">
  import Modal from './Modal.svelte';
  import PairBar from './PairBar.svelte';
  import type { PairProgress } from '../lib/pair.ts';

  // Shown on the computer once both devices are connected: what is being sent to the phone, and how far it is
  let { name, progress, error, onclose, onback }:
    { name: string; progress: PairProgress; error: string; onclose: () => void; onback: () => void } = $props();
</script>

<Modal title={`Sending: ${name}`} {onclose} width={460}>
  <PairBar {progress} {error} />
  {#if error}<p class="error">{error} You can start again.</p>{/if}
  {#snippet footer()}
    {#if error}<button class="btn" onclick={onback}>Back</button>{/if}
    <button class="btn primary" onclick={onclose}>{progress.stage === 'done' || error ? 'Done' : 'Cancel'}</button>
  {/snippet}
</Modal>

<style>
  .error { margin: 10px 0 0; color: var(--danger); overflow-wrap: anywhere; }
</style>
