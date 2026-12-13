<script lang="ts">
  import Avatar from './Avatar.svelte';
  import MediaFill from './MediaFill.svelte';
  import { confirmLinks } from '../lib/confirm-link.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { renderIncoming } from '../lib/html.ts';
  import { stripBanner, type BannerView } from '../core/banner.ts';
  import { ownBanner, ownProfile, ownAvatar } from '../lib/banner.svelte.ts';
  import { offlineName, offlineAvatar } from '../lib/offline-self.ts';

  // Your profile card as others see it: banner, the lower half or the whole card behind it, picture, name and description.
  // `description` is shown as it is typed, before it is saved.
  let { description }: { description: string } = $props();

  const banner = $derived(ownBanner.view());
  const skin = $derived.by((): BannerView | null => {
    const v = ownProfile.view();
    return v && v.scope ? v : null;
  });
  const html = $derived(description ? renderIncoming(stripBanner(description), store.trustedHosts).html : '');
</script>

{#snippet fill(v: BannerView)}
  <div class="fill">{#if v.kind === 'color'}<span style:background-color={v.color}></span>{:else}<MediaFill view={v} />{/if}</div>
{/snippet}

<div class="card" class:skinned={skin?.scope === 'whole'}>
  {#if skin?.scope === 'whole'}{@render fill(skin)}{/if}
  <div class="banner" style:background-color={banner?.kind === 'color' ? banner.color : undefined}>
    {#if skin?.scope !== 'whole' && banner?.kind === 'image'}{@render fill(banner)}{/if}
  </div>
  <div class="lower" class:skinned={skin?.scope === 'under'}>
    {#if skin?.scope === 'under'}{@render fill(skin)}{/if}
    <div class="top"><span class="pic"><Avatar name={offlineName()} size={80} src={offlineAvatar()} /></span></div>
    <div class="body">
      <h3>{offlineName()}</h3>
      <p class="sub"><span>You</span></p>
      <div class="box">
        <h4>Description</h4>
        {#if html}<div class="html" use:confirmLinks>{@html html}</div>{:else}<p class="dim">No description yet.</p>{/if}
      </div>
    </div>
  </div>
</div>

<style>
  .card { position: relative; width: 100%; max-width: 340px; overflow: hidden; isolation: isolate; background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-modal); }
  .fill { position: absolute; inset: 0; z-index: 0; overflow: hidden; }
  .fill span { display: block; width: 100%; height: 100%; }
  .banner { position: relative; height: 110px; overflow: hidden; isolation: isolate; }
  .lower { position: relative; isolation: isolate; }
  .top { position: relative; height: 0; padding: 0 16px; z-index: 1; }
  .pic { position: absolute; left: 14px; top: -48px; display: flex; border: 4px solid var(--bg-1); background: var(--bg-1); }
  .body { position: relative; z-index: 1; padding: 44px 16px 16px; display: flex; flex-direction: column; gap: 8px; }
  h3 { margin: 0; font-size: 20px; }
  .sub { margin: 0; display: flex; gap: 10px; font-size: 13px; color: var(--text-dim); }
  .box { padding: 10px 12px; background: color-mix(in srgb, var(--bg-0) 70%, transparent); border: 1px solid var(--line); }
  h4 { margin: 0 0 4px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-dim); }
  .html { font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; max-height: 360px; overflow-y: auto; }
  .html :global(img) { max-width: 100%; height: auto; display: inline-block; }
  .html :global(a) { color: var(--link); }
  .dim { margin: 0; font-size: 13px; color: var(--text-dim); }
  .skinned h3, .skinned .sub { text-shadow: 0 1px 3px rgb(0 0 0 / 0.75); color: #fff; }
  .skinned .sub { color: rgb(255 255 255 / 0.8); }
</style>
