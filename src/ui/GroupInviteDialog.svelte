<script lang="ts">
  import Modal from './Modal.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import { memberLabel, myCallIn, mayDo } from '../lib/group-helpers.ts';

  // Invite to a group, in the middle of the window: the members who are not in the call are rung into it, and, where the group's roles
  // allow it, friends who are not in the group yet are brought in (the same as the Invite of the member list used to offer)
  let { id, onclose }: { id: string; onclose: () => void } = $props();

  const group = $derived(groups.byId(id));
  const call = $derived(group ? myCallIn(group) : null);
  const here = $derived(new Set(call?.members.map(m => m.key) ?? []));
  const memberFriends = $derived(new Set((group?.members ?? []).map(m => m.friend).filter(Boolean)));
  const canMembers = $derived((group?.members ?? []).filter(m => !m.self && m.online && !here.has(m.key)));
  const canFriends = $derived(group && mayDo(group, 'invite') ? p2p.state.friends.filter(f => f.status === 'friend' && f.online && !memberFriends.has(f.key)) : []);
  const label = (f: { name: string; key: string }) => f.name || `${f.key.slice(0, 8)}…`;
  const busyElsewhere = $derived(!!p2p.call || (!!p2p.state.group && !call));

  let pickedMembers = $state<string[]>([]);
  let pickedFriends = $state<string[]>([]);
  let rung = $state<number | null>(null);

  async function invite() {
    if (!group) return;
    rung = await p2p.inviteToGroup(group.id, { members: pickedMembers, friends: pickedFriends });
    pickedMembers = []; pickedFriends = [];
    if (rung) onclose();
  }
  // The group is gone (left, or removed from it): nothing to invite to
  $effect(() => { if (!group) onclose(); });
</script>

{#if group}
  <Modal title="Invite to {group.name}" {onclose} width={420}>
    {#if !p2p.state.running}
      <p class="hint">You are offline, so nobody shows as online. Go online in Friends.</p>
    {:else if busyElsewhere}
      <p class="hint">You are in another call. Leave it to ring people into this group.</p>
    {:else}
      {#if canMembers.length}<h4>Members not in the call</h4>
        {#each canMembers as m (m.key)}<label class="check"><input type="checkbox" value={m.key} bind:group={pickedMembers} /> {memberLabel(m)}</label>{/each}
      {/if}
      {#if canFriends.length}<h4>Friends</h4>
        {#each canFriends as f (f.key)}<label class="check"><input type="checkbox" value={f.key} bind:group={pickedFriends} /> {label(f)}</label>{/each}
      {/if}
      {#if !canMembers.length && !canFriends.length}<p class="hint">Nobody who is online is left to ring.</p>{/if}
      {#if rung === 0}<p class="hint">Nobody could be rung (the call is full, or they are not online).</p>{/if}
    {/if}
    {#snippet footer()}
      <button class="btn" onclick={onclose}>Cancel</button>
      <button class="btn primary" disabled={(!pickedMembers.length && !pickedFriends.length) || busyElsewhere || !p2p.state.running} onclick={invite}>Ring</button>
    {/snippet}
  </Modal>
{/if}

<style>
  h4 { font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-dim); margin: 8px 0 4px; }
  h4:first-child { margin-top: 0; }
  .check { display: flex; align-items: center; gap: 8px; padding: 4px 0; color: var(--text); }
  .hint { margin: 0; font-size: 13px; color: var(--text-dim); }
</style>
