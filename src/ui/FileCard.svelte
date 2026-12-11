<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { files, fileKind, type Transfer } from '../lib/files.svelte.ts';
  import { desktop } from '../lib/native.ts';
  import { sessions } from '../lib/session.svelte.ts';
  import { formatBytes } from '../lib/html.ts';
  import type { FileMeta } from '../core/file-transfer.ts';

  // A file sent through the Mumble server: the preview picture until it is here, then the file itself
  let { meta, poster, author }: { meta: FileMeta; poster: string; author: number | null } = $props();

  const t = $derived<Transfer | undefined>(files.transfers[meta.i]);
  const kind = $derived(fileKind(meta));
  const ready = $derived(t?.state === 'ready');
  const busy = $derived(t?.state === 'finding' || t?.state === 'loading' || t?.state === 'paused');

  $effect(() => { const m = meta; untrack(() => files.check(m)); });

  // A server with default limits carries about 200 KB a second from each person sending
  function eta(bytes: number): string {
    const s = bytes / 200_000;
    return s < 60 ? 'less than a minute' : s < 5400 ? `about ${Math.round(s / 60)} min` : `about ${Math.round(s / 3600)} h`;
  }

  const status = $derived.by(() => {
    if (!t || t.state === 'idle') return formatBytes(meta.s);
    if (t.state === 'finding') return 'Looking for someone who has it';
    if (t.state === 'loading') return `${formatBytes(t.got)} of ${formatBytes(meta.s)}${t.rate ? `, ${formatBytes(Math.round(t.rate))}/s` : ''}`;
    if (t.state === 'paused') return `Paused at ${formatBytes(t.got)} of ${formatBytes(meta.s)}: nobody is sending it right now`;
    if (t.state === 'failed') return t.error;
    if (t.error) return t.error;
    if (t.saved) return `${formatBytes(meta.s)}, saved ${desktop ? 'to' : 'as'} ${t.saved}`;
    return formatBytes(meta.s);
  });

  // Shown after the status while other people download this file from here
  const uploading = $derived(ready && !t?.error ? (t?.sending ?? 0) : 0);

  // The list of who is downloading: opens on hover or keyboard focus, placed at the number and moved to
  // the page itself so no scrolling chat or blurred panel can clip it or shift it
  let countEl = $state<HTMLElement>();
  let pos = $state<{ x: number; y: number; below: boolean } | null>(null);
  function openList(): void {
    if (!countEl) return;
    const r = countEl.getBoundingClientRect();
    const below = r.top < 160;
    pos = { x: Math.min(Math.max(8, r.left + r.width / 2), window.innerWidth - 8), y: below ? r.bottom + 6 : r.top - 6, below };
  }
  const closeList = () => { pos = null; };
  $effect(() => { if (!uploading) pos = null; });
  function portal(node: HTMLElement) {
    document.body.append(node);
    return { destroy: () => node.remove() };
  }
  const speed = (n: number) => `${formatBytes(Math.round(n))}/s`;

  const get = () => files.download(sessions.active, meta, author);
</script>

<div class="file" class:failed={t?.state === 'failed' || !!t?.error}>
  {#if ready && t?.url && kind === 'image'}
    <img src={t!.url} alt={meta.n} />
  {:else if ready && t?.url && kind === 'video'}
    <video src={t!.url} controls preload="metadata"><track kind="captions" /></video>
  {:else if ready && t?.url && kind === 'audio'}
    <audio src={t!.url} controls preload="metadata"></audio>
  {:else if poster}
    <button class="poster" title={busy || ready ? meta.n : `Download (${eta(meta.s - (t?.got ?? 0))})`} disabled={busy || ready} onclick={get}>
      <img src={poster} alt="" />
      {#if kind === 'video' && !busy && !ready}<span class="play"><Icon name="download" size={28} /></span>{/if}
    </button>
  {/if}
  <div class="row">
    <Icon name="file" size={18} />
    <div class="info">
      <span class="name" title={meta.n}>{meta.n}</span>
      <span class="sub">{status}{#if uploading}, sending to <span
        class="count" role="button" tabindex="0" aria-label="{uploading} downloading, show who"
        bind:this={countEl} onpointerenter={openList} onpointerleave={closeList} onfocus={openList} onblur={closeList}
      >{uploading}</span>{/if}</span>
    </div>
    {#if ready && t?.url}
      <a class="icon-btn" href={t.url} download={meta.n} title="Save" aria-label="Save {meta.n}"><Icon name="download" size={18} /></a>
    {:else if ready && t?.saved}
      {#if desktop}<button class="btn" onclick={() => files.reveal(meta.i)}>Show in folder</button>{/if}
    {:else if ready}
      <button class="btn" title="Moves the file out of the app's storage to the place you pick" onclick={() => files.saveKept(meta)}>Save as...</button>
    {:else if busy}
      {#if t?.state === 'paused'}<button class="btn" title="Look for someone who has it again" onclick={() => files.resumeDownload(meta.i)}>Resume</button>{/if}
      <button class="icon-btn" title="Stop" aria-label="Stop downloading {meta.n}" onclick={() => files.cancel(meta.i)}><Icon name="x" size={18} /></button>
    {:else}
      <button class="btn" title="Comes through the Mumble server, {eta(meta.s)} from one person" onclick={get}>{t?.state === 'failed' ? 'Try again' : 'Download'}</button>
    {/if}
  </div>
  {#if busy}<div class="bar"><span style:width="{(t!.got / meta.s) * 100}%"></span></div>{/if}
</div>

{#if pos && uploading}
  <div class="downloaders" class:below={pos.below} style:left="{pos.x}px" style:top="{pos.y}px" role="tooltip" use:portal>
    <div class="head">Downloading from you</div>
    {#each t?.peers ?? [] as p (p.session)}
      <div class="peer">
        <div class="top">
          <span class="who">{p.name}</span>
          <span class="speed">{p.rate > 0 ? speed(p.rate) : 'waiting'}</span>
          <span class="pct">{p.pct}%</span>
        </div>
        <div class="track" role="progressbar" aria-label="{p.name}'s progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={p.pct}><span style:width="{p.pct}%"></span></div>
      </div>
    {/each}
  </div>
{/if}

<style>
  .file { display: flex; flex-direction: column; background: var(--bg-1); border: 1px solid var(--line); max-width: 100%; }
  .file.failed .sub { color: var(--danger); }
  .file > img, .file > video, .poster img { display: block; max-width: 100%; max-height: 360px; background: var(--bg-0); }
  .file > audio { width: 100%; }
  .poster { position: relative; display: block; padding: 0; align-self: flex-start; max-width: 100%; }
  .poster:disabled { cursor: default; }
  .play { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #fff; background: rgb(0 0 0 / 0.25); }
  .row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; color: var(--text-dim); }
  .info { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .name { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { font-size: 12px; overflow-wrap: anywhere; }
  .bar { height: 3px; background: var(--bg-3); }
  .bar span { display: block; height: 100%; background: var(--accent); transition: width 200ms; }
  .count { color: var(--text); text-decoration: underline dotted; text-underline-offset: 2px; cursor: default; }
  .count:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; }
  .downloaders {
    position: fixed; z-index: 2147483647; transform: translate(-50%, -100%); pointer-events: none;
    min-width: 220px; max-width: 320px; max-height: 50vh; overflow: hidden; padding: 8px 10px;
    font: 12px/1.35 system-ui, sans-serif; color: #fff; background: rgba(18, 18, 20, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.14); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.5);
    border-radius: var(--r-item, 0px) !important;
  }
  .downloaders.below { transform: translate(-50%, 0); }
  .head { color: rgba(255, 255, 255, 0.6); margin-bottom: 6px; }
  .peer + .peer { margin-top: 8px; }
  .top { display: flex; gap: 10px; align-items: baseline; }
  .who { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .speed, .pct { font-variant-numeric: tabular-nums; color: rgba(255, 255, 255, 0.7); white-space: nowrap; }
  .pct { min-width: 3ch; text-align: right; color: #fff; }
  .track { height: 3px; margin-top: 4px; background: rgba(255, 255, 255, 0.15); }
  .track span { display: block; height: 100%; background: var(--accent, #7c6cff); transition: width 400ms; }
</style>
