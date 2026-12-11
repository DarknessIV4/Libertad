<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { TorrentPlay } from '../lib/torrent-play.svelte.ts';
  import { desktop, torrentApi } from '../lib/native.ts';
  import { formatBytes } from '../lib/html.ts';
  import { langLabel } from '../core/subtitles.ts';
  import type { EmbeddedTrack } from '../core/mkv.ts';
  import type { TorrentMeta } from '../core/torrent-meta.ts';

  // The Developer tab's test of Torrent Together: the links chosen in the Torrent together menu are played here as they are in a party
  // (the same download, conversion, subtitles and voices), on this computer alone. Nobody is told and nothing is shared.
  let { queue, title, onclose }: { queue: TorrentMeta[]; title: string; onclose: () => void } = $props();

  const tp = new TorrentPlay();
  let index = $state(0);
  let video = $state<HTMLVideoElement>();
  let subFile = $state<HTMLInputElement>();
  const meta = $derived(queue[index]);

  // Each link is started as it is picked; the one before it is let go
  $effect(() => {
    const v = video, m = meta;
    if (!v || !m) return;
    untrack(() => { void tp.start(m, v, () => {}); });
    return () => tp.stop();
  });

  // Whoever is done with the test stops downloading and sharing what it fetched
  function stopAll() {
    tp.stop();
    for (const hash of new Set(queue.map(t => t.infoHash))) void torrentApi?.stop(hash).catch(() => {});
  }
  onDestroy(stopAll);
  function close() { stopAll(); onclose(); }

  function embeddedLabel(t: EmbeddedTrack, i: number): string {
    const base = langLabel(t.lang);
    const named = t.name && t.name.toLowerCase() !== base.toLowerCase() ? ` - ${t.name}` : '';
    const n = tp.embedded.slice(0, i).filter(o => o.lang === t.lang && !o.name).length + 1;
    return `${base}${named}${!t.name && n > 1 ? ` #${n}` : ''}${t.forced ? ' (forced)' : ''}`;
  }
  const subLabel = (i: number) => {
    const s = tp.subs[i];
    const n = tp.subs.slice(0, i).filter(o => o.lang === s.lang).length + 1;
    return `${langLabel(s.lang)}${n > 1 ? ` #${n}` : ''}${s.source ? ` (${s.source})` : ''}`;
  };
  const name = (t: TorrentMeta) => t.fileName.split('/').pop() ?? t.name;
  const statusText = $derived(
    tp.status === 'connecting' ? 'Connecting and downloading the first part...' : tp.status === 'ready' ? (tp.buffering ? 'Buffering...' : 'Playing') : tp.status === 'failed' ? 'Failed' : tp.status
  );
</script>

<div class="preview">
  <div class="head">
    <b title={title}>{name(meta)}</b>
    <button class="btn" onclick={close}>Stop test</button>
  </div>

  <div class="stage">
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} controls playsinline></video>
    {#if tp.shown}<div class="cues">{@html tp.shown}</div>{/if}
  </div>

  <p class="line" class:bad={tp.status === 'failed'}>
    {statusText}{#if tp.converting} - converting ({tp.converting}){/if}{#if tp.error}: {tp.error}{/if}
    {#if tp.stats}<span class="dim"> | {tp.stats.peers} peers, down {formatBytes(tp.stats.down)}/s, up {formatBytes(tp.stats.up)}/s, {Math.round(tp.stats.progress * 100)}% of this file, {formatBytes(tp.stats.downloaded)} in all</span>{/if}
  </p>

  {#if queue.length > 1}
    <div class="row">
      <button class="btn" onclick={() => (index = Math.max(0, index - 1))} disabled={index === 0}>Previous</button>
      <span class="dim">Link {index + 1} of {queue.length}</span>
      <button class="btn" onclick={() => (index = Math.min(queue.length - 1, index + 1))} disabled={index === queue.length - 1}>Next</button>
    </div>
  {/if}

  <div class="row">
    <label>Subtitles
      <select value={tp.chosen} onchange={e => void tp.choose(e.currentTarget.value, false)}>
        <option value="off">Off</option>
        {#each tp.embedded as t, i (t.number)}<option value={`emb:${t.number}`}>{embeddedLabel(t, i)} (Embedded)</option>{/each}
        {#each tp.subs as s, i (s.id)}<option value={s.id}>{subLabel(i)}</option>{/each}
        {#if tp.chosen === 'file'}<option value="file">From a file</option>{/if}
      </select>
    </label>
    <button class="btn" onclick={() => subFile?.click()}>From a file...</button>
    <input bind:this={subFile} type="file" accept=".srt,.vtt,text/vtt,application/x-subrip" hidden
      onchange={e => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void tp.loadFile(f); }} />
    <span class="dim">Delay</span>
    <button class="btn" onclick={() => tp.setDelay(tp.delayMs - 500)} aria-label="Show subtitles 0.5 seconds earlier">-</button>
    <span>{(tp.delayMs / 1000).toFixed(1)} s</span>
    <button class="btn" onclick={() => tp.setDelay(tp.delayMs + 500)} aria-label="Show subtitles 0.5 seconds later">+</button>
  </div>
  <p class="dim line">
    {#if tp.subsState === 'searching'}Looking for subtitles...{:else}{tp.subs.length} found online, {tp.embedded.length} inside the video.{/if}
    {#if tp.scan.state === 'running'} Reading the subtitles from the video... {Math.round(tp.scan.progress * 100)}%{/if}
    {#if tp.subError}<span class="bad"> {tp.subError}</span>{/if}
  </p>

  {#if tp.audio.length > 1}
    <div class="row">
      <span class="dim">Voice</span>
      {#each tp.audio as a (a.index)}<button class="btn" class:primary={a.on} aria-pressed={a.on} onclick={() => tp.setAudio(a.index)} title={a.detail}>{a.label}</button>{/each}
    </div>
  {/if}
  {#if !desktop}<p class="line bad">Torrent Together needs the Libertad desktop app.</p>{/if}
</div>

<style>
  .preview { margin-top: 12px; padding: 12px; border: 1px solid var(--line); background: var(--bg-1, var(--bg-0)); display: flex; flex-direction: column; gap: 8px; }
  .head { display: flex; align-items: center; gap: 10px; justify-content: space-between; }
  .head b { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
  .stage { position: relative; background: #000; aspect-ratio: 16 / 9; }
  video { width: 100%; height: 100%; display: block; background: #000; }
  .cues { position: absolute; left: 50%; bottom: 14%; transform: translateX(-50%); max-width: 90%; padding: 2px 8px; text-align: center; color: #fff; background: rgba(0, 0, 0, 0.6); font-size: 16px; line-height: 1.3; pointer-events: none; }
  .line { margin: 0; font-size: 13px; }
  .dim { color: var(--text-dim); font-size: 13px; }
  .bad { color: var(--danger); }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
  label { display: flex; align-items: center; gap: 6px; color: var(--text-dim); }
  select { max-width: 260px; }
</style>
