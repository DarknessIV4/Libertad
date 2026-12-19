<script lang="ts">
  import { stickers } from '../lib/stickers.svelte.ts';

  // A sticker's picture, taken from the local store
  let { id }: { id: string } = $props();
  let url = $state('');
  $effect(() => {
    const mine = id;
    url = '';
    void stickers.url(mine).then(u => { if (mine === id) url = u; });
  });
</script>

{#if url}<img src={url} alt="" draggable="false" />{/if}

<style>
  img { width: 100%; height: 100%; object-fit: contain; display: block; }
</style>
