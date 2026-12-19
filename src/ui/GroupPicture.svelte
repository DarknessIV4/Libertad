<script lang="ts">
  import { p2p } from '../lib/p2p.svelte.ts';
  import type { P2pGroupImage } from '../core/p2p-wire.ts';

  // A picture of a group message: shown when its bytes are on this computer, a note until then (they may still be on their way from someone)
  let { id, img, sticker = false }: { id: string; img: P2pGroupImage; sticker?: boolean } = $props();

  let url = $state('');
  $effect(() => {
    const have = img.have, h = img.h, mime = img.mime;
    if (!have) { url = ''; return; }
    let made = '';
    let gone = false;
    void p2p.groupImage(id, h).then(b => {
      if (gone || !b) return;
      made = URL.createObjectURL(new Blob([b as BlobPart], { type: mime }));
      url = made;
    });
    return () => { gone = true; if (made) URL.revokeObjectURL(made); };
  });
</script>

{#if url}
  <img class="pic" class:sticker src={url} alt={sticker ? 'Sticker' : 'Attachment'} />
{:else}
  <div class="wait">{img.have ? 'Loading picture…' : 'Picture not here yet'}</div>
{/if}

<style>
  .pic { display: block; max-width: min(100%, 360px); max-height: 280px; background: var(--bg-0); border-radius: 6px; }
  /* A sticker: never larger than STICKER_MAX (src/lib/stickers.svelte.ts) in either direction, a smaller one stays as it is */
  .pic.sticker { max-width: min(100%, 200px); max-height: 200px; width: auto; height: auto; background: none; border-radius: 0; }
  .wait { font-size: 12px; color: var(--text-faint); padding: 8px 0; }
</style>
