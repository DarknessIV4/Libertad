<script lang="ts">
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

  let url = $state('');
  $effect(() => {
    const have = file.have;
    if (!have) { url = ''; return; }
    let made = '';
    let gone = false;
    void groupFiles.preview(id, file).then(u => { if (gone) { if (u) URL.revokeObjectURL(u); return; } made = u; url = u; });
    return () => { gone = true; if (made) URL.revokeObjectURL(made); };
  });

  const status = $derived.by(() => {
    if (p?.state === 'asking') return 'Asking for it';
    if (p?.state === 'loading') return `${formatBytes(p.got)} of ${formatBytes(file.n)}`;
    if (failed) return p?.error ?? 'Could not get it';
    if (saved) return `${formatBytes(file.n)}, saved ${desktop ? 'to' : 'as'} ${saved}`;
    return formatBytes(file.n);
  });
</script>

<div class="file" class:failed>
  {#if url}<img src={url} alt={file.name} />{/if}
  <div class="row">
    <Icon name="file" size={18} />
    <div class="info">
      <span class="name" title={file.name}>{file.name}</span>
      <span class="sub">{status}</span>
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

<style>
  .file { display: flex; flex-direction: column; background: var(--bg-1); border: 1px solid var(--line); max-width: min(100%, 420px); margin: 2px 0; }
  .file.failed .sub { color: var(--danger); }
  img { display: block; max-width: 100%; max-height: 280px; background: var(--bg-0); }
  .row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; min-width: 0; }
  .info { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .sub { font-size: 12px; color: var(--text-dim); overflow-wrap: anywhere; }
  .bar { height: 3px; background: var(--bg-3); }
  .bar span { display: block; height: 100%; background: var(--accent); transition: width 200ms linear; }
</style>
