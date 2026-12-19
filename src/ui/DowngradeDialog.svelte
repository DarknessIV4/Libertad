<script lang="ts">
  import { onMount } from 'svelte';
  import Modal from './Modal.svelte';
  import ReleaseNotes from './ReleaseNotes.svelte';
  import { desktop } from '../lib/native.ts';
  import { formatBytes } from '../lib/html.ts';
  import { listAndroidReleases, installAndroidUpdate } from '../lib/android-update.ts';

  // Settings > System > Downgrade: lists the older releases of the updates provider (GitHub) and installs the one the person picks,
  // the same way an update is installed. Opened with the `libertad:downgrade-open` event.
  type Entry = { tag: string; version: string; name: string; body: string; date: string; prerelease: boolean; page: string; size: number; kind?: 'appimage' | 'windows' | 'manual'; url?: string; sha256?: string };
  let open = $state(false);
  let step = $state<'loading' | 'list' | 'confirm' | 'busy' | 'done' | 'error'>('loading');
  let current = $state('');
  let list = $state<Entry[]>([]);
  let picked = $state<Entry | null>(null);
  let changelog = $state(false);
  let error = $state('');
  let done = $state(0);
  let total = $state(0);

  const clean = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const percent = $derived(total ? Math.min(100, Math.round(done / total * 100)) : 0);
  const date = (d: string) => { const t = Date.parse(d); return Number.isNaN(t) ? '' : new Date(t).toLocaleDateString(); };

  async function load() {
    open = true; step = 'loading'; picked = null; changelog = false; error = ''; done = 0; total = 0; list = [];
    try {
      const r = desktop ? await desktop.update.releases() : await listAndroidReleases();
      current = r.current; list = r.releases; step = 'list';
    } catch (e) { error = clean(e); step = 'error'; }
  }

  onMount(() => {
    const onOpen = () => { if (step !== 'busy' || !open) void load(); };
    window.addEventListener('libertad:downgrade-open', onOpen);
    const offProgress = desktop?.update.onProgress((d, t) => { if (open) { done = d; total = t; } });
    return () => { window.removeEventListener('libertad:downgrade-open', onOpen); offProgress?.(); };
  });

  function close() { if (step !== 'busy') open = false; }

  async function install() {
    if (!picked) return;
    step = 'busy'; done = 0; total = picked.size; error = '';
    try {
      if (desktop) await desktop.update.installVersion(picked.tag);
      else await installAndroidUpdate({ url: picked.url ?? '', sha256: picked.sha256 ?? '', size: picked.size }, (d, t) => { done = d; total = t; });
      if (picked.kind === 'manual') open = false; else step = 'done';
    } catch (e) { error = clean(e); step = 'error'; }
  }
</script>

{#if open}
  <Modal title={step === 'error' ? 'Downgrade failed' : 'Downgrade'} onclose={close} width={460}>
    {#if step === 'loading'}
      <p class="detail">Asking GitHub for the released versions...</p>
    {:else if step === 'error'}
      <p class="msg">{error}</p>
    {:else if step === 'list'}
      {#if list.length}
        <p class="msg">You have {current}. Pick an older version to install:</p>
        <div class="list" role="listbox" aria-label="Released versions">
          {#each list as r (r.tag)}
            <button class="item" class:on={picked?.tag === r.tag} role="option" aria-selected={picked?.tag === r.tag} onclick={() => (picked = r)}>
              <span class="ver">{r.version}{#if r.prerelease}<em>pre-release</em>{/if}</span>
              <span class="meta">{[date(r.date), r.size ? formatBytes(r.size) : ''].filter(Boolean).join(' · ')}</span>
            </button>
          {/each}
        </div>
      {:else}
        <p class="msg">There is no older release to go back to (you have {current}).</p>
      {/if}
    {:else if step === 'confirm' && picked}
      <p class="msg">Install Libertad {picked.version} in place of {current}?</p>
      <p class="detail">{picked.kind === 'manual' ? 'This opens the release page, where you can download it.' : 'Your settings and data stay, but an older version may not understand what a newer one saved.'}</p>
    {:else if picked}
      <p class="msg">Libertad {picked.version}</p>
      <div class="bar" class:unknown={step === 'busy' && !total} role="progressbar" aria-label="Download progress"
        aria-valuemin="0" aria-valuemax="100" aria-valuenow={step === 'done' ? 100 : total ? percent : undefined}>
        <span style:width="{step === 'done' ? 100 : percent}%"></span>
      </div>
      <p class="detail">
        {#if step === 'done'}
          {picked.kind === 'windows' || !desktop ? 'The installer is open; follow it to finish.' : 'Installed. Restarting...'}
        {:else if total}
          Downloading... {percent}% ({formatBytes(done)} of {formatBytes(total)})
        {:else}
          Downloading...
        {/if}
      </p>
    {/if}
    {#snippet footer()}
      {#if step === 'list' && list.length}
        <button class="btn changelog" disabled={!picked} onclick={() => (changelog = true)}>Changelog</button>
        <button class="btn" onclick={close}>Cancel</button>
        <button class="btn primary" disabled={!picked} onclick={() => (step = 'confirm')}>Downgrade</button>
      {:else if step === 'confirm'}
        <button class="btn" onclick={() => (step = 'list')}>Back</button>
        <!-- svelte-ignore a11y_autofocus -->
        <button class="btn primary" onclick={install} autofocus>Yes</button>
      {:else if step === 'busy'}
        <button class="btn primary" disabled>Downloading...</button>
      {:else}
        <button class="btn" onclick={close}>Close</button>
      {/if}
    {/snippet}
  </Modal>
{/if}
{#if open && changelog && picked}
  <Modal title={picked.name} onclose={() => (changelog = false)} width={520}>
    <ReleaseNotes body={picked.body} />
    {#snippet footer()}<button class="btn" onclick={() => (changelog = false)}>Close</button>{/snippet}
  </Modal>
{/if}

<style>
  .changelog { margin-right: auto; }
  .msg { margin: 0 0 6px; }
  .detail { margin: 10px 0 0; color: var(--text-dim); font-size: 13px; }
  .list { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; max-height: min(45vh, 340px); overflow-y: auto; }
  .item { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 10px; text-align: left; color: inherit; font: inherit; cursor: pointer; background: var(--bg-3); border: 1px solid var(--line); border-radius: var(--r, 0px); }
  .item:hover { border-color: var(--line-strong); }
  .item.on { border-color: var(--accent); }
  .ver { font-weight: 600; }
  .ver em { margin-left: 8px; font-style: normal; font-weight: 400; font-size: 12px; color: var(--text-dim); }
  .meta { font-size: 12px; color: var(--text-dim); white-space: nowrap; }
  .bar { height: 8px; margin-top: 14px; background: var(--bg-3); border-radius: var(--r-pill, 0px); overflow: hidden; }
  .bar span { display: block; height: 100%; background: var(--accent); border-radius: inherit; transition: width 120ms; }
  .bar.unknown span { width: 40% !important; animation: slide 1.1s ease-in-out infinite alternate; }
  @keyframes slide { from { transform: translateX(0); } to { transform: translateX(150%); } }
</style>
