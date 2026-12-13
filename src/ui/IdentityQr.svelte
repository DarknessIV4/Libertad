<script lang="ts">
  import { onDestroy } from 'svelte';
  import Modal from './Modal.svelte';
  import { native, torrentError, type IdentitySummary } from '../lib/native.ts';
  import { drawQr, splitParts, pairCodeText } from '../lib/qr.ts';
  import { hostExtra, type PairProgress } from '../lib/pair.ts';
  import IdentityTransfer from './IdentityTransfer.svelte';
  import { devices } from '../lib/devices.svelte.ts';

  let { identity, onclose }: { identity: IdentitySummary; onclose: () => void } = $props();

  // The code holds the private key: it is not left on screen for anyone who walks past
  const SHOW_MS = 120_000;
  // With the WebRTC option the phone needs the time to read five codes and then to reach this computer, which over the internet can
  // take more than a minute (a new HyperDHT node needs time to be found). The window closing meanwhile closes the meeting point too.
  const SHOW_EXTRA_MS = 240_000;
  const showSeconds = () => (extra ? SHOW_EXTRA_MS : SHOW_MS) / 1000;
  // How long each code stays: the phone looks about eight times a second, and needs a steady picture to focus on
  const PART_MS = 1600;

  // Before Start: what to share besides the identity
  let started = $state(false);
  let extra = $state(false);
  let shareProfile = $state(true);
  let shareFriends = $state(true);
  let shareCards = $state(true);
  let shareAddons = $state(true);
  let shareServers = $state(true);
  // The friends' avatars and cards belong to the friend list
  const cards = $derived(shareFriends && shareCards);

  let canvas = $state<HTMLCanvasElement>();
  let error = $state('');
  let left = $state(SHOW_MS / 1000);
  let part = $state(1);
  let count = $state(1);
  // What the WebRTC transfer is doing; while it is, the window stays open
  let status = $state('');
  let transferring = $state(false);
  let finished = $state(false);
  // Set once both devices are connected: the QR window is replaced by the one that shows the transfer, and the codes are gone from the screen
  let transfer = $state<PairProgress | null>(null);
  let timer: ReturnType<typeof setInterval> | undefined;
  let flip: ReturnType<typeof setInterval> | undefined;
  let stopExtra: (() => void) | undefined;
  let gone = false;

  async function start() {
    error = '';
    try {
      const text = await native!.identities.exportShare(identity.id);
      // The identity's own codes, and as the last one the WebRTC code (the phone only reads it once the identity is complete)
      const codes = splitParts(text);
      if (extra) {
        // The choice here is also this device's own Sync choice for add-ons, and for servers and groups, from now on (Settings > Devices)
        devices.setOption('addons', shareAddons);
        devices.setOption('servers', shareServers);
        const link = await hostExtra(identity.id, { profile: shareProfile, friends: shareFriends, cards, addons: shareAddons, servers: shareServers }, s => { status = s; transferring = s === 'Connecting...' || s === 'Sending...' || s.startsWith('The phone reached'); }, p => {
          if (gone) return;
          // The private key is off the screen from here on
          if (!transfer) { stopTimers(); canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height); }
          transfer = p;
        });
        if (gone) { link.stop(); return; }
        stopExtra = link.stop;
        codes.push(pairCodeText(link.code));
        link.done.then(() => { finished = true; transferring = false; status = 'Sent. The phone is linked as one of your devices (Settings, Devices) and has everything you chose.'; stopTimers(); }, e => {
          if (gone) return;
          transferring = false;
          status = '';
          error = `${(e as Error).message} You can start again.`;
          // The transfer menu shows the failure itself; "Back" there returns to the start
          stopTimers();
        });
      }
      count = codes.length;
      left = showSeconds();
      started = true;
      // The canvas exists once the window has drawn the code's place
      await new Promise(r => setTimeout(r, 0));
      const size = Math.min(560, window.innerWidth - 72);
      const show = () => drawQr(canvas!, codes[part - 1], size);
      show();
      if (count > 1) flip = setInterval(() => { part = part % count + 1; show(); }, PART_MS);
      timer = setInterval(() => { if (!transferring && --left <= 0) onclose(); }, 1000);
    } catch (e) {
      error = torrentError(e);
      stopExtra?.();
      stopExtra = undefined;
    }
  }

  function stopTimers() { clearInterval(timer); clearInterval(flip); flip = undefined; }
  // Back to the start (after a failure): everything made so far is dropped
  function reset() {
    stopTimers();
    stopExtra?.();
    stopExtra = undefined;
    started = false;
    finished = false;
    transfer = null;
    status = '';
    error = '';
    part = 1;
    left = showSeconds();
  }
  onDestroy(() => { gone = true; stopTimers(); stopExtra?.(); });
</script>

{#if transfer}
  <IdentityTransfer name={identity.name} progress={transfer} {error} {onclose} onback={reset} />
{:else}
<Modal title={`QR code: ${identity.name}`} {onclose} width={640}>
  <p class="warn"><strong>This code is your identity, private key included.</strong> Anyone who scans it can be you on every server and friend list that uses this certificate. Show it only to your own device, and not on a shared screen.</p>
  {#if !started}
    <div class="qr"><div class="place"><button class="btn primary start" onclick={start}>Start</button></div></div>
    <label class="check"><input type="checkbox" bind:checked={extra} /> Create and connect WebRTC to link this device and share additional data</label>
    {#if extra}
      <p class="dim left">The devices are linked (Settings, Devices) and keep a connection to each other, so that Sync can bring what is new on one to the other. You can also send now:</p>
      <div class="sub">
        <label class="check"><input type="checkbox" bind:checked={shareProfile} /> <span>Share profile card <span class="opt">(avatar, profile card and the user card that appears inside servers)</span></span></label>
        <label class="check"><input type="checkbox" bind:checked={shareFriends} /> <span>Share friend list <span class="opt">(the friends of this identity)</span></span></label>
        <label class="check" class:off={!shareFriends}><input type="checkbox" checked={cards} disabled={!shareFriends} onchange={e => (shareCards = e.currentTarget.checked)} /> <span>Share friend avatars and cards <span class="opt">(avatars and profile cards only, not the user cards shown in servers)</span></span></label>
        <label class="check"><input type="checkbox" bind:checked={shareAddons} /> <span>Sync add-ons <span class="opt">(torrent providers and updates provider; later syncs keep them the same, the newest change wins, removals too)</span></span></label>
        <label class="check"><input type="checkbox" bind:checked={shareServers} /> <span>Sync servers and groups <span class="opt">(your saved servers with their passwords, and your saved groups; later syncs keep them the same, the newest change wins, removals too)</span></span></label>
      </div>
      <p class="dim">Adds a fifth code. On the phone, turn on the same option under the camera.</p>
    {/if}
    {#if error}<p class="error">{error}</p>{/if}
  {:else}
    <div class="qr"><canvas bind:this={canvas} aria-label="QR code of the identity {identity.name}"></canvas></div>
    {#if count > 1 && !finished}<p class="part" aria-live="off">Code {part} of {count}: the code changes by itself, keep the camera on it until the phone has them all</p>{/if}
    {#if status}<p class="part" aria-live="polite">{status}</p>{/if}
    {#if error}<p class="error">{error}</p>{/if}
    {#if finished}
      <p class="dim">You can close this window.</p>
    {:else}
      <p class="dim">On the other device, choose Add identity, then Scan QR Code. {transferring ? 'Transfer in progress.' : `This window closes in ${left} s.`}</p>
    {/if}
  {/if}
  {#snippet footer()}
    {#if started && error}<button class="btn" onclick={reset}>Back</button>{/if}
    <button class="btn primary" onclick={onclose}>Done</button>
  {/snippet}
</Modal>
{/if}

<style>
  p { margin: 10px 0 0; color: var(--text-dim); }
  .warn { color: var(--text-dim); }
  .warn strong { color: var(--danger); }
  .qr { display: flex; justify-content: center; margin-top: 14px; }
  canvas { image-rendering: pixelated; max-width: 100%; height: auto; border: 1px solid var(--line); }
  /* Where the code will be */
  .place { width: min(100%, 360px); aspect-ratio: 1; display: grid; place-items: center; border: 1px dashed var(--line-strong); background: var(--bg-2); }
  .start { min-width: 120px; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 14px; }
  .check.off { opacity: 0.5; }
  .sub { display: flex; flex-direction: column; margin-left: 26px; }
  .sub .check { margin-top: 10px; align-items: flex-start; }
  .sub .check input { margin-top: 3px; }
  .opt { color: var(--text-faint); }
  .part { text-align: center; font-size: 13px; color: var(--text); }
  .dim { font-size: 13px; text-align: center; }
  .dim.left { text-align: left; margin-left: 26px; }
  .error { color: var(--danger); overflow-wrap: anywhere; }
</style>
