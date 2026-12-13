<script lang="ts">
  import Modal from './Modal.svelte';

  let { title, label, confirm, cancel = 'Cancel', danger = false, input = 'text', initial = '', text = '', maxlength, option, onsubmit, onclose }:
    { title: string; label: string; confirm: string; cancel?: string; danger?: boolean; input?: 'text' | 'password' | 'multiline' | 'none'; initial?: string;
      text?: string; maxlength?: number; option?: { label: string; note?: string; initial: boolean }; onsubmit: (value: string, option?: boolean) => void; onclose: () => void } = $props();

  // svelte-ignore state_referenced_locally
  let value = $state(initial);
  // svelte-ignore state_referenced_locally
  let checked = $state(option?.initial ?? false);
</script>

<Modal {title} {onclose}>
  <form id="prompt" onsubmit={e => { e.preventDefault(); onsubmit(value, option ? checked : undefined); onclose(); }}>
    {#if text}<p>{text}</p>{/if}
    {#if option}
      <label class="opt"><input type="checkbox" bind:checked /> {option.label}</label>
      {#if option.note}<p class="note">{option.note}</p>{/if}
    {/if}
    {#if input !== 'none'}
      <label for="p-val">{label}</label>
      <!-- svelte-ignore a11y_autofocus -->
      {#if input === 'multiline'}
        <!-- Enter makes a new line, as in the composer; Ctrl or Cmd with Enter saves -->
        <textarea id="p-val" bind:value rows="4" maxlength={maxlength} autofocus
          onkeydown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit(); } }}></textarea>
      {:else}
        <input id="p-val" type={input} bind:value autofocus autocomplete="off" />
      {/if}
    {/if}
  </form>
  {#snippet footer()}
    <button class="btn" onclick={onclose}>{cancel}</button>
    <button class="btn" class:primary={!danger} class:danger type="submit" form="prompt">{confirm}</button>
  {/snippet}
</Modal>

<style>
  p { color: var(--text-dim); white-space: pre-line; overflow-wrap: anywhere; }
  textarea { width: 100%; resize: vertical; min-height: 80px; max-height: 40vh; line-height: 1.4; font: inherit; }
  .opt { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; color: var(--text); margin-top: 12px; }
  .note { margin-top: 6px; font-size: 13px; }
</style>
