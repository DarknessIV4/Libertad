<script lang="ts">
  // The profile card of a person in a group. A friend has the friend card (FriendCard: picture, banner and description from the friend network).
  // Someone who is not a friend has this one: their name and whether they are online, and the button to add them. What it sends is only my own
  // friend code, privately over the group's connection; their friend code is never asked for, kept or shown until they accept (see
  // P2p.requestGroupFriend). A profile is shared between friends, so theirs arrives once they have accepted.
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import FriendCard from './FriendCard.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { memberLabel, memberRoleChips } from '../lib/group-helpers.ts';
  import { anchoredCard, type CardAnchor, type Placement } from '../lib/anchored-card.ts';
  import type { GroupPerson } from '../lib/group-actions.ts';
  import type { P2pSavedGroup } from '../core/p2p-wire.ts';

  // at: where it was clicked; the card opens beside that (see FriendCard)
  let { group, person, onclose, at }: { group: P2pSavedGroup; person: GroupPerson; onclose: () => void; at?: CardAnchor } = $props();
  let placed = $state<Placement | null>(null);

  // Only a card opened from a click is placed beside it
  function place(node: HTMLElement, o: { at?: CardAnchor; onplace: (p: Placement) => void; onclose: () => void }) {
    return o.at ? anchoredCard(node, { at: o.at, onplace: o.onplace, onclose: o.onclose }) : undefined;
  }

  // As the group knows them now (they may have become a friend, or gone offline, while the card is open)
  const member = $derived(group.members.find(m => m.key === person.key));
  const knownCode = $derived(member?.friend ?? person.friend);
  const friendCode = $derived(knownCode && p2p.state.friends.some(f => f.key === knownCode) ? knownCode : '');
  const name = $derived(member ? memberLabel(member) : person.name);
  // Their roles in this group, shown under the name (only here: a card opened anywhere else does not know them)
  const roles = $derived(memberRoleChips(group, person.key));
  const online = $derived(!!member && (member.online || member.self));
  const asked = $derived(p2p.isGroupRequested(person.key));
  const incoming = $derived(p2p.requestFromMember(person.key));
  const ready = $derived(p2p.state.running && online);
  let busy = $state(false);
  let error = $state('');

  // Asks first: the request gives them my friend code, which no member of a group knows until a friend request
  function add() {
    if (busy) return;
    error = '';
    ui.prompt = {
      title: 'Send friend request?', label: '', input: 'none', confirm: 'Send', cancel: 'Cancel',
      text: `This sends your friend code to ${name}, privately over this group's connection (no server is involved). Until now no member of the group could see it. Their friend code stays hidden from you until they accept. Send the request?`,
      onsubmit: async () => { busy = true; error = await p2p.requestGroupFriend(group.id, person.key); busy = false; }
    };
  }
  async function accept() {
    if (!incoming || busy) return;
    busy = true; error = '';
    await p2p.accept(incoming.key);
    busy = false;
  }
</script>

<!-- Before the Friends window's own Escape, so Escape closes only the card (a friend's card does that itself) -->
<svelte:window onkeydowncapture={e => { if (!friendCode && e.key === 'Escape') { e.stopPropagation(); onclose(); } }} />

{#if friendCode}
  <FriendCard friendKey={friendCode} {onclose} {at} {roles} />
{:else}
  {#if !at}<div class="scrim" role="presentation" onmousedown={onclose}></div>
  {:else if placed?.sheet}<button class="scrim" aria-label="Close" onclick={onclose}></button>{/if}
  <div class="card" class:beside={!!at} class:sheet={!!placed?.sheet} role="dialog" aria-label="Profile of {name}"
    style={at ? (placed && !placed.sheet ? `left:${placed.x}px;top:${placed.y}px` : placed ? undefined : 'visibility:hidden') : undefined}
    use:place={{ at, onplace: pl => (placed = pl), onclose }}>
    <div class="banner"></div>
    <div class="lower">
      <div class="top"><span class="pic"><Avatar name={name} size={80} src={null} /></span></div>
      <div class="body">
        <h3>{name}</h3>
        {#if roles.length}<p class="roles">{#each roles as c (c.name)}<span class="rchip" style:--c={c.color} title="Role in this group: {c.name}">{c.name}</span>{/each}</p>{/if}
        <p class="sub"><span class="state"><span class="pip" class:on={online}></span>{online ? 'Online' : 'Offline'}</span><span>Member of {group.name}</span></p>
        <div class="box">
          <h4>Description</h4>
          <p class="dim">Not a friend yet. A profile is shared between friends, so theirs arrives once they accept your friend request.</p>
        </div>
        {#if error}<p class="err" role="alert">{error}</p>{/if}
        <div class="actions">
          {#if incoming}
            <button class="btn primary" disabled={busy || !p2p.state.running} title="They asked to be your friend" onclick={accept}><Icon name="plus" size={16} />Accept friend request</button>
          {:else if asked}
            <button class="btn" disabled title="Waiting for them to accept in their Friends window">Request sent</button>
          {:else}
            <button class="btn primary" disabled={busy || !ready} title={!p2p.state.running ? 'Go online in Friends first' : !online ? 'They have to be online for a request to reach them' : 'Send a friend request'} onclick={add}><Icon name="plus" size={16} />Add Friend</button>
          {/if}
          <button class="btn" onclick={onclose}>Close</button>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  /* The same place and look as the friend card: above the Friends window (100) and the call bar (120), under menus (200) */
  .scrim { position: fixed; inset: 0; z-index: 130; background: rgb(0 0 0 / 0.5); }
  .card {
    position: fixed; z-index: 131; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(320px, calc(100vw - 16px)); max-height: calc(100vh - 16px); overflow-y: auto;
    background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-modal);
  }
  /* Opened from a click (at): beside it like a server's profile card, nothing dimmed. A narrow window shows it as a sheet. */
  .card.beside { left: 0; top: 0; transform: none; width: 320px; animation: card-in 120ms var(--ease); }
  .card.beside.sheet { left: 0; right: 0; top: auto; bottom: 0; width: auto; max-height: 85vh; border-bottom: 0; padding-bottom: env(safe-area-inset-bottom); }
  @keyframes card-in { from { opacity: 0; } }
  .banner { height: 128px; background: var(--bg-3); }
  .lower { position: relative; }
  .top { position: relative; height: 0; padding: 0 16px; }
  .pic { position: absolute; left: 14px; top: -108px; display: flex; border: 4px solid var(--bg-1); background: var(--bg-1); }
  .body { padding: 16px; }
  h3 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.015em; overflow-wrap: anywhere; }
  .roles { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0 0; }
  .rchip { --c: var(--text-dim); display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 7px; line-height: 17px; font-size: 11px; font-weight: 600; color: var(--c); border: 1px solid color-mix(in srgb, var(--c) 65%, transparent); background: color-mix(in srgb, var(--c) 22%, #0b0b0e); border-radius: 4px; }
  :global(:root[data-rounded]) .rchip { border-radius: var(--r-pill) !important; }
  .sub { display: flex; flex-wrap: wrap; gap: 0 10px; margin: 2px 0 0; font-size: 13px; color: var(--text-dim); }
  .state { display: inline-flex; align-items: center; gap: 6px; }
  .pip { width: 9px; height: 9px; border-radius: 50%; background: var(--text-faint); }
  .pip.on { background: var(--success); }
  .box { margin-top: 14px; padding: 10px 12px 12px; background: var(--bg-0); border: 1px solid var(--line); }
  h4 { margin: 0 0 4px; font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-faint); }
  .dim { margin: 0; font-size: 14px; color: var(--text-dim); }
  .err { margin: 10px 0 0; font-size: 13px; color: var(--danger); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
</style>
