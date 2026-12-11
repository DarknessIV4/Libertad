<script lang="ts">
  import Modal from './Modal.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';

  let { onclose }: { onclose: () => void } = $props();

  let name = $state('');
  let picked = $state<string[]>([]);
  let busy = $state(false);
  let problem = $state('');
  const friends = $derived(p2p.state.friends.filter(f => f.status === 'friend'));
  const label = (f: { name: string; key: string }) => f.name || `${f.key.slice(0, 8)}…`;

  async function make(e: Event) {
    e.preventDefault();
    const n = name.trim();
    if (!n || busy) return;
    busy = true; problem = '';
    const id = await p2p.createGroup(n, picked);
    busy = false;
    if (!id) { problem = p2p.groupError || 'The group could not be made.'; return; }
    groups.open(id);
    onclose();
  }
</script>

<Modal title="New group" {onclose}>
  <form id="newgroup" onsubmit={make}>
    <p class="intro">A group is kept on every member's computer like a server. Each person you call into it keeps it, and any of you can start a call in it later or ring each other, friends or not.</p>
    <label for="g-name">Name</label>
    <!-- svelte-ignore a11y_autofocus -->
    <input id="g-name" bind:value={name} maxlength="48" autocomplete="off" autofocus />
    <fieldset>
      <legend>Call in now (optional)</legend>
      {#each friends as f (f.key)}
        <label class="check"><input type="checkbox" value={f.key} bind:group={picked} disabled={!f.online} /> {label(f)}{f.online ? '' : ' (offline)'}</label>
      {:else}
        <p class="intro">You have no friends yet. The group can still be made, and people can be called in later.</p>
      {/each}
    </fieldset>
    {#if problem}<p class="problem">{problem}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" onclick={onclose}>Cancel</button>
    <button class="btn primary" type="submit" form="newgroup" disabled={!name.trim() || busy}>{picked.length ? `Make group and call (${picked.length})` : 'Make group'}</button>
  {/snippet}
</Modal>

<style>
  .intro { color: var(--text-dim); font-size: 13px; margin: 0 0 12px; }
  fieldset { margin: 14px 0 0; padding: 8px 12px; border: 1px solid var(--line); max-height: 220px; overflow-y: auto; }
  legend { padding: 0 6px; font-size: 12px; color: var(--text-dim); }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; color: var(--text); margin: 4px 0; }
  .problem { color: var(--danger); font-size: 13px; }
</style>
