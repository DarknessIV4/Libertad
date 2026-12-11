<script lang="ts">
  import Help from './Help.svelte';
  // Settings > Add-Ons: things the app would otherwise have fixed in its code, left to the person.
  //  - Torrent providers: links added one by one; Torrent Together searches every one of them.
  //  - Updates provider: where new versions come from (the app's GitHub page unless changed).
  import Icon from './Icon.svelte';
  import { store } from '../lib/settings.svelte.ts';
  import { pushUpdateSource } from '../lib/addons-sync.ts';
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
  input { margin-top: 12px; }
  .add input { margin-top: 0; }
</style>
