<script lang="ts">
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { native, type IdentitySummary } from '../lib/native.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { identities } from '../lib/identities.svelte.ts';
  import { isAndroid } from '../lib/platform.ts';
  import IdentityScan from './IdentityScan.svelte';
  import { devices } from '../lib/devices.svelte.ts';
  import { receiveExtra, type ExtraResult, type PairProgress } from '../lib/pair.ts';
  import PairBar from './PairBar.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';

  // setup: first start (marks setup as done at the end); add: adding another identity from Settings
  let { mode = 'setup', onclose }: { mode?: 'setup' | 'add'; onclose: () => void } = $props();

  type Step = 'welcome' | 'create' | 'import' | 'scan' | 'backup' | 'done';
  let step = $state<Step>('welcome');
  let busy = $state(false);
  let error = $state('');
  let result = $state<IdentitySummary | null>(null);
  let mumble = $state<{ name: string } | null>(null);

  // create
  let name = $state('');
  let email = $state('');
  // import
  let file = $state<File | null>(null);
  let filePassword = $state('');
  // scan: the identity is read first (codes 1 to 4); with the WebRTC option on, the fifth code follows and brings the rest
  let wantExtra = $state(false);
  let phase = $state<'identity' | 'extra'>('identity');
  let extraNote = $state('');
  // Once connected to the computer: how far the receiving is
  let extraProgress = $state<PairProgress | null>(null);
  let received = $state<ExtraResult | null>(null);
  // backup
  let backupPassword = $state('');
  let backupConfirm = $state('');
  let savedTo = $state('');

  // svelte-ignore state_referenced_locally
  const existing = mode === 'setup' ? identities.default : undefined;

  native?.identities.findMumble().then(m => (mumble = m));

  async function run(task: () => Promise<IdentitySummary>, next: Step) {
    busy = true;
    error = '';
    try {
      result = await task();
      await identities.refresh();
      step = next;
    } catch (e) {
      error = (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    } finally {
      busy = false;
    }
  }

  // Suggest the identity's name as the username in the connect dialog
  let useAsUsername = $state(true);
  const create = (e: SubmitEvent) => {
    e.preventDefault();
    run(async () => {
      const created = await native!.identities.create(name.trim(), email.trim());
      if (useAsUsername) store.setIdentityName(created.id, name);
      return created;
    }, 'backup');
  };

  const importFile = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    run(() => native!.identities.importP12(bytes, filePassword, ''), 'done');
  };

  // A code from the other device's Identities > QR Code: the same certificate and key, as a backup would bring
  // (when it fails the scanner comes back, because it is only shown while nothing is being imported)
  async function scanned(text: string) {
    await run(() => native!.identities.importShare(text), wantExtra ? 'scan' : 'done');
    // The identity is in; the camera goes on to the fifth code, which sets up the WebRTC connection for the rest
    if (wantExtra && !error) phase = 'extra';
  }

  // The fifth code: starts the WebRTC connection to the desktop app and receives what was chosen there. The identity exists already,
  // so a failure leaves it as it is and the scanner comes back to try again (it is only shown while nothing is being received).
  async function scannedExtra(code: string) {
    if (!result) return;
    busy = true;
    error = '';
    extraNote = 'Reaching the other device...';
    extraProgress = null;
    try {
      received = await receiveExtra(code, result.id, s => (extraNote = s), p => (extraProgress = p));
      // The other device synced its add-ons, so this one takes part in that from now on too
      if (received.addons) devices.setOption('addons', true);
      // The same for the saved servers and groups
      if (received.servers !== null || received.groups !== null) devices.setOption('servers', true);
      // The friend list and their pictures are shown now, not after the next start of the app
      void p2p.refresh();
      step = 'done';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      extraProgress = null;
      busy = false;
    }
  }

  const receivedText = $derived.by(() => {
    const r = received;
    if (!r) return '';
    const items: string[] = [];
    if (r.profile) items.push('your profile card');
    if (r.friends !== null) items.push(`${r.friends} new friend${r.friends === 1 ? '' : 's'}`);
    if (r.pictures) items.push(`${r.pictures} friend picture${r.pictures === 1 ? '' : 's'}`);
    if (r.addons) items.push('your add-ons');
    if (r.servers) items.push(`${r.servers} server${r.servers === 1 ? '' : 's'}`);
    if (r.groups) items.push(`${r.groups} group${r.groups === 1 ? '' : 's'}`);
    return items.join(' and ');
  });

  const importMumble = () => run(() => native!.identities.importMumble(''), 'done');

  function keepExisting() {
    result = existing ?? null;
    step = 'backup';
  }

  async function saveBackup() {
    if (!result) return;
    busy = true;
    error = '';
    try {
      const path = await native!.identities.exportP12(result.id, backupPassword);
      if (path) {
        savedTo = path;
        step = 'done';
      }
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  async function finish() {
    if (mode === 'setup') await native?.identities.finishSetup();
    await identities.refresh();
    onclose();
  }

  const title = $derived(mode === 'setup' ? 'Set up your identity' : 'Add an identity');
  const passwordsOk = $derived(backupPassword.length >= 8 && backupPassword === backupConfirm);
</script>

<Modal {title} onclose={mode === 'setup' ? finish : onclose} width={560}>
  {#if step === 'welcome'}
    <p>Mumble recognizes you by a <strong>certificate</strong>, not by a password. Registered names, admin rights and friends lists on servers are tied to it, so it is worth setting up once and keeping a backup.</p>
    <div class="choices">
      <button class="choice" onclick={() => (step = 'create')}>
        <Icon name="plus" /><span><strong>Create a new identity</strong><small>Start fresh with a new certificate</small></span>
      </button>
      {#if mumble}
        <button class="choice" disabled={busy} onclick={importMumble}>
          <Icon name="download" /><span><strong>Use my Mumble desktop identity</strong><small>Found "{mumble.name}" from the desktop client; keeps your registrations</small></span>
        </button>
      {/if}
      <button class="choice" onclick={() => (step = 'import')}>
        <Icon name="file" /><span><strong>Import a certificate file</strong><small>A .p12 or .pfx backup, for example exported from Mumble</small></span>
      </button>
      {#if isAndroid()}
        <button class="choice" onclick={() => { error = ''; phase = 'identity'; received = null; step = 'scan'; }}>
          <Icon name="camera" /><span><strong>Scan QR Code</strong><small>Import an identity from your other device: same certificate, same registrations</small></span>
        </button>
      {/if}
      {#if existing}
        <button class="choice" onclick={keepExisting}>
          <Icon name="shield" /><span><strong>Keep the current identity</strong><small>"{existing.name}", created automatically earlier</small></span>
        </button>
      {/if}
    </div>
  {:else if step === 'create'}
    <form id="w-create" onsubmit={create}>
      <p>The name is stored in the certificate and helps you tell identities apart. Servers show the username you enter when connecting, not this.</p>
      <label for="w-name">Name</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input id="w-name" bind:value={name} required autofocus placeholder="e.g. your nickname" />
      <label class="check"><input type="checkbox" bind:checked={useAsUsername} /> Use this name as my username when connecting with this identity</label>
      <label for="w-email">Email <span class="opt">(optional, stored in the certificate)</span></label>
      <input id="w-email" type="email" bind:value={email} />
    </form>
  {:else if step === 'import'}
    <form id="w-import" onsubmit={importFile}>
      <label for="w-file">Certificate file</label>
      <input id="w-file" type="file" accept=".p12,.pfx,application/x-pkcs12" onchange={e => (file = (e.currentTarget as HTMLInputElement).files?.[0] ?? null)} />
      <label for="w-fpass">Password <span class="opt">(leave empty if it has none)</span></label>
      <input id="w-fpass" type="password" bind:value={filePassword} autocomplete="off" />
    </form>
  {:else if step === 'scan' && phase === 'identity'}
    <p>On the device that has the identity, open Settings, Identities, and press <strong>QR Code</strong> on it.</p>
    {#if !busy}<IdentityScan found={scanned} extra={wantExtra} />{:else}<p>Importing...</p>{/if}
    <label class="check"><input type="checkbox" bind:checked={wantExtra} disabled={busy} /> Link this device and receive the additional data too (WebRTC), as the fifth code. Turn on the same option on the other device.</label>
  {:else if step === 'scan'}
    <p>Identity <strong>{result?.name}</strong> is imported. Now the fifth code: keep the camera on the QR code on the other device until it shows.</p>
    {#if !busy}<IdentityScan want="extra" found={scannedExtra} />{:else if extraProgress}<PairBar progress={extraProgress} receiving />{:else}<p>{extraNote}</p>{/if}
  {:else if step === 'backup' && result}
    <p>Identity <strong>{result.name}</strong> is ready.</p>
    <p class="mono">{result.fingerprint}</p>
    <p>If this computer dies, the certificate goes with it, and so do your registrations. Save a password-protected backup now; the desktop Mumble client can import it too.</p>
    <label for="w-bpass">Backup password <span class="opt">(at least 8 characters)</span></label>
    <input id="w-bpass" type="password" bind:value={backupPassword} autocomplete="new-password" />
    <label for="w-bconf">Repeat password</label>
    <input id="w-bconf" type="password" bind:value={backupConfirm} autocomplete="new-password" />
  {:else if step === 'done'}
    <p>You are set up{result ? ` as ${result.name}` : ''}.</p>
    {#if result}<p class="mono">{result.fingerprint}</p>{/if}
    {#if savedTo}<p class="ok">Backup saved to {savedTo}</p>{/if}
    {#if received?.linked}<p class="ok">Linked with {received.linked}: see Settings, Devices.</p>{/if}
    {#if receivedText}<p class="ok">Received over WebRTC: {receivedText}.</p>{/if}
    {#if received?.skipped.length}<p class="error">Not every picture could be used: {received.skipped.join('; ')}.</p>{/if}
    <p class="dim">Manage identities, pick one per server and export backups in Settings.</p>
  {/if}

  {#if error}<p class="error">{error}</p>{/if}

  {#snippet footer()}
    {#if step === 'welcome'}
      {#if mode === 'add'}<button class="btn" onclick={onclose}>Cancel</button>{/if}
    {:else if step === 'create'}
      <button class="btn" onclick={() => (step = 'welcome')}>Back</button>
      <button class="btn primary" type="submit" form="w-create" disabled={busy || !name.trim()}>{busy ? 'Generating...' : 'Create'}</button>
    {:else if step === 'import'}
      <button class="btn" onclick={() => (step = 'welcome')}>Back</button>
      <button class="btn primary" type="submit" form="w-import" disabled={busy || !file}>Import</button>
    {:else if step === 'scan' && phase === 'extra'}
      <!-- The identity is imported already: leaving now keeps it, and only the additional data is skipped -->
      <button class="btn" disabled={busy} onclick={() => { error = ''; step = 'done'; }}>Skip the additional data</button>
    {:else if step === 'scan'}
      <button class="btn" onclick={() => { error = ''; step = 'welcome'; }}>Back</button>
    {:else if step === 'backup'}
      <button class="btn" onclick={() => (step = 'done')}>Skip for now</button>
      <button class="btn primary" disabled={busy || !passwordsOk} onclick={saveBackup}>Save backup...</button>
    {:else}
      <button class="btn primary" onclick={finish}>Done</button>
    {/if}
  {/snippet}
</Modal>

<style>
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 14px; }
  p { color: var(--text-dim); margin: 10px 0 0; }
  p strong { color: var(--text); }
  .choices { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
  .choice { display: flex; align-items: center; gap: 14px; padding: 13px 16px; text-align: left; background: var(--bg-2); border: 1px solid var(--line-strong); transition: background 120ms var(--ease), border-color 120ms var(--ease); }
  .choice:hover:not(:disabled) { border-color: var(--accent); background: var(--bg-hover); }
  .choice span { display: flex; flex-direction: column; gap: 1px; }
  .choice :global(svg) { flex: none; color: var(--text-dim); }
  .choice small { color: var(--text-dim); font-size: 13px; }
  .opt { text-transform: none; font-weight: 400; letter-spacing: 0; color: var(--text-faint); }
  .mono { font: 12px var(--mono); overflow-wrap: anywhere; color: var(--text); }
  .ok { color: var(--speaking); overflow-wrap: anywhere; }
  .dim { font-size: 13px; }
  .error { color: var(--danger); }
</style>
