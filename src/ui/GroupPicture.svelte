<script lang="ts">
  import { p2p } from '../lib/p2p.svelte.ts';
  import type { P2pGroupImage } from '../core/p2p-wire.ts';

  // A picture of a group message: shown when its bytes are on this computer, a note until then (they may still be on their way from someone)
  let { id, img }: { id: string; img: P2pGroupImage } = $props();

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
  <img class="pic" src={url} alt="Attachment" />
{:else}
  <div class="wait">{img.have ? 'Loading picture…' : 'Picture not here yet'}</div>
{/if}

<style>
  .pic { display: block; max-width: min(100%, 360px); max-height: 280px; background: var(--bg-0); border-radius: 6px; }
  .wait { font-size: 12px; color: var(--text-faint); padding: 8px 0; }
</style>
