<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { groupFiles } from '../lib/group-files.svelte.ts';
  import { desktop } from '../lib/native.ts';
  import { formatBytes } from '../lib/html.ts';
  import type { P2pGroupFile } from '../core/p2p-wire.ts';

  // A file of any kind in a group message: what it is, how much of it is here, and what can be done with it
  let { id, file }: { id: string; file: P2pGroupFile } = $props();

  const k = $derived(`${id}:${file.h}`);
  const p = $derived(groupFiles.progress[k]);
  const saved = $derived(groupFiles.saved[k]);
  const busy = $derived(p?.state === 'asking' || p?.state === 'loading');
  const failed = $derived(p?.state === 'failed');
  const isAudio = $derived(file.mime.startsWith('audio/'));

  let url = $state('');
  // Through a derived value, so that the file is read again only when it is another file. Reading the `id` prop in the effect would run it
  // on every news about the group (someone online, a call), and a new address under a playing recording stops it
  const here = $derived(file.have ? k : '');
  $effect(() => {
    if (!here) { url = ''; return; }
    let made = '';
    let gone = false;
    void untrack(() => groupFiles.preview(id, file)).then(u => { if (gone) { if (u) URL.revokeObjectURL(u); return; } made = u; url = u; });
    return () => { gone = true; if (made) URL.revokeObjectURL(made); };
  });

  // A recording written as it goes has no length in its file, and a player then shows 0:00 and a bar that grows while it plays.
  // Asking for a time far past the end makes the player work the length out at once; then it goes back to the start.
  function fixLength(e: Event & { currentTarget: HTMLAudioElement }) {
    const a = e.currentTarget;
    if (a.duration !== Infinity) return;
    const back = () => { a.removeEventListener('timeupdate', back); a.currentTime = 0; };
    a.addEventListener('timeupdate', back);
    a.currentTime = 1e101;
  }

  const status = $derived.by(() => {
    if (p?.state === 'asking') return 'Asking for it';
    if (p?.state === 'loading') return `${formatBytes(p.got)} of ${formatBytes(file.n)}`;
    if (failed) return p?.error ?? 'Could not get it';
    if (saved) return `${formatBytes(file.n)}, saved ${desktop ? 'to' : 'as'} ${saved}`;
    return formatBytes(file.n);
  });
</script>

{#if isAudio && file.have}
  <!-- A voice message: only the player. Save is in the message's menu (right-click) -->
  <div class="voice">
    {#if url}<audio src={url} controls controlslist="nodownload noplaybackrate" preload="auto" onloadedmetadata={fixLength} aria-label={file.name}></audio>{:else}<span class="wait">Loading the voice message...</span>{/if}
  </div>
{:else}
<div class="file" class:failed>
  {#if url}<img src={url} alt={file.name} />{/if}
  <div class="row">
    <Icon name={isAudio ? 'mic' : 'file'} size={18} />
    <div class="info">
      <span class="name" title={file.name}>{isAudio ? 'Voice message' : file.name}</span>
      <span class="sub">{isAudio ? (busy ? 'Getting it...' : failed ? (p?.error ?? 'Could not get it') : 'Not here yet') : status}</span>
    </div>
    {#if file.have}
      <button class="btn" onclick={() => void groupFiles.save(id, file)}>{desktop ? 'Save as...' : 'Save'}</button>
      {#if desktop && saved}<button class="btn" onclick={() => groupFiles.reveal(id, file)}>Show in folder</button>{/if}
    {:else if busy}
      <button class="icon-btn" title="Stop" aria-label="Stop downloading {file.name}" onclick={() => groupFiles.cancel(id, file)}><Icon name="x" size={18} /></button>
    {:else}
      <button class="btn" title="Comes straight from the people in the group" onclick={() => groupFiles.get(id, file)}>{failed ? 'Try again' : 'Download'}</button>
    {/if}
  </div>
  {#if busy}<div class="bar"><span style:width="{file.n ? ((p?.got ?? 0) / file.n) * 100 : 0}%"></span></div>{/if}
</div>
{/if}

<style>
  .file { display: flex; flex-direction: column; background: var(--bg-1); border: 1px solid var(--line); max-width: min(100%, 420px); margin: 2px 0; }
  .file.failed .sub { color: var(--danger); }
  .voice { max-width: min(100%, 420px); margin: 2px 0; }
  .voice audio { display: block; width: 100%; min-width: 240px; }
  .wait { display: block; padding: 10px 2px; font-size: 12px; color: var(--text-dim); }
  img { display: block; max-width: 100%; max-height: 280px; background: var(--bg-0); }
  .row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; min-width: 0; }
  .info { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .sub { font-size: 12px; color: var(--text-dim); overflow-wrap: anywhere; }
  .bar { height: 3px; background: var(--bg-3); }
  .bar span { display: block; height: 100%; background: var(--accent); transition: width 200ms linear; }
</style>
