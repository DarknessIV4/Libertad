<script lang="ts">
  import Modal from './Modal.svelte';
  import OpenSubtitlesBoxes from './OpenSubtitlesBoxes.svelte';
  import { opensubtitlesAccount as os } from '../lib/opensubtitles-account.svelte.ts';

  let apiKey = $state('');
  let username = $state('');
  let password = $state('');
  const ready = $derived(!!apiKey.trim() && !!username.trim() && !!password);
  function close() { os.form = false; }
</script>

<Modal title="OpenSubtitles API key, username and password" onclose={close} width={480}>
  <p class="help">The OpenSubtitles API wants an <b>API key</b> (made on the site: your profile, <b>API consumers</b>) together with your account's username and password. They are checked with OpenSubtitles and kept on this computer, the password encrypted by the system when it can.</p>
  <OpenSubtitlesBoxes bind:apiKey bind:username bind:password />
  <p class="links"><button class="link" onclick={() => os.openSite('consumers')}>Open the API consumers page</button></p>
  {#if os.error}<p class="help warn">{os.error}</p>{/if}

  {#snippet footer()}
    <button class="btn" onclick={close}>Close</button>
    <button class="btn primary" onclick={() => os.save({ apiKey, username, password }).then(ok => { if (ok) password = ''; })} disabled={os.busy || !ready}>{os.busy ? 'Checking...' : 'Save'}</button>
  {/snippet}
</Modal>

<style>
  p { margin: 10px 0 0; }
  .help { font-size: 13px; color: var(--text-dim); }
  .help.warn { color: var(--warn); }
  .link { background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; font-size: 13px; text-decoration: underline; }
</style>
