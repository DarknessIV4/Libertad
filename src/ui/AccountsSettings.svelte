<script lang="ts">
  import Help from './Help.svelte';
  import { youtubeAccount as yt } from '../lib/youtube-account.svelte.ts';
  import YouTubeSignIn from './YouTubeSignIn.svelte';
  import { opensubtitlesAccount as os } from '../lib/opensubtitles-account.svelte.ts';
  import OpenSubtitlesSignIn from './OpenSubtitlesSignIn.svelte';
  import OpenSubtitlesLogin from './OpenSubtitlesLogin.svelte';

  yt.refresh();
  os.refresh();
</script>

<div class="row kept">
  <span class="status">{yt.signedIn ? 'Signed in to YouTube.' : 'Not signed in to YouTube.'}</span>
  {#if yt.signedIn}
    <button class="btn" onclick={() => yt.signOut()} disabled={yt.busy}>Sign out</button>
  {:else}
    <button class="btn primary" onclick={() => yt.signIn()} disabled={yt.busy}>Sign in to YouTube</button>
  {/if}
  <Help>Signing in helps when YouTube asks the player to confirm it is not a bot. It applies to the next video you play.</Help>
</div>
<div class="hrow">
  <label class="check"><input type="checkbox" checked={yt.noHistory} onchange={e => yt.setNoHistory(e.currentTarget.checked)} /> Don't sync history with YouTube</label>
  <Help>Videos watched here are not added to your YouTube watch history. This works by not sending the reports that YouTube's player makes, so it can stop working if YouTube changes them.</Help>
</div>
{#if yt.error && !yt.dialog}<p class="help warn">{yt.error}</p>{/if}
{#if yt.dialog}<YouTubeSignIn />{/if}
<div class="row kept">
  <span class="status">{os.signedIn ? `Signed in to OpenSubtitles as ${os.username}.` : 'Not signed in to OpenSubtitles.'}</span>
  {#if os.signedIn}
    <button class="btn" onclick={() => os.signOut()} disabled={os.busy}>Sign out</button>
  {:else}
    <button class="btn primary" onclick={() => os.signIn()} disabled={os.busy}>Sign in to OpenSubtitles</button>
    <button class="btn" onclick={() => os.openForm()} disabled={os.busy}>API key, username and password</button>
  {/if}
  <Help>Signing in lets subtitle search use your account to find and download every language of an episode, where the free search only finds a few.</Help>
</div>
{#if os.error && !os.dialog && !os.form}<p class="help warn">{os.error}</p>{/if}
{#if os.dialog}<OpenSubtitlesSignIn />{/if}
{#if os.form}<OpenSubtitlesLogin />{/if}

<style>
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .status { flex: 1; font-size: 13px; color: var(--text-dim); }
  .warn { color: var(--danger); }
  .row { display: flex; align-items: center; gap: 8px; }
  .row.kept { margin-top: 10px; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 14px; }
</style>
