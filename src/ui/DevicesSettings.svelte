<script lang="ts">
  import Help from './Help.svelte';
  import { devices } from '../lib/devices.svelte.ts';
  import { identities } from '../lib/identities.svelte.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { isAndroid } from '../lib/platform.ts';
  import { noChange, type SyncChange } from '../lib/device-sync.ts';
  import type { DeviceView } from '../core/devices-wire.ts';

  // Your other devices: linked by scanning the QR code of an identity with the WebRTC option on (Settings > Identities > QR Code).
  // They stay connected to each other while both run, and Sync brings whatever is new on either one to the other.
  const phone = isAndroid();
  const date = (t: number) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const kind = (p: string) => (p === 'android' ? 'Phone' : p === 'win32' ? 'Windows computer' : p === 'darwin' ? 'Mac' : p === 'linux' ? 'Linux computer' : 'Device');
  const identityName = (d: DeviceView) => identities.list.find(i => i.fingerprint === d.fingerprint)?.name ?? '';
  const seen = (d: DeviceView) => (d.online ? 'Connected now' : d.lastSeen ? `Not connected. Last seen ${date(d.lastSeen)}` : 'Not connected yet');

  let name = $state('');
  let editing = $state(false);
  const startEdit = () => { name = devices.self?.name ?? ''; editing = true; };
  async function saveName() {
    if (name.trim()) await devices.rename(name.trim());
    editing = false;
  }

  function unlink(d: DeviceView) {
    ui.prompt = {
      title: `Unlink ${d.name}?`, label: '', confirm: 'Unlink', danger: true, input: 'none',
      text: 'The two devices stop syncing and keeping a connection. If the other one is on, it unlinks this one too. Nothing already synced is deleted. To link them again, scan the QR code again.',
      onsubmit: () => devices.unlink(d.key)
    };
  }

  const items = (c: SyncChange): string => [
    c.friends && `${c.friends} new friend${c.friends === 1 ? '' : 's'}`,
    c.removed && `${c.removed} friend${c.removed === 1 ? '' : 's'} removed`,
    c.pictures && `${c.pictures} friend picture${c.pictures === 1 ? '' : 's'}`,
    c.addons && `${c.addons} add-on change${c.addons === 1 ? '' : 's'}`,
    c.servers && `${c.servers} server change${c.servers === 1 ? '' : 's'}`,
    c.groups && `${c.groups} group change${c.groups === 1 ? '' : 's'}`,
    c.profile && `${c.profile} profile picture${c.profile === 1 ? '' : 's'} or card${c.profile === 1 ? '' : 's'}`
  ].filter(Boolean).join(', ');

  function summary(d: DeviceView): string {
    const r = devices.sync[d.key]?.result;
    if (!r) return '';
    if (noChange(r.here) && noChange(r.there)) return 'Everything was already the same on both devices.';
    return [
      !noChange(r.here) && `This device got: ${items(r.here)}.`,
      !noChange(r.there) && `${d.name} got: ${items(r.there)}.`
    ].filter(Boolean).join(' ');
  }

  const stage: Record<string, string> = {
    connecting: 'Connecting to the other device...',
    preparing: 'Getting your data ready...',
    exchanging: 'Exchanging what is new...',
    saving: 'Saving what arrived...',
    waiting: 'Waiting for the other device to finish...',
    done: 'Done.'
  };
  const pct = (d: DeviceView) => {
    const s = devices.sync[d.key];
    return s && s.stage === 'exchanging' && s.total > 0 ? Math.min(100, Math.floor(s.done / s.total * 100)) : null;
  };
  const size = (n: number): string => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
</script>


{#if devices.self}
  <div class="me">
    <span class="label">This device</span>
    {#if editing}
      <form class="edit" onsubmit={e => { e.preventDefault(); void saveName(); }}>
        <!-- svelte-ignore a11y_autofocus -->
        <input bind:value={name} maxlength="64" autofocus aria-label="Name of this device" />
        <button class="btn primary small" type="submit" disabled={!name.trim()}>Save</button>
        <button class="btn small" type="button" onclick={() => (editing = false)}>Cancel</button>
      </form>
    {:else}
      <div class="line"><strong>{devices.self.name}</strong><span class="sub">{kind(devices.self.platform)}</span><button class="link" onclick={startEdit}>Rename</button></div>
    {/if}
  </div>
{/if}

<div class="hfield head">
  <h3>Sync</h3>
  <Help>These are chosen on each device. Only what both devices have turned on is synced.</Help>
</div>
<div class="opts">
  <label class="check"><input type="checkbox" checked={devices.options.enabled} onchange={e => devices.setOption('enabled', e.currentTarget.checked)} /> Sync with my linked devices</label>
  <div class="sub" class:off={!devices.options.enabled}>
    <label class="check"><input type="checkbox" disabled={!devices.options.enabled} checked={devices.options.profile} onchange={e => devices.setOption('profile', e.currentTarget.checked)} /> Profile (picture, banner, profile card, user card)</label>
    <label class="check"><input type="checkbox" disabled={!devices.options.enabled} checked={devices.options.friends} onchange={e => devices.setOption('friends', e.currentTarget.checked)} /> Friends (new ones, and the ones you remove)</label>
    <label class="check indent"><input type="checkbox" disabled={!devices.options.enabled || !devices.options.friends} checked={devices.options.friendCards} onchange={e => devices.setOption('friendCards', e.currentTarget.checked)} /> Friends' profiles (their pictures and cards)</label>
    <label class="check"><input type="checkbox" disabled={!devices.options.enabled} checked={devices.options.addons} onchange={e => devices.setOption('addons', e.currentTarget.checked)} /> Add-Ons (torrent providers and updates provider; the newest change wins, removals too)</label>
    <label class="check"><input type="checkbox" disabled={!devices.options.enabled} checked={devices.options.servers} onchange={e => devices.setOption('servers', e.currentTarget.checked)} /> Servers and groups (saved servers with their passwords, and saved groups; the newest change wins, removals too)</label>
  </div>
</div>

<div class="hfield head">
  <h3>Linked devices</h3>
  <Help>
    <p>Devices you linked by scanning your identity's QR code. Linking keeps a permanent encrypted connection between them while Libertad is open on both. When both are connected, <strong>Sync</strong> brings what is new on either one to the other: profile pictures and cards, friends (also the ones you remove), your friends' pictures, your add-ons, and your saved servers and groups (the newest change of each wins, removals too). Group messages are not copied: members share them as before.</p>
    <p>Removing a friend deletes everything kept about them (their pictures, cards and friend code) and, at the next sync, on your linked devices too, unless you added them again after. A profile picture or card is taken from the device that changed it last.</p>
  </Help>
</div>
<ul class="list">
  {#each devices.list as d (d.key)}
    {@const s = devices.sync[d.key]}
    <li class:online={d.online}>
      <div class="head">
        <span class="dot" class:on={d.online} aria-hidden="true"></span>
        <strong>{d.name}</strong>
        <span class="sub">{kind(d.platform)}</span>
        <span class="grow"></span>
        <label class="check once" title="When the app opens and this device is connected, start one sync"><input type="checkbox" checked={devices.autoSync.includes(d.key)} onchange={e => devices.setAutoSync(d.key, e.currentTarget.checked)} /> Sync on startup</label>
        {#if d.online}<button class="btn small primary" disabled={devices.busy(d.key) || !devices.options.enabled} onclick={() => devices.syncNow(d.key)}>{devices.busy(d.key) ? 'Syncing...' : 'Sync'}</button>{/if}
        <button class="btn small" onclick={() => unlink(d)}>Unlink</button>
      </div>
      <p class="meta">{seen(d)}</p>
      <p class="meta">Linked {date(d.pairedAt)}{identityName(d) ? ` for the identity ${identityName(d)}` : ''}</p>
      {#if s?.state === 'running'}
        <p class="status" aria-live="polite">{s.incoming ? `${d.name} started a sync. ` : ''}{stage[s.stage]}{s.stage === 'exchanging' && s.total ? ` ${size(s.done)} of ${size(s.total)}` : ''}</p>
        <div class="track" class:busy={pct(d) === null} role="progressbar" aria-label="Sync progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct(d) ?? undefined}><span style:width="{pct(d) ?? 100}%"></span></div>
      {:else if s?.state === 'done'}
        <p class="status ok" aria-live="polite">Synced {date(s.at)}. {summary(d)}</p>
        {#if s.result?.here.skipped.length}<p class="status warn">Not every picture could be used: {s.result.here.skipped.join('; ')}.</p>{/if}
      {:else if s?.state === 'error'}
        <p class="status warn" aria-live="polite">{s.error}</p>
      {/if}
    </li>
  {:else}
    <li class="empty">
      {#if devices.loaded}
        No devices linked yet. {phone
          ? 'On your computer, open Settings, Identities, press QR Code on the identity and turn on the WebRTC option, then Start. Here, choose Add identity, Scan QR Code, turn on the same option and scan the codes.'
          : 'Open Settings, Identities and press QR Code on the identity, turn on the option to create and connect WebRTC, and Start. On the other device, choose Add identity, Scan QR Code, turn on the same option and scan the codes.'}
      {:else}Loading...{/if}
    </li>
  {/each}
</ul>

{#if devices.state.error || devices.error}
  <p class="help warn">{devices.error || devices.state.error}</p>
  {#if devices.list.length && !devices.state.running}<button class="btn" onclick={() => devices.retry()}>Try again</button>{/if}
{:else if devices.list.length && !devices.state.running && devices.loaded}
  <p class="help">Not connected to the network yet...</p>
{/if}

<style>
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .warn { color: var(--danger); overflow-wrap: anywhere; }
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  .label { font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-faint); }
  .me { margin-top: 16px; padding: 10px 12px; background: var(--bg-0); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 4px; }
  .line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .edit { display: flex; gap: 8px; align-items: center; }
  .edit input { flex: 1; min-width: 0; }
  .sub { font-size: 13px; color: var(--text-dim); }
  .opts { margin-top: 8px; padding: 10px 12px; background: var(--bg-0); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 6px; }
  .opts .sub { display: flex; flex-direction: column; gap: 6px; margin-left: 24px; }
  .opts .sub.off { opacity: 0.55; }
  .check { display: flex; align-items: center; gap: 8px; font-size: 14px; color: var(--text); cursor: pointer; }
  .check.indent { margin-left: 24px; }
  .check.once { font-size: 13px; color: var(--text-dim); }
  .link { color: var(--link); font-size: 13px; }
  .link:hover { text-decoration: underline; }
  .list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  li { padding: 10px 12px; background: var(--bg-0); border: 1px solid var(--line); }
  li.online { border-color: var(--speaking); }
  li.empty { font-size: 13px; color: var(--text-dim); }
  .head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .grow { flex: 1; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--text-faint); flex: none; }
  .dot.on { background: var(--speaking); }
  .small { padding: 5px 12px; font-size: 13px; }
  .meta { margin: 4px 0 0; font-size: 13px; color: var(--text-dim); }
  .status { margin: 8px 0 0; font-size: 13px; color: var(--text); overflow-wrap: anywhere; }
  .status.ok { color: var(--speaking); }
  .status.warn { color: var(--danger); }
  .track { height: 6px; margin-top: 8px; background: var(--bg-2); border: 1px solid var(--line); overflow: hidden; }
  .track span { display: block; height: 100%; background: var(--accent, #7c6cff); transition: width 300ms; }
  .track.busy span { width: 35% !important; animation: slide 1.1s ease-in-out infinite alternate; transition: none; }
  @keyframes slide { from { margin-left: 0; } to { margin-left: 65%; } }
  @media (prefers-reduced-motion: reduce) { .track.busy span { animation: none; width: 100% !important; } }
</style>
