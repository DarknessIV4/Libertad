<script lang="ts">
  // A friend's profile card: the picture, banner, card background and description they send over the friend
  // network (see p2p.svelte.ts), so it needs no server and shows what was kept even when they are away.
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import MediaFill from './MediaFill.svelte';
  import { confirmLinks } from '../lib/confirm-link.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { renderIncoming } from '../lib/html.ts';
  import { anchoredCard, type CardAnchor, type Placement } from '../lib/anchored-card.ts';

  // at: where it was clicked. With it the card opens beside that, as a server's profile card does, and a click outside closes it;
  // without it (the Friends window, the call bar) it is a dialog in the middle of the window over a dimmed scrim.
  // roles: given when the card is opened inside a group (the person's roles in that group, shown under the name); nothing elsewhere
  let { friendKey, onclose, at, roles = [] }: { friendKey: string; onclose: () => void; at?: CardAnchor; roles?: { name: string; color?: string }[] } = $props();
  let placed = $state<Placement | null>(null);

  const friend = $derived(p2p.state.friends.find(f => f.key === friendKey));
  const prof = $derived(p2p.profileOf(friendKey));
  const name = $derived(friend ? friend.name || `${friend.key.slice(0, 8)}…` : '');
  const comment = $derived(prof?.text ? renderIncoming(prof.text, store.trustedHosts).html : '');
  const inCall = $derived(!!p2p.call || !!p2p.group);

  const banner = $derived(prof?.banner ?? null);
  const bannerStyle = $derived(banner?.kind === 'image' ? undefined : `background-color: ${banner?.kind === 'color' ? banner.color : 'transparent'}`);
  // A card background picture that covers the card too: under the banner, or all of it (banner included)
  const skin = $derived(prof?.profile && (prof.profile.kind === 'image' || prof.profile.kind === 'color') && prof.profile.scope ? prof.profile : null);

  // Only a card opened from a click is placed beside it
  function place(node: HTMLElement, o: { at?: CardAnchor; onplace: (p: Placement) => void; onclose: () => void }) {
    return o.at ? anchoredCard(node, { at: o.at, onplace: o.onplace, onclose: o.onclose }) : undefined;
  }

  // Gone when the friend is
  $effect(() => { if (!friend) onclose(); });
  const call = () => { onclose(); void p2p.callFriend(friendKey); };
</script>

<!-- Before the Friends window's own Escape, so Escape closes only the card -->
<svelte:window onkeydowncapture={e => { if (e.key === 'Escape') { e.stopPropagation(); onclose(); } }} />

{#if friend}
  {#if !at}<div class="scrim" role="presentation" onmousedown={onclose}></div>
  {:else if placed?.sheet}<button class="scrim" aria-label="Close" onclick={onclose}></button>{/if}
  <div class="card" class:beside={!!at} class:sheet={!!placed?.sheet} class:skinned={skin?.scope === 'whole'} role="dialog" aria-label="Profile of {name}"
    style={at ? (placed && !placed.sheet ? `left:${placed.x}px;top:${placed.y}px` : placed ? undefined : 'visibility:hidden') : undefined}
    use:place={{ at, onplace: pl => (placed = pl), onclose }}>
    {#if skin?.scope === 'whole'}{#if skin.kind === 'color'}<div class="fill" style:background-color={skin.color}></div>{:else}<MediaFill class="fill" view={skin} />{/if}{/if}
    <div class="banner" style={skin?.scope === 'whole' ? undefined : bannerStyle}>
      {#if skin?.scope !== 'whole' && banner?.kind === 'image'}<MediaFill class="fill" view={banner} />{/if}
    </div>
    <div class="lower" class:skinned={skin?.scope === 'under'}>
      {#if skin?.scope === 'under'}{#if skin.kind === 'color'}<div class="fill" style:background-color={skin.color}></div>{:else}<MediaFill class="fill" view={skin} />{/if}{/if}
      <div class="top">
        <span class="pic"><Avatar name={name} size={80} src={p2p.avatarOf(friendKey)} /></span>
      </div>
      <div class="body">
        <h3>{name}</h3>
        {#if roles.length}<p class="roles">{#each roles as c (c.name)}<span class="rchip" style:--c={c.color} title="Role in this group: {c.name}">{c.name}</span>{/each}</p>{/if}
        <p class="sub">
          <span class="state"><span class="pip" class:on={friend.online}></span>{friend.status === 'pending' ? 'Waiting for them to accept' : friend.online ? 'Online' : 'Offline'}</span>
        </p>
        <div class="box">
          <h4>Description</h4>
          {#if comment}<div class="html" use:confirmLinks>{@html comment}</div>
          {:else}<p class="dim">{prof ? 'No description.' : 'Their profile arrives when you are both online.'}</p>{/if}
        </div>
        <div class="actions">
          {#if friend.status === 'friend'}
            <button class="btn primary" disabled={!friend.online || inCall} onclick={call}><Icon name="phone" size={16} />Call</button>
          {/if}
          <button class="btn" onclick={onclose}>Close</button>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Above the Friends window (100) and the call bar (120), under menus (200) */
  .scrim { position: fixed; inset: 0; z-index: 130; background: rgb(0 0 0 / 0.5); }
  .card {
    position: fixed; z-index: 131; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(320px, calc(100vw - 16px)); max-height: calc(100vh - 16px); overflow-y: auto;
    background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-modal);
  }
  /* Opened from a click (at): beside it like a server's profile card, nothing dimmed. A narrow window shows it as a sheet. */
  .card.beside { left: 0; top: 0; transform: none; width: 320px; animation: card-in 120ms var(--ease); }
  .card.beside.sheet { left: 0; right: 0; top: auto; bottom: 0; width: auto; max-height: 85vh; border-bottom: 0; padding-bottom: env(safe-area-inset-bottom); }
  @keyframes card-in { from { opacity: 0; } }
  .card.skinned, .lower.skinned { isolation: isolate; }
  .lower { position: relative; }
  .fill { position: absolute; inset: 0; z-index: -1; }
  .card :global(.fill) { position: absolute; inset: 0; z-index: -1; }
  .card.skinned .banner { background: none; }
  .card.skinned h3, .card.skinned .sub, .lower.skinned h3, .lower.skinned .sub { text-shadow: 0 1px 3px rgb(0 0 0 / 0.75); color: #fff; }
  .card.skinned .sub, .lower.skinned .sub { color: rgb(255 255 255 / 0.8); }
  .banner { position: relative; height: 128px; overflow: hidden; isolation: isolate; }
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
  .html { max-height: 220px; overflow-y: auto; font-size: 14px; overflow-wrap: anywhere; user-select: text; }
  .html :global(p) { margin: 0 0 6px; }
  .html :global(img) { max-width: 100%; }
  .dim { margin: 0; font-size: 14px; color: var(--text-dim); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
</style>
