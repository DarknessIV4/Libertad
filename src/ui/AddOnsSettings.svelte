<script lang="ts">
  import Help from './Help.svelte';
  // Settings > Add-Ons: things the app would otherwise have fixed in its code, left to the person.
  //  - Torrent providers: links added one by one; Torrent Together searches every one of them.
  //  - YT-DLP: what fetches the sound of a YouTube video for the soundboard (desktop app): downloaded here, and checked for updates.
  //  - Updates provider: where new versions come from (the app's GitHub page unless changed).
  import Icon from './Icon.svelte';
  import { onMount } from 'svelte';
  import { desktop } from '../lib/native.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { pushUpdateSource } from '../lib/addons-sync.ts';
  import { MIN_LIMIT_MB, MAX_LIMIT_MB } from '../core/yt-limit.ts';
  import { DEFAULT_UPDATE_URL, MAX_PROVIDERS, PROVIDER_EXAMPLE, cleanUpdateUrl, parseProviderInput, providerName, resolveUpdateSource } from '../core/addons.ts';

  const s = store.settings;

  // Torrent providers
  let draft = $state('');
  let problem = $state('');
  function add() {
    if (!draft.trim()) return;
    // Several at once, separated by commas
    const r = parseProviderInput(draft, s.torrentProviders);
    if (r.added.length) store.addProviders(r.added);
    const notes: string[] = [];
    if (r.bad.length) notes.push(`Not a usable link (it has to start with https://): ${r.bad.join(', ')}`);
    if (r.duplicate.length) notes.push(`Already added: ${r.duplicate.join(', ')}`);
    if (r.full) notes.push(`Up to ${MAX_PROVIDERS} providers.`);
    problem = notes.join('. ');
    // What went in is cleared; what did not stays in the box to fix
    draft = r.bad.length ? r.bad.join(', ') : '';
  }
  // Copies the link as it is stored, to give to other people (it works when added by them as it is)
  let copied = $state('');
  async function copy(link: string) {
    try { await navigator.clipboard.writeText(link); copied = link; setTimeout(() => { if (copied === link) copied = ''; }, 1800); } catch { /* clipboard blocked */ }
  }
  function remove(link: string) { store.removeProvider(link); }

  // YT-DLP (desktop): the app's own copy lives in its data folder; one that the system has is used when there is none
  const ytdlp = desktop?.youtube?.ytdlp ?? null;
  type YtState = { state: 'missing' | 'app' | 'system'; version: string };
  let yt = $state<YtState | null>(null);
  let ytBusy = $state<'' | 'download' | 'check' | 'remove'>('');
  let ytPct = $state(0);
  let ytNote = $state('');
  let ytError = $state('');
  const ytText = $derived(
    ytBusy === 'download' ? (ytPct > 0 && ytPct < 100 ? `Downloading… ${ytPct}%` : 'Downloading…')
    : ytBusy === 'check' ? 'Checking for updates…'
    : ytBusy === 'remove' ? 'Removing…'
    : !yt ? 'Looking…'
    : yt.state === 'app' ? `Downloaded${yt.version ? ` · ${yt.version}` : ''}`
    : yt.state === 'system' ? `Found on this computer${yt.version ? ` · ${yt.version}` : ''}`
    : 'Not downloaded'
  );
  const ytMessage = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  // The downloaded music: how much room it takes, and the limit past which the oldest files are deleted
  let space = $state<{ bytes: number; count: number; on: boolean; mb: number } | null>(null);
  const mbText = (bytes: number) => { const mb = bytes / (1024 * 1024); return `${mb > 0 && mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`; };
  async function saveLimit(on: boolean, mb: number) {
    ytError = '';
    try { space = await desktop!.youtube!.setLimit(on, mb); } catch (e) { ytError = ytMessage(e); }
  }
  onMount(() => {
    if (!ytdlp) return;
    void desktop!.youtube!.storage().then(r => { space = r; }, () => {});
    void ytdlp.status().then(r => { yt = r; }, () => { yt = { state: 'missing', version: '' }; });
    return ytdlp.onProgress(p => { ytPct = p; });
  });
  async function ytDownload() {
    if (!ytdlp || ytBusy) return;
    ytBusy = 'download'; ytPct = 0; ytNote = ''; ytError = '';
    try { yt = await ytdlp.download(); ytNote = 'Downloaded.'; } catch (e) { ytError = ytMessage(e); } finally { ytBusy = ''; }
  }
  async function ytCheck() {
    if (!ytdlp || ytBusy) return;
    ytBusy = 'check'; ytNote = ''; ytError = '';
    try {
      const r = await ytdlp.check();
      yt = r.status;
      ytNote = r.result === 'updated' ? `Updated to ${r.latest}.` : r.result === 'current' ? `Up to date (${r.latest}).` : 'Only the copy the app downloads is updated here.';
    } catch (e) { ytError = ytMessage(e); } finally { ytBusy = ''; }
  }

  // Takes out the app's own copy (the music already downloaded stays, and so does a yt-dlp the system has)
  async function ytRemove() {
    if (!ytdlp || ytBusy) return;
    ytBusy = 'remove'; ytNote = ''; ytError = '';
    try { yt = await ytdlp.remove(); ytNote = yt.state === 'system' ? 'Removed. The yt-dlp on this computer is used now.' : 'Removed.'; } catch (e) { ytError = ytMessage(e); } finally { ytBusy = ''; }
  }
  // Shows the folder in the app's data where the music downloaded from YouTube is kept
  async function ytFiles() {
    if (!ytdlp) return;
    ytError = '';
    try { await desktop?.youtube?.library.openFolder(); } catch (e) { ytError = ytMessage(e); }
  }

  // Updates provider: the field shows what is used. A link that does not work is not kept; an empty field is the default again.
  // svelte-ignore state_referenced_locally
  let updatesText = $state(s.updatesUrl);
  let updatesProblem = $state('');
  async function saveUpdates() {
    const text = updatesText.trim();
    if (text && !resolveUpdateSource(text)) { updatesProblem = 'That is not a usable link. Use a GitHub repository link or another https link.'; return; }
    updatesProblem = '';
    store.setUpdatesUrl(cleanUpdateUrl(text) || DEFAULT_UPDATE_URL);
    updatesText = s.updatesUrl;
    await pushUpdateSource();
  }
  function resetUpdates() { updatesText = DEFAULT_UPDATE_URL; void saveUpdates(); }
</script>

<div class="hfield head">
  <h3 class="first">Torrent providers</h3>
  <Help>Torrent Together searches these when you look for something to watch. Add the link of a provider (or several, separated by commas) and its torrents are listed together with the others. Nothing is added by default.</Help>
</div>
<form class="add" onsubmit={e => { e.preventDefault(); add(); }}>
  <input bind:value={draft} oninput={() => (problem = '')} placeholder={PROVIDER_EXAMPLE} autocomplete="off" spellcheck="false" aria-label="Torrent provider link" />
  <button type="submit" class="icon-btn" aria-label="Add provider" title="Add provider" disabled={!draft.trim()}><Icon name="plus" size={18} /></button>
</form>
{#if problem}<p class="help warn" role="alert">{problem}</p>{/if}
{#if s.torrentProviders.length}
  <ul class="list">
    {#each s.torrentProviders as link (link)}
      <li>
        <span class="link"><strong>{providerName(link)}</strong> <span class="full">{link}</span></span>
        <button class="icon-btn" aria-label={`Copy ${providerName(link)} link`} title={copied === link ? 'Copied' : 'Copy link'} onclick={() => copy(link)}><Icon name={copied === link ? 'check' : 'copy'} size={16} /></button>
        <button class="icon-btn" aria-label={`Remove ${providerName(link)}`} title="Remove" onclick={() => remove(link)}><Icon name="trash" size={16} /></button>
      </li>
    {/each}
  </ul>
{:else}
  <p class="help empty">No providers added yet.</p>
{/if}

{#if ytdlp}
  <div class="hfield head">
    <h3>YT-DLP</h3>
    <Help>Fetches the sound of a YouTube video when you play one from the soundboard's playlist (the YouTube button). The app keeps its own copy in its data folder. If you already have yt-dlp installed it is used until you download the app's own. Every video fetched is kept in the app's data and listed in the playlist under Youtube; Files shows where, and Remove takes out yt-dlp only, never the music. When the downloaded music passes the size limit, the files downloaded longest ago are deleted; lowering the limit does this at once.</Help>
  </div>
  <div class="ytrow">
    <span class="ytstate" class:ok={yt?.state === 'app' && !ytBusy} role="status">{ytText}</span>
    <span class="ytbtns">
      {#if yt?.state === 'app'}
        <button class="btn" onclick={ytCheck} disabled={!!ytBusy}>Check for updates</button>
        <button class="btn" onclick={ytFiles} title="Show the folder where the music downloaded from YouTube is kept">Files</button>
        <button class="btn danger" onclick={ytRemove} disabled={!!ytBusy}>Remove</button>
      {:else}
        <button class="btn" onclick={ytDownload} disabled={!!ytBusy || !yt}>Download</button>
        <button class="btn" onclick={ytFiles} disabled={!yt} title="Show the folder where the music downloaded from YouTube is kept">Files</button>
      {/if}
    </span>
  </div>
  {#if ytError}<p class="help warn" role="alert">{ytError}</p>{:else if ytNote}<p class="help">{ytNote}</p>{/if}
  {#if space}
    <p class="help">Downloaded music: {mbText(space.bytes)} ({space.count} {space.count === 1 ? 'file' : 'files'})</p>
    <div class="limit">
      <span id="yt-limit-label">Delete oldest files over</span>
      <input type="number" min={MIN_LIMIT_MB} max={MAX_LIMIT_MB} step="1" value={space.mb} disabled={!space.on} aria-label="Size limit in MB"
        onchange={async e => { const box = e.currentTarget; await saveLimit(space!.on, box.valueAsNumber); box.value = String(space!.mb); }}
        onkeydown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
      <span>MB</span>
      <label class="sw" title={space.on ? 'Old files are deleted past the limit' : 'Nothing is deleted'}>
        <input type="checkbox" role="switch" aria-labelledby="yt-limit-label" checked={space.on} onchange={e => void saveLimit(e.currentTarget.checked, space!.mb)} /><span class="track" aria-hidden="true"></span>
      </label>
    </div>
  {/if}
{/if}

<div class="hfield head dthead">
  <h3>Drawing Together</h3>
  <Help>Adds Draw Together to the Watch Together menu, beside Torrent Together: one white page to draw on, with colors, brushes and layers. Off by default.</Help>
  <label class="sw" title={s.drawTogether ? 'Drawing Together is on' : 'Drawing Together is off'}>
    <input type="checkbox" role="switch" aria-label="Drawing Together" checked={s.drawTogether} onchange={e => { s.drawTogether = e.currentTarget.checked; store.saveSettings(); }} /><span class="track" aria-hidden="true"></span>
  </label>
</div>

<div class="hfield head">
  <h3>Updates provider</h3>
  <Help>Where Libertad looks for new versions. By default this is the app's GitHub page. Another GitHub repository link works, and so does any other link that answers the way a GitHub release does.</Help>
</div>
<input bind:value={updatesText} onchange={saveUpdates} onkeydown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} placeholder={DEFAULT_UPDATE_URL} autocomplete="off" spellcheck="false" aria-label="Updates provider link" />
{#if updatesProblem}<p class="help warn" role="alert">{updatesProblem}</p>{/if}
{#if s.updatesUrl !== DEFAULT_UPDATE_URL}
  <button class="btn reset" onclick={resetUpdates}>Use the default</button>
{/if}

<style>
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  h3.first { margin-top: 0; }
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .help.warn { color: var(--danger); }
  .help.empty { color: var(--text-faint); }
  .add { display: flex; align-items: center; gap: 6px; margin-top: 12px; }
  .add input { flex: 1; min-width: 0; }
  .list { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .list li { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 10px; border: 1px solid var(--line); }
  /* The whole link is shown, wrapping where it has to: no cut-off with dots */
  .link { flex: 1; min-width: 0; overflow-wrap: anywhere; font-size: 14px; }
  .link .full { color: var(--text-faint); margin-left: 6px; font-size: 12px; }
  .reset { margin-top: 10px; }
  .ytrow { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 12px; padding: 6px 6px 6px 10px; border: 1px solid var(--line); }
  /* The toggle sits at the right of the title (the same switch as elsewhere in the app) */
  .dthead > :first-child { flex: 1; }
  .sw { --tr: 0px; --kr: 0px; position: relative; flex: none; width: 36px; height: 20px; margin: 0; }
  :global(:root[data-rounded]) .sw { --tr: calc(var(--round, 0) * 10px); --kr: max(1px, calc(var(--round, 0) * 10px - 2px)); }
  .sw input { position: absolute !important; inset: 0; width: 100% !important; height: 100% !important; margin: 0 !important; opacity: 0; cursor: pointer; z-index: 1; }
  .track { position: absolute; inset: 0; background: var(--line-strong, var(--line)); border-radius: var(--tr) !important; transition: background 120ms var(--ease); pointer-events: none; }
  .track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; background: #fff; border-radius: var(--kr) !important; transition: transform 120ms var(--ease); }
  .sw input:checked + .track { background: var(--accent); }
  .sw input:checked + .track::after { transform: translateX(16px); }
  .sw input:focus-visible + .track { outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); outline-offset: 2px; }
  .ytbtns { flex: none; display: inline-flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .ytrow { flex-wrap: wrap; }
  .ytstate { min-width: 0; font-size: 14px; color: var(--text-dim); }
  .ytstate.ok { color: var(--text); }
  input { margin-top: 12px; }
  .add input { margin-top: 0; }
  .limit { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; font-size: 14px; }
  .limit input[type='number'] { width: 96px; margin: 0; }
  .limit .sw { margin-left: auto; }
</style>
