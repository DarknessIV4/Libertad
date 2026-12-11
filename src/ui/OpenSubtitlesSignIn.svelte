<script lang="ts">
  import Modal from './Modal.svelte';
  import OpenSubtitlesBoxes from './OpenSubtitlesBoxes.svelte';
  import { opensubtitlesAccount as os } from '../lib/opensubtitles-account.svelte.ts';

  type Way = 'browser' | 'paste' | 'window';
  let way = $state<Way>('browser');
  let pasted = $state('');
  let apiKey = $state('');
  let username = $state('');
  let password = $state('');

  const ways: { id: Way; label: string }[] = [
    { id: 'browser', label: 'Your browser' },
    { id: 'paste', label: 'Paste it' },
    { id: 'window', label: 'In-app window' }
  ];
  const ready = $derived(!!apiKey.trim() && !!username.trim() && !!password);

  // The window found keys: one is used by itself, several are offered
  $effect(() => { if (os.keys.length === 1) apiKey = os.keys[0]; });
  function close() { os.dialog = false; }
  const save = () => os.save({ apiKey, username, password }).then(ok => { if (ok) password = ''; });
</script>

<Modal title="Sign in to OpenSubtitles" onclose={close} width={600}>
  <p class="help">OpenSubtitles does not accept a browser's sign-in for its API the way YouTube's player does: it wants an <b>API key</b> together with your username and password. Each way below gets you those three, and they are checked with OpenSubtitles before they are kept. They stay on this computer, the password encrypted by the system when it can, until you sign out.</p>

  <div class="ways" role="tablist">
    {#each ways as w (w.id)}
      <button role="tab" aria-selected={way === w.id} class:active={way === w.id} onclick={() => { way = w.id; os.error = ''; }} disabled={os.busy}>{w.label}</button>
    {/each}
  </div>

  {#if way === 'browser'}
    <p>Use the browser you already have.</p>
    <ol>
      <li>Open OpenSubtitles and sign in (or make a free account): <button class="link" onclick={() => os.openSite('login')}>opensubtitles.com</button></li>
      <li>Open <button class="link" onclick={() => os.openSite('consumers')}>API consumers</button>, press <b>New consumer</b> (any name) and copy its <b>API key</b>.</li>
      <li>Put the key, your username and your password in the boxes.</li>
    </ol>
    <OpenSubtitlesBoxes bind:apiKey bind:username bind:password />
  {:else if way === 'paste'}
    <p>Paste the three together: the JSON of <code>opensubtitles.json</code>, lines like <code>apiKey: ...</code>, <code>username: ...</code>, <code>password: ...</code>, or just three lines in that order (key, username, password).</p>
    <textarea bind:value={pasted} rows="5" spellcheck="false" placeholder="Paste here" disabled={os.busy}></textarea>
  {:else}
    <p>The app opens its own window on opensubtitles.com. Sign in there: it then takes you to your API consumers and reads the key for you. <b>Experimental:</b> if it finds nothing, make a key on that page and paste it below. The username and password are typed below, not into the site's window, so the app never reads them from it.</p>
    {#if os.keys.length > 1}
      <p class="help">More than one key was found. Pick one:</p>
      <div class="keys">{#each os.keys as k (k)}<button class="btn" class:primary={apiKey === k} onclick={() => (apiKey = k)}><code>{k.slice(0, 6)}...{k.slice(-4)}</code></button>{/each}</div>
    {/if}
    <OpenSubtitlesBoxes bind:apiKey bind:username bind:password />
  {/if}

  {#if os.error}<p class="help warn">{os.error}</p>{/if}

  {#snippet footer()}
    <button class="btn" onclick={close}>Close</button>
    {#if way === 'paste'}
      <button class="btn primary" onclick={() => os.paste(pasted).then(ok => { if (ok) pasted = ''; })} disabled={os.busy || !pasted.trim()}>{os.busy ? 'Checking...' : 'Sign in with this'}</button>
    {:else}
      {#if way === 'window'}<button class="btn" onclick={() => os.windowKeys()} disabled={os.busy}>Open the sign-in window</button>{/if}
      <button class="btn primary" onclick={save} disabled={os.busy || !ready}>{os.busy ? 'Checking...' : 'Sign in'}</button>
    {/if}
  {/snippet}
</Modal>

<style>
  p { margin: 10px 0 0; }
  .help { font-size: 13px; color: var(--text-dim); }
  .help.warn { color: var(--warn); }
  ol { margin: 10px 0 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; }
  code { font-family: var(--mono); font-size: 12.5px; background: var(--bg-3); padding: 1px 5px; overflow-wrap: anywhere; }
  .link { background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; font: inherit; text-decoration: underline; }
  .keys { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .ways { display: flex; gap: 2px; margin: 14px 0 4px; border-bottom: 1px solid var(--line); }
  .ways button { padding: 8px 12px; color: var(--text-dim); font-weight: 500; background: none; border: 0; cursor: pointer; }
  .ways button:hover:not(:disabled) { color: var(--text); }
  .ways button.active { color: var(--text); font-weight: 600; box-shadow: inset 0 -2px 0 var(--accent); }
  textarea { width: 100%; margin-top: 10px; resize: vertical; font-family: var(--mono); font-size: 12px; }
</style>
