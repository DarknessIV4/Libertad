<script lang="ts">
  import Icon from './Icon.svelte';
  import { soundboard as sb } from '../lib/soundboard.svelte.ts';
  import { ui } from '../lib/ui.svelte.ts';

  // The soundboard row of the bar under a group's channel list: Previous, play/pause and Next, with the seek bar under the whole row (from the start of Previous to the end of the Soundboard button), the Soundboard button at the far right with the shuffle and repeat-this-sound toggles on its left, which opens
  // the soundboard's menu above it.
  const pct = $derived(sb.duration > 0 ? Math.min(100, (sb.position / sb.duration) * 100) : 0);
  const canSeek = $derived(sb.ready && sb.duration > 0);
  function openSoundboard(e: MouseEvent) {
    if (ui.soundboardMenu) { ui.soundboardMenu = null; return; }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    ui.soundboardMenu = { x: r.left + r.width / 2, y: r.top };
  }
</script>

<div class="sbar">
  <div class="row">
    <div class="transport">
      <button class="icon-btn" disabled={!sb.ready} title="Previous" aria-label="Previous sound" onclick={() => sb.previous()}><Icon name="sb-prev" size={16} /></button>
      <button class="icon-btn" disabled={!sb.ready} title={sb.playing ? 'Pause' : 'Resume'} aria-label={sb.playing ? 'Pause' : 'Resume'} aria-pressed={sb.playing} onclick={() => sb.toggle()}><Icon name={sb.playing ? 'pause' : 'play'} size={16} /></button>
      <button class="icon-btn" disabled={!sb.ready} title="Next" aria-label="Next sound" onclick={() => sb.next()}><Icon name="sb-next" size={16} /></button>
    </div>
    <div class="right">
      <button class="icon-btn toggle" class:active={sb.shuffle} title={sb.shuffle ? 'Shuffle: on' : 'Shuffle: off'} aria-label="Shuffle" aria-pressed={sb.shuffle} onclick={() => sb.toggleShuffle()}><Icon name="shuffle" size={16} /></button>
      <button class="icon-btn toggle" class:active={sb.repeat} title={sb.repeat ? 'Repeat this sound: on' : 'Repeat this sound: off'} aria-label="Repeat this sound" aria-pressed={sb.repeat} onclick={() => sb.toggleRepeat()}><Icon name="repeat-one" size={16} /></button>
      <button class="sb-main" title="Soundboard" onclick={openSoundboard}><Icon name="volume" size={14} /><span>Soundboard</span></button>
    </div>
  </div>
  <input class="seek" type="range" min="0" max={sb.duration || 1} step="0.1" value={sb.position} disabled={!canSeek}
      style:--pct="{pct}%" aria-label="Seek" title="Seek" oninput={e => sb.seek(Number(e.currentTarget.value))} />
</div>

<style>
  .sbar { display: flex; flex-direction: column; gap: 2px; padding: 0 0 2px; }
  .row { display: flex; align-items: flex-start; justify-content: space-between; gap: 4px; }
  .transport { display: flex; }
  .right { flex: 0 1 auto; min-width: 0; display: flex; align-items: flex-start; gap: 2px; }
  .right .icon-btn { width: 26px; height: 30px; }
  .transport .icon-btn { width: 26px; }
  .right .toggle.active, .right .toggle.active:hover { color: var(--accent); }
  /* The seek bar spans the whole bar: from the start of Previous to the end of the Soundboard button */
  .seek { -webkit-appearance: none; appearance: none; width: 100%; height: 14px; margin: 0; cursor: pointer; }
  .seek:disabled { cursor: default; opacity: 0.5; }
  /* The track is a button-like surface: the button transparency, and the accent for what is played */
  .seek::-webkit-slider-runnable-track { height: 4px; background: linear-gradient(to right, var(--accent) var(--pct, 0%), color-mix(in srgb, var(--bg-3) var(--btn-solid, 100%), transparent) var(--pct, 0%)); }
  .seek::-moz-range-track { height: 4px; background: color-mix(in srgb, var(--bg-3) var(--btn-solid, 100%), transparent); }
  .seek::-moz-range-progress { height: 4px; background: var(--accent); }
  .seek::-webkit-slider-thumb { -webkit-appearance: none; width: 10px; height: 10px; margin-top: -3px; background: var(--text); border: 0; }
  .seek::-moz-range-thumb { width: 10px; height: 10px; background: var(--text); border: 0; border-radius: 0; }
  /* Roundness: the track and the thumb are rounded when the buttons are (Settings > Appearance) */
  :global(:root[data-rounded]) .seek::-webkit-slider-runnable-track { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .seek::-moz-range-track, :global(:root[data-rounded]) .seek::-moz-range-progress { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .seek::-webkit-slider-thumb { border-radius: var(--r-tile); }
  :global(:root[data-rounded]) .seek::-moz-range-thumb { border-radius: var(--r-tile); }
  .sb-main span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .sb-main { flex: 0 1 auto; min-width: 0; display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 10px; font-size: 12px; white-space: nowrap; background: var(--bg-3); color: var(--text); transition: background 120ms var(--ease); }
  .sb-main:hover:not(:disabled) { background: var(--bg-hover); }
  .sb-main:active:not(:disabled) { background: var(--bg-active); }
  :global(:root[data-rounded]) .sb-main { border-radius: var(--r-pill) !important; }
</style>
