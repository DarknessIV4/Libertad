<script lang="ts">
  import Avatar from './Avatar.svelte';
  import MediaFill from './MediaFill.svelte';
  import { stills } from '../lib/still.svelte.ts';
  import { ownCard, ownBanner, cardSource } from '../lib/banner.svelte.ts';
  import { offlineName, offlineAvatar } from '../lib/offline-self.ts';

  // Your user card as others see it in a voice channel, a group call or a server: the tile in the middle with your picture,
  // your name and what is behind you. The background is the same one the stage uses for you: a card background of your
  // own, else the picture of your profile card (if the card follows it), else your banner.
  const bg = $derived(ownCard.view() ?? cardSource.view() ?? ownBanner.view());
</script>

<div class="tile usercard" role="img" aria-label="Your user card in a call or on a server">
  {#if bg?.kind === 'color'}
    <span class="card-bg" style:background-color={bg.color} aria-hidden="true"></span>
  {:else if bg?.kind === 'image'}
    <MediaFill class="card-bg" view={bg} crop={bg.mime.startsWith('video/') ? null : stills.crop(bg)} />
  {/if}
  <Avatar name={offlineName()} size={64} src={offlineAvatar()} />
  <span class="who">{offlineName()}</span>
</div>

<style>
  .tile { position: relative; width: 100%; max-width: 340px; height: 150px; display: flex; align-items: center; justify-content: center; overflow: hidden; isolation: isolate; background: var(--bg-2); border: 2px solid transparent; outline: 1px solid var(--line-strong); outline-offset: -1px; }
  .tile :global(.card-bg) { position: absolute; inset: 0; z-index: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
  .tile :global(.avatar) { position: relative; z-index: 1; }
  .who { position: absolute; z-index: 1; left: 4px; bottom: 4px; max-width: calc(100% - 8px); padding: 1px 6px; font-size: 12px; font-weight: 600; color: #fff; background: rgb(0 0 0 / 0.6); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
