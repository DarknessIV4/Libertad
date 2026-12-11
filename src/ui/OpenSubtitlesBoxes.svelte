<script lang="ts">
  import { opensubtitlesAccount as os } from '../lib/opensubtitles-account.svelte.ts';

  let { apiKey = $bindable(''), username = $bindable(''), password = $bindable('') }: { apiKey?: string; username?: string; password?: string } = $props();
</script>

<div class="boxes">
  <label>API key <input bind:value={apiKey} spellcheck="false" autocomplete="off" maxlength="64" placeholder="32 letters and digits" disabled={os.busy} /></label>
  <label>Username <input bind:value={username} spellcheck="false" autocomplete="username" maxlength="100" disabled={os.busy} /></label>
  <label>Password <input bind:value={password} type="password" autocomplete="current-password" maxlength="200" disabled={os.busy} /></label>
</div>

<style>
  .boxes { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--text-dim); }
  input { font-size: 14px; }
</style>
