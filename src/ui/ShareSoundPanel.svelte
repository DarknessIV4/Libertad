<script lang="ts">
  import { onMount } from 'svelte';
  import { share } from '../lib/share.svelte.ts';
  import { desktop } from '../lib/native.ts';
  import { soundOptions } from '../lib/sound-options.ts';

  // The sound of the screen share, switched while sharing: the switch, and the list the Share dialog shows before sharing. Nothing is
  // shared again; viewers just start (or stop) hearing it. Shown by ShareSoundMenu (a popup in the app, from the screen button's
  // right-click or hold) and inside the pop-out call bar (CallOverlay).
  let { onclose, closable = false }: { onclose: () => void; closable?: boolean } = $props();

  let apps = $state<string[]>([]);
  const kind = $derived(share.sound?.audio ?? 'none');
  const on = $derived(!!share.soundChoice);
  // The switch was turned on and a choice is being made; sound starts with the button
  let arming = $state(false);
  let wanted = $state(share.soundChoice || 'all');
  const options = $derived(soundOptions(kind, apps).filter(o => on || o.value));
  const showList = $derived(on || arming);

  const loadApps = async () => { if (desktop && kind === 'pipewire') apps = await desktop.shareAudioApps().catch(() => []); };
  onMount(loadApps);

  // The share ended, or this one cannot take sound: nothing to show
  $effect(() => { if (!share.stream || share.kind !== 'screen') onclose(); });

  async function flip() {
    if (share.soundBusy) return;
    if (on) { arming = false; await share.setSound(''); if (!share.error) onclose(); return; }
    arming = !arming;
    if (arming) { await loadApps(); if (!options.some(o => o.value === wanted)) wanted = options.find(o => o.value)?.value ?? ''; }
  }
  async function start() {
    if (!wanted || share.soundBusy) return;
    await share.setSound(wanted);
    if (share.soundChoice) { arming = false; onclose(); }
  }
  // Another program while sound is on, or no sound
  async function change(value: string) {
    wanted = value;
    if (on) await share.setSound(value);
  }
</script>

<div class="panel" role="group" aria-label="Sound of your screen share">
  <div class="head">
    <span id="ss-label">Sound</span>
    <span class="end">
      <button class="switch" role="switch" aria-checked={on || arming} aria-labelledby="ss-label" class:on={on || arming} disabled={share.soundBusy || kind === 'none'} onclick={flip}><span></span></button>
      {#if closable}<button class="x" aria-label="Close" title="Close" onclick={onclose}>&times;</button>{/if}
    </span>
  </div>
  {#if kind === 'none'}
    <p class="help">Sound can not be shared from this system.</p>
  {:else if showList}
    <label for="ss-list">Share the sound of</label>
    <select id="ss-list" value={on ? share.soundChoice : wanted} disabled={share.soundBusy} onfocus={loadApps} onchange={e => change(e.currentTarget.value)}>
      {#each options as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
    </select>
    {#if !on}<button class="go" disabled={share.soundBusy || !wanted} onclick={start}>{share.soundBusy ? 'Starting...' : 'Start sound'}</button>{/if}
  {:else}
    <p class="help">Off: people watching hear nothing from your screen.</p>
  {/if}
  {#if share.error}<p class="err" role="alert">{share.error}</p>{/if}
</div>

<style>
  .panel { padding: 12px 14px; color: var(--text); text-align: left; }
  .head { display: flex; align-items: center; justify-content: space-between; font-weight: 600; }
  .end { display: flex; align-items: center; gap: 8px; }
  .switch { position: relative; width: 40px; height: 22px; padding: 0; border-radius: 11px; background: var(--bg-3); border: 1px solid var(--line-strong); }
  .switch span { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--text-dim); transition: transform 120ms; }
  .switch.on { background: var(--accent); border-color: var(--accent); }
  .switch.on span { transform: translateX(18px); background: var(--accent-text, #fff); }
  .switch:disabled { opacity: 0.5; }
  .x { width: 22px; height: 22px; padding: 0; font-size: 18px; line-height: 1; color: var(--text-dim); background: transparent; }
  .x:hover { color: var(--text); }
  label { display: block; margin-top: 10px; }
  select { font-size: 13px; padding: 6px 8px; width: 100%; }
  .go { display: block; width: 100%; margin-top: 10px; padding: 7px 0; background: var(--accent); color: var(--accent-text, #fff); font-weight: 600; }
  .go:disabled { opacity: 0.5; }
  .help { margin: 8px 0 0; font-size: 13px; color: var(--text-dim); }
  .err { margin: 8px 0 0; font-size: 13px; color: var(--danger); }
</style>
