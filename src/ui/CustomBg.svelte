<script lang="ts">
  import { customBg, type Slot } from '../lib/custom-bg.svelte.ts';
  import { streamLite } from '../lib/stream-lite.svelte.ts';
  // One picture, GIF or video filling the box it is in (cropped when the shapes differ), with the
  // darkness and blur chosen for it
  let { slot }: { slot: Slot } = $props();
  const e = $derived(customBg.slots[slot]);
  // A cropped GIF or video: only the chosen part is drawn, and that part fills the box
  const view = $derived.by(() => {
    const c = e.crop;
    if (!c) return undefined;
    const pct = (v: number) => (Math.max(0, v) * 100).toFixed(3) + '%';
    return `inset(${pct(c.y)} ${pct(1 - c.x - c.w)} ${pct(1 - c.y - c.h)} ${pct(c.x)})`;
  });

  // While a stream runs (src/lib/stream-lite.svelte.ts) a moving background stands still: a video is paused on its current picture, and
  // a GIF (or animated WebP or PNG) is drawn once into a canvas that takes its place. Every frame of a moving background behind a
  // see-through panel is a frame the graphics chip draws again, and it is busy with the stream.
  const still = $derived(streamLite.active);
  let video = $state<HTMLVideoElement>();
  let img = $state<HTMLImageElement>();
  let canvas = $state<HTMLCanvasElement>();
  // The picture that was drawn, so a changed file is drawn again
  let drawn = $state('');
  const freeze = $derived(still && e.kind === 'image' && e.animated);

  $effect(() => {
    if (!video) return;
    if (still) video.pause(); else void video.play().catch(() => {});
  });

  $effect(() => {
    if (!freeze || !img || !canvas || !e.url) { drawn = ''; return; }
    const el = img, c = canvas, url = e.url;
    const draw = () => {
      if (!el.naturalWidth) return;
      c.width = el.naturalWidth;
      c.height = el.naturalHeight;
      c.getContext('2d')?.drawImage(el, 0, 0);
      drawn = url;
    };
    if (el.complete) draw(); else el.addEventListener('load', draw, { once: true });
    return () => el.removeEventListener('load', draw);
  });
</script>

{#if e.kind !== 'none' && e.url}
  <div class="bg" aria-hidden="true">
    {#if e.kind === 'image'}
      <img bind:this={img} src={e.url} alt="" draggable="false" class:hide={freeze && drawn === e.url} style:filter={e.blur ? `blur(${e.blur}px)` : undefined} style:object-view-box={view} />
      {#if freeze}<canvas bind:this={canvas} class:hide={drawn !== e.url} style:filter={e.blur ? `blur(${e.blur}px)` : undefined} style:object-view-box={view}></canvas>{/if}
    {:else}
      <video bind:this={video} src={e.url} autoplay loop muted playsinline disablepictureinpicture style:filter={e.blur ? `blur(${e.blur}px)` : undefined} style:object-view-box={view}></video>
    {/if}
    {#if e.darkness > 0}<div class="shade" style:opacity={e.darkness / 100}></div>{/if}
  </div>
{/if}

<style>
  .bg { position: absolute; inset: 0; overflow: hidden; pointer-events: none; }
  .shade { position: absolute; inset: 0; background: #000; }
  img, video, canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center; }
  /* The animated picture is not shown while its still stands in (display: none also stops it animating) */
  .hide { display: none; }
</style>
