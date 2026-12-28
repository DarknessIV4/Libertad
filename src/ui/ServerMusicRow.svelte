<script lang="ts">
  import Icon from './Icon.svelte';
  import { soundboard as sb } from '../lib/soundboard.svelte.ts';
  import { serverBoard as board } from '../lib/server-board.svelte.ts';
  import { session, sessions } from '../lib/session.svelte.ts';
  import { voice, userKey } from '../lib/audio/voice.svelte.ts';
  import type { User } from '../core/client.ts';

  // The music a person plays on a server, as a branch under them
  let { user, indent = 30 }: { user: User; indent?: number } = $props();
  const here = $derived(!!sessions.voiceSession && sessions.voiceSession === sessions.active);
  const self = $derived(user.session === session.self?.session);
  const title = $derived(!here ? '' : self ? (sb.playing && sb.current ? sb.current.name : '') : board.tracks[user.session] ?? '');
  const link = $derived(board.links[user.session]);
  const key = $derived(userKey(user));
  const vol = $derived(self ? sb.volume : voice.memberMusicVolume(key));
  const silent = $derived(self ? sb.muted || vol === 0 : voice.memberMusicMuted(key) || vol === 0);
</script>

{#if title}
  <div class="music" style:margin-left="{indent + 11}px">
    <span class="label" {title}>{title}</span>
    <span class="vol">
    {#if self || link !== 'failed'}
      <input class="vol-range" type="range" disabled={!self && link !== 'on'} style:--pct="{(silent ? 0 : vol) * 100}%" min="0" max="1" step="0.01" value={silent ? 0 : vol} aria-label="Music volume" title="Music volume"
        oninput={e => { const v = Number(e.currentTarget.value); if (self) sb.setVolume(v); else voice.setServerMusicVolume(user, v); }} />
      <button class="icon-btn vol-btn" disabled={!self && link !== 'on'} class:off={silent} aria-pressed={silent} title={silent ? 'Unmute the music' : 'Mute the music'} aria-label={silent ? 'Unmute the music' : 'Mute the music'}
        onclick={() => { if (self) sb.toggleMute(); else voice.setServerMusicMute(user, !voice.memberMusicMuted(key)); }}><Icon name={silent ? 'volume-off' : 'volume'} size={15} /></button>
    {:else}
      <button class="icon-btn vol-btn off" aria-label="Try the direct connection again" title="No direct connection, so it plays with their voice. Click to try again"
        onclick={() => board.retry(user.session)}><Icon name="volume" size={15} /></button>
    {/if}
    </span>
  </div>
{/if}

<style>
  .music { position: relative; display: flex; align-items: center; gap: 6px; min-height: 26px; padding: 0 8px 0 16px; font-size: 12px; color: var(--text-dim); }
  .music::before { content: ''; position: absolute; left: 0; top: 0; height: 50%; width: 12px; border-left: 1px solid var(--line-strong); border-bottom: 1px solid var(--line-strong); }
  .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vol { flex: none; display: inline-flex; align-items: center; }
  .vol-btn { width: 24px; height: 24px; color: var(--accent); }
  .vol-btn.off, .vol-btn.off:hover { color: var(--text-dim); }
  /* The slider is there when the pointer rests on the sound control (or it has the keyboard) */
  .vol-range { -webkit-appearance: none; appearance: none; width: 0; height: 14px; margin: 0; padding: 0; opacity: 0; cursor: pointer; transition: width 140ms var(--ease), opacity 140ms var(--ease), margin 140ms var(--ease); }
  .vol:hover .vol-range, .vol:focus-within .vol-range { width: 64px; margin: 0 4px; opacity: 1; }
  .vol-range::-webkit-slider-runnable-track { height: 4px; background: linear-gradient(to right, var(--accent) var(--pct, 0%), var(--bg-3) var(--pct, 0%)); }
  .vol-range::-moz-range-track { height: 4px; background: var(--bg-3); }
  .vol-range::-moz-range-progress { height: 4px; background: var(--accent); }
  .vol-range::-webkit-slider-thumb { -webkit-appearance: none; width: 10px; height: 10px; margin-top: -3px; background: var(--text); border: 0; }
  .vol-range::-moz-range-thumb { width: 10px; height: 10px; background: var(--text); border: 0; border-radius: 0; }
  /* One rule per engine: a selector list holding a pseudo-element the browser does not know is dropped whole, which left the thumb square */
  :global(:root[data-rounded]) .vol-range::-webkit-slider-runnable-track { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .vol-range::-moz-range-track { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .vol-range::-moz-range-progress { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .vol-range::-webkit-slider-thumb { border-radius: var(--r-tile); }
  :global(:root[data-rounded]) .vol-range::-moz-range-thumb { border-radius: var(--r-tile); }
  /* A touch screen has no hover: the slider is always out, and the button is big enough for a finger */
  @media (hover: none) {
    .music { min-height: 36px; font-size: 13px; }
    .vol-range { width: 80px; margin: 0 4px; opacity: 1; height: 28px; }
    .vol-btn { width: 36px; height: 36px; }
  }
</style>
