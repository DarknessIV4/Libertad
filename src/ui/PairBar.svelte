<script lang="ts">
  import type { PairProgress } from '../lib/pair.ts';

  // The progress of handing the additional data from one device to the other: the same on the computer (sending) and on the phone (receiving)
  let { progress, error = '', receiving = false }: { progress: PairProgress; error?: string; receiving?: boolean } = $props();

  const size = (n: number): string => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
  const pct = $derived(progress.stage === 'done' ? 100 : progress.total > 0 ? Math.min(100, Math.floor(progress.sent / progress.total * 100)) : 0);
  // Preparing and saving have no size to count: the bar moves by itself
  const busy = $derived(progress.stage === 'preparing' || progress.stage === 'saving');
  const label = $derived(
    error ? 'The transfer stopped.' :
    receiving ? (
      progress.stage === 'preparing' ? 'Connected. Waiting for the computer to get the data ready...' :
      progress.stage === 'sending' ? `Receiving from the computer: ${size(progress.sent)} of ${size(progress.total)}` :
      progress.stage === 'saving' ? 'Received. Saving it on this phone...' :
      'Done. Everything the computer sent is saved.'
    ) : (
      progress.stage === 'preparing' ? 'Connected. Getting the data ready...' :
      progress.stage === 'sending' ? `Sending to the phone: ${size(progress.sent)} of ${size(progress.total)}` :
      progress.stage === 'saving' ? 'Sent. Waiting for the phone to save it...' :
      'Done. The phone has everything you chose.'
    )
  );
</script>

<p class="label" aria-live="polite">{label}</p>
<div class="track" class:busy={busy && !error} class:fail={!!error} role="progressbar" aria-label="Transfer progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={busy ? undefined : pct}>
  <span style:width="{busy && !error ? 100 : pct}%"></span>
</div>
{#if !error}<p class="pct">{busy ? '' : `${pct}%`}</p>{/if}

<style>
  p { margin: 10px 0 0; }
  .label { color: var(--text); font-size: 14px; }
  .pct { text-align: right; font-size: 13px; color: var(--text-dim); min-height: 1em; }
  .track { height: 8px; margin-top: 14px; background: var(--bg-2); border: 1px solid var(--line); overflow: hidden; }
  .track span { display: block; height: 100%; background: var(--accent, #7c6cff); transition: width 300ms; }
  .track.busy span { width: 35% !important; animation: slide 1.1s ease-in-out infinite alternate; transition: none; }
  .track.fail span { background: var(--danger); }
  @keyframes slide { from { margin-left: 0; } to { margin-left: 65%; } }
  @media (prefers-reduced-motion: reduce) { .track.busy span { animation: none; width: 100% !important; } }
</style>
