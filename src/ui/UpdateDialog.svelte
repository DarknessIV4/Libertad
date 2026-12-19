<script lang="ts">
  import { onMount } from 'svelte';
  import Modal from './Modal.svelte';
  import ReleaseNotes from './ReleaseNotes.svelte';
  import { desktop } from '../lib/native.ts';
  import { formatBytes } from '../lib/html.ts';
  import { isAndroid } from '../lib/platform.ts';
  import { checkAndroidUpdate, installAndroidUpdate, androidAutoUpdate, type AndroidUpdate } from '../lib/android-update.ts';

  // The start-up update question, in the app's own windows and buttons (so it follows Settings > Appearance).
  // electron/updater.ts sends the update it found; Yes downloads it with a progress bar, No closes this.
  // `preview`: opened from Settings > Developer to test how this looks; Yes then only plays a fake download
  type Info = { current: string; latest: string; kind: 'appimage' | 'windows' | 'manual' | 'apk'; size?: number; name?: string; body?: string; preview?: boolean; fail?: boolean };
  // The Changelog button: the new release's description (the one the Announcements tab shows after the update), in a window of its own
  let changelog = $state(false);
  let info = $state<Info | null>(null);
  let found: AndroidUpdate | null = null;
  const PREVIEW_NOTES = '### What is new\n\n- This is a made-up description, so the Changelog window can be tested.\n- It is shown the same way after the update, in Notifications > Announcements.';
  let step = $state<'ask' | 'busy' | 'done' | 'error'>('ask');
  let done = $state(0);
  let total = $state(0);
  let error = $state('');
  // Same setting as Settings > System > Auto update; on by default, flipped here it saves right away.
  let autoUpdate = $state(true);

  async function setAutoUpdate() {
    if (!desktop) { androidAutoUpdate.set(autoUpdate); return; }
    try { await desktop.system.setAutoUpdate(autoUpdate); }
    catch { autoUpdate = !autoUpdate; }
  }

  onMount(() => {
    const offAvailable = desktop?.update.onAvailable(i => show(i));
    const offProgress = desktop?.update.onProgress((d, t) => { if (!info?.preview) { done = d; total = t; } });
    // Settings > Developer shows this popup on request, with made-up details
    const onPreview = (e: Event) => show({ ...(e as CustomEvent<Info>).detail, preview: true });
    window.addEventListener('libertad:update-preview', onPreview);
    // Settings > System > Update: the check already found an update, so the same question (with the Changelog button) is asked here
    // before anything is downloaded. On Android the event also carries the update itself, which Yes then installs.
    const onFound = (e: Event) => {
      const d = (e as CustomEvent<Info & { android?: AndroidUpdate }>).detail;
      found = d.android ?? null;
      const { android: _a, ...i } = d;
      show(i);
    };
    window.addEventListener('libertad:update-found', onFound);
    // Android: the start-up check, when Auto update is on (the desktop one comes from the main process)
    let startup: ReturnType<typeof setTimeout> | undefined;
    if (isAndroid() && androidAutoUpdate.get()) {
      startup = setTimeout(() => { checkAndroidUpdate().then(u => { if (u.available) { found = u; show({ current: u.current, latest: u.latest, kind: 'apk', size: u.size, name: u.name, body: u.body }); } }).catch(() => {}); }, 4000);
    }
    return () => {
      clearTimeout(startup); offAvailable?.(); offProgress?.(); window.removeEventListener('libertad:update-preview', onPreview); window.removeEventListener('libertad:update-found', onFound); };
  });

  function show(i: Info) {
    info = i; changelog = false; step = 'ask'; done = 0; total = i.size ?? 0; error = '';
    if (desktop) desktop.system.get().then(s => { autoUpdate = s.autoUpdate; }).catch(() => {});
    else autoUpdate = androidAutoUpdate.get();
  }

  // A made-up download, so the progress bar and the last step can be seen without fetching anything
  async function fakeDownload() {
    step = 'busy'; done = 0; total = info?.size || 48 * 1024 * 1024;
    for (let p = 0; p <= 100; p += 5) {
      done = Math.round(total * p / 100);
      await new Promise(r => setTimeout(r, 90));
      // Settings > Developer: a download that breaks halfway
      if (info?.fail && p >= 40) { error = 'Test failure: the download was interrupted (nothing was changed).'; step = 'error'; return; }
    }
    step = 'done';
  }

  const percent = $derived(total ? Math.min(100, Math.round(done / total * 100)) : 0);

  function close() { if (step !== 'busy') info = null; }

  async function yes() {
    if (!info) return;
    if (info.preview) { await fakeDownload(); return; }
    const kind = info.kind;
    step = 'busy'; done = 0; error = '';
    try {
      if (kind === 'apk') {
        if (!found) throw new Error('no update to install');
        await installAndroidUpdate(found, (d, t) => { done = d; total = t; });
      } else await desktop!.update.install();
      if (kind === 'manual') info = null;
      else step = 'done';
    } catch (e) {
      error = (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      step = 'error';
    }
  }
</script>

{#if info}
  <Modal title={(step === 'error' ? 'Update failed' : 'Update available') + (info.preview ? ' (test)' : '')} onclose={close} width={420}>
    {#if step === 'error'}
      <p class="msg">{error}</p>
    {:else}
      <p class="msg">Libertad {info.latest} is available (you have {info.current}).</p>
      {#if step === 'ask'}
        <p class="detail">{info.kind === 'manual' ? 'Open the download page?' : 'Download and update now?'}</p>
        <label class="check"><input type="checkbox" bind:checked={autoUpdate} onchange={setAutoUpdate} /> Auto update</label>
      {:else}
        <div class="bar" class:unknown={step === 'busy' && !total} role="progressbar" aria-label="Download progress"
          aria-valuemin="0" aria-valuemax="100" aria-valuenow={step === 'done' ? 100 : total ? percent : undefined}>
          <span style:width="{step === 'done' ? 100 : percent}%"></span>
        </div>
        <p class="detail">
          {#if step === 'done'}
            {info.preview ? 'Test only: nothing was downloaded or installed.' : info.kind === 'windows' || info.kind === 'apk' ? 'The installer is open; follow it to finish.' : 'Updated. Restarting...'}
          {:else if total}
            Downloading... {percent}% ({formatBytes(done)} of {formatBytes(total)})
          {:else}
            Downloading...
          {/if}
        </p>
      {/if}
    {/if}
    {#snippet footer()}
      {#if step === 'ask'}
        <button class="btn changelog" onclick={() => (changelog = true)}>Changelog</button>
        <button class="btn" onclick={close}>No</button>
        <!-- svelte-ignore a11y_autofocus -->
        <button class="btn primary" onclick={yes} autofocus>Yes</button>
      {:else if step === 'error'}
        <button class="btn" onclick={close}>Close</button>
      {:else if step === 'busy'}
        <button class="btn primary" disabled>Downloading...</button>
      {:else if step === 'done' && info?.preview}
        <button class="btn primary" onclick={close}>Close</button>
      {/if}
    {/snippet}
  </Modal>
{/if}
{#if info && changelog}
  <Modal title={info.name || `Libertad ${info.latest}`} onclose={() => (changelog = false)} width={520}>
    <ReleaseNotes body={info.preview && !info.body ? PREVIEW_NOTES : (info.body ?? '')} />
    {#snippet footer()}<button class="btn" onclick={() => (changelog = false)}>Close</button>{/snippet}
  </Modal>
{/if}

<style>
  /* Left-most in the same bar as No and Yes */
  .changelog { margin-right: auto; }
  .msg { margin: 0 0 6px; }
  .check { display: flex; align-items: center; gap: 8px; margin-top: 14px; font-size: 13px; cursor: pointer; }
  .detail { margin: 10px 0 0; color: var(--text-dim); font-size: 13px; }
  /* The track and the fill follow the roundness setting and the accent color */
  .bar { height: 8px; margin-top: 14px; background: var(--bg-3); border-radius: var(--r-pill, 0px); overflow: hidden; }
  .bar span { display: block; height: 100%; background: var(--accent); border-radius: inherit; transition: width 120ms; }
  .bar.unknown span { width: 40% !important; animation: slide 1.1s ease-in-out infinite alternate; }
  @keyframes slide { from { transform: translateX(0); } to { transform: translateX(150%); } }
</style>
