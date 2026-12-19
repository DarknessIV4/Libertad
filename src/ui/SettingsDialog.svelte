<script lang="ts">
  import { onDestroy } from 'svelte';
  import Help from './Help.svelte';
  import Dropdown from './Dropdown.svelte';
  import Modal from './Modal.svelte';
  import VoiceSettings from './VoiceSettings.svelte';
  import IdentityList from './IdentityList.svelte';
  import AppearanceSettings from './AppearanceSettings.svelte';
  import CustomizationSettings from './CustomizationSettings.svelte';
  import SoundSettings from './SoundSettings.svelte';
  import ShortcutSettings from './ShortcutSettings.svelte';
  import AndroidSystem from './AndroidSystem.svelte';
  import DevicesSettings from './DevicesSettings.svelte';
  import DeveloperSettings from './DeveloperSettings.svelte';
  import AddOnsSettings from './AddOnsSettings.svelte';
  import GroupsSettings from './GroupsSettings.svelte';
  import NetworkingSettings from './NetworkingSettings.svelte';
  import AccountsSettings from './AccountsSettings.svelte';
  import QuickSettings from './QuickSettings.svelte';
  import Icon from './Icon.svelte';
  import { isAndroid } from '../lib/platform.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { native, desktop } from '../lib/native.ts';
  import { devices } from '../lib/devices.svelte.ts';

  // The tabs people see are the leaves; each belongs to a supertab (Voice & Sounds, Appearance, Experience, Profile, Add-Ons).
  // The older names ('files', 'accessibility', 'devices'...) are still accepted from the places that open Settings.
  type Tab = 'quick' | 'voice' | 'voice-input' | 'sounds' | 'themes' | 'interface' | 'shortcuts' | 'networking' | 'groups' | 'system' | 'developer' | 'customization' | 'identities' | 'accounts' | 'addons';
  type Asked = Tab | 'appearance' | 'accessibility' | 'files' | 'devices';
  const LEGACY: Record<string, Tab> = { appearance: 'themes', accessibility: 'shortcuts', files: 'networking', devices: 'identities' };
  const leaf = (t: Asked): Tab => (LEGACY[t] ?? t) as Tab;

  let { onclose, tab: initialTab = 'quick' }: { onclose: () => void; tab?: Asked } = $props();

  // svelte-ignore state_referenced_locally
  let tab = $state<Tab>(leaf(initialTab));
  const s = store.settings;

  // System (desktop app): what Chromium reads at start-up, so changes need a restart
  let hwAccel = $state(true);
  let hwStarted = $state(true);
  let hwError = $state('');
  let gpu = $state('auto');
  let gpuStarted = $state('auto');
  let gpuReverted = $state('');
  let gpus = $state<{ id: string; label: string; kind: string }[]>([]);
  let autoUpdate = $state(true);
  let throttle = $state(true);
  let throttleError = $state('');
  // Linux on a Wayland desktop only (null elsewhere): the window system the app runs on; a change applies after a restart
  let display = $state<'x11' | 'wayland'>('x11');
  let displayStarted = $state<'x11' | 'wayland'>('x11');
  let displayChoice = $state(false);
  let displayError = $state('');
  let updBusy = $state(false);
  let updMsg = $state('');
  async function setAutoUpdate() {
    try { await desktop!.system.setAutoUpdate(autoUpdate); }
    catch (e) { autoUpdate = !autoUpdate; updMsg = `Could not save: ${(e as Error).message}`; }
  }
  // Checks, and when there is an update, opens the update window (with its Changelog button) to ask before anything is downloaded
  async function updateNow() {
    updBusy = true; updMsg = 'Checking for updates...';
    try {
      const u = await desktop!.update.check();
      if (!u.available) { updMsg = `Libertad ${u.current} is up to date.`; return; }
      updMsg = `Libertad ${u.latest} is available.`;
      window.dispatchEvent(new CustomEvent('libertad:update-found', { detail: { current: u.current, latest: u.latest, kind: u.kind, size: u.size, name: u.name, body: u.body } }));
    } catch (e) { updMsg = `Update check failed: ${(e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`; }
    finally { updBusy = false; }
  }
  let startup = $state(false);
  let startupError = $state('');
  $effect(() => {
    if (tab === 'system' && desktop) desktop.system.get().then(i => { hwAccel = hwStarted = i.hardwareAcceleration; gpu = gpuStarted = i.gpu ?? 'auto'; gpus = i.gpus ?? []; gpuReverted = i.gpuReverted ?? ''; autoUpdate = i.autoUpdate; throttle = i.throttleWhenHidden; startup = i.launchOnStartup; displayChoice = !!i.displayServer; if (i.displayServer) { display = i.displayServer.choice; displayStarted = i.displayServer.running; } }).catch(() => {});
  });
  async function setStartup() {
    startupError = '';
    try { await desktop!.system.setLaunchOnStartup(startup); }
    catch (e) { startup = !startup; startupError = `Could not save: ${(e as Error).message}`; }
  }
  async function setThrottle() {
    throttleError = '';
    try { await desktop!.system.setThrottleWhenHidden(throttle); }
    catch (e) { throttle = !throttle; throttleError = `Could not save: ${(e as Error).message}`; }
  }
  async function setDisplay() {
    displayError = '';
    try { await desktop!.system.setDisplayServer(display); }
    catch (e) { display = displayStarted; displayError = `Could not save: ${(e as Error).message}`; }
  }
  async function setHwAccel() {
    hwError = '';
    try { await desktop!.system.setHardwareAcceleration(hwAccel); }
    catch (e) { hwAccel = !hwAccel; hwError = `Could not save: ${(e as Error).message}`; }
  }
  async function setGpu() {
    hwError = '';
    try { await desktop!.system.setGpu(gpu); }
    catch (e) { gpu = gpuStarted; hwError = `Could not save: ${(e as Error).message}`; }
  }

  type Sub = { id: Tab; label: string };
  type Super = { id: string; label: string; icon: string; subs: Sub[] };
  // The Developer tab sits right under System and exists only while "Developer Menu" (the last item of the System tab) is on
  const supers: Super[] = $derived([
    { id: 'quick', label: 'Quick Settings', icon: 'speed', subs: [] },
    { id: 'voice-sounds', label: 'Voice & Sounds', icon: 'mic', subs: [{ id: 'voice', label: 'Voice' }, { id: 'voice-input', label: 'Input Engine' }, { id: 'sounds', label: 'Sounds' }] },
    { id: 'appearance', label: 'Appearance', icon: 'image', subs: [{ id: 'themes', label: 'Themes' }, { id: 'interface', label: 'Interface' }] },
    { id: 'experience', label: 'Experience', icon: 'settings', subs: [
      { id: 'shortcuts', label: 'Shortcuts' },
      { id: 'networking', label: 'Networking' },
      { id: 'groups', label: 'Groups' },
      ...(desktop || isAndroid() ? [{ id: 'system' as Tab, label: 'System' }] : []),
      ...((desktop || isAndroid()) && s.developerMenu ? [{ id: 'developer' as Tab, label: 'Developer' }] : [])
    ] },
    { id: 'profile', label: 'Profile', icon: 'user', subs: [
      { id: 'customization' as Tab, label: 'Customization' },
      ...(native ? [{ id: 'identities' as Tab, label: 'Identities' }] : []),
      ...(desktop ? [{ id: 'accounts' as Tab, label: 'Accounts' }] : [])
    ] },
    { id: 'addons', label: 'Add-Ons', icon: 'plus', subs: [] }
  ]);
  const activeSuper = $derived(supers.find(g => g.subs.length ? g.subs.some(x => x.id === tab) : g.id === tab));
  // The Developer Menu is heavy, so it only stays on while Settings is open: leaving Settings turns it off again (and it is off at every start)
  onDestroy(() => { if (s.developerMenu) { s.developerMenu = false; store.saveSettings(); } });
  // Turned off (or never on) while the tab is asked for: back to System
  $effect(() => { if (tab === 'developer' && !((desktop || isAndroid()) && s.developerMenu)) tab = 'system'; });
  // Identities not available here (a browser without the native side): the first tab
  $effect(() => { if (!activeSuper) tab = 'quick'; });


  // All the tabs of a supertab are one long page of sections. The list on the left stays where it is, shows the section being read, and a click takes you there.
  let layoutEl = $state<HTMLElement>();
  let manual = false; // a click chose the section: the scrolling it caused must not change it back
  function scroller(): HTMLElement | null {
    for (let e = layoutEl?.parentElement ?? null; e; e = e.parentElement) {
      const o = getComputedStyle(e).overflowY;
      if (o === 'auto' || o === 'scroll') return e;
    }
    return null;
  }
  function goTo(id: Tab) {
    tab = id;
    manual = true;
    document.getElementById(`sec-${id}`)?.scrollIntoView({ block: 'start' });
  }
  function openSuper(g: Super) {
    tab = g.subs[0]?.id ?? (g.id as Tab);
    manual = true;
    scroller()?.scrollTo({ top: 0 });
  }
  $effect(() => {
    const box = scroller();
    if (!box || !layoutEl) return;
    const free = () => { manual = false; };
    const spy = () => {
      if (manual) return;
      const top = box.getBoundingClientRect().top + 24;
      let current: Tab | null = null;
      for (const el of layoutEl!.querySelectorAll<HTMLElement>('section.sec')) {
        if (el.getBoundingClientRect().top <= top) current = el.dataset.tab as Tab;
      }
      // At the very end the last section may never reach the top
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 2) {
        const all = layoutEl!.querySelectorAll<HTMLElement>('section.sec');
        if (all.length && box.scrollTop > 0) current = all[all.length - 1].dataset.tab as Tab;
      }
      if (current && current !== tab) tab = current;
    };
    box.addEventListener('scroll', spy, { passive: true });
    for (const ev of ['wheel', 'touchmove', 'keydown', 'pointerdown']) box.addEventListener(ev, free, { passive: true });
    return () => {
      box.removeEventListener('scroll', spy);
      for (const ev of ['wheel', 'touchmove', 'keydown', 'pointerdown']) box.removeEventListener(ev, free);
    };
  });
  // Opened on a tab (from elsewhere in the app): take the page to its section
  $effect(() => { if (layoutEl) queueMicrotask(() => { if (tab !== activeSuper?.subs[0]?.id) document.getElementById(`sec-${tab}`)?.scrollIntoView({ block: 'start' }); }); return; });

  // Devices: shown once one is linked; until then, how to link one
  const noDevices = $derived(devices.loaded && !devices.list.length);
</script>

{#snippet content(id: Tab)}
  {#if id === 'quick'}
    <QuickSettings goto={x => goTo(x as Tab)} />
  {:else if id === 'voice'}
    <VoiceSettings part="devices" />
  {:else if id === 'voice-input'}
    <VoiceSettings part="engine" />
  {:else if id === 'sounds'}
    <SoundSettings />
  {:else if id === 'themes'}
    <AppearanceSettings part="themes" />
  {:else if id === 'interface'}
    <AppearanceSettings part="interface" />
  {:else if id === 'shortcuts'}
    <div class="hrow">
      <label class="check first"><input type="checkbox" bind:checked={s.hints} onchange={() => store.saveSettings()} /> Show hints when the pointer rests on buttons and icons</label>
      <Help>Hints are the small labels that appear on hover. Screen readers get the names either way.</Help>
    </div>
    <ShortcutSettings />
  {:else if id === 'networking'}
    <NetworkingSettings />
  {:else if id === 'groups'}
    <GroupsSettings />
  {:else if id === 'addons'}
    <AddOnsSettings />
  {:else if id === 'system' && !desktop}
    <AndroidSystem />
  {:else if id === 'system'}
    {#if desktop}
      <div class="row kept">
        <label class="check first"><input type="checkbox" bind:checked={autoUpdate} onchange={setAutoUpdate} /> Auto update</label>
        <button class="btn" disabled={updBusy} onclick={updateNow}>Update</button>
        <button class="btn" onclick={() => window.dispatchEvent(new CustomEvent('libertad:downgrade-open'))}>Downgrade</button>
        <Help>Checks GitHub when Libertad starts (it compares the release file's checksum with yours) and asks before downloading it. The Update button checks the same way and shows the update window, with its changelog, before anything is installed. Downgrade lists the older releases on GitHub so you can go back to one.</Help>
      </div>
      {#if updMsg}<p class="help">{updMsg}</p>{/if}
    {/if}
    <div class="hrow">
      <label class="check"><input type="checkbox" bind:checked={hwAccel} onchange={setHwAccel} /> Use hardware acceleration</label>
      <Help>Lets the graphics card draw the app, encode and decode shared screens, and convert videos for Torrent Together (HEVC, Blu-ray, DTS), which takes load off the processor. Turn it off if the picture flickers, tears or streams glitch.</Help>
    </div>
    {#if hwAccel && gpus.length > 1}
      <label for="s-gpu">Video encoding and decoding</label>
      <div class="hfield">
        <Dropdown id="s-gpu" value={gpu} options={[{ value: 'auto', label: 'Automatic' }, { value: 'software', label: 'Software (processor only)' }, ...gpus.map(g => ({ value: g.id, label: g.label }))]} onchange={v => { gpu = v; setGpu(); }} />
        <Help>This computer has more than one graphics chip. On Linux the separate card (NVIDIA) has no video encoder the app can use, while the integrated chip (AMD, Intel) usually has, so streams and calls with video then cost far less processor. Only the video work moves: the window is still drawn by the card that draws your desktop. Choosing the NVIDIA card uses its decoder (needs the nvidia-vaapi-driver package, and it can decode but not encode). Software keeps all video work on the processor, whatever graphics chips the computer has. Screen sharing and calls with video are encoded by the chip chosen here when it has an encoder (the integrated AMD or Intel chip does, NVIDIA does not on Linux); otherwise by the processor.</Help>
      </div>
    {/if}
    {#if gpuReverted}<p class="help warn">The graphics card you chose did not show a picture (the window stayed black), so Automatic was restored.</p>{/if}
    {#if hwAccel !== hwStarted || gpu !== gpuStarted}
      <div class="row kept">
        <p class="help">Restart Libertad to apply this.</p>
        <button class="btn primary" onclick={() => desktop!.system.relaunch()}>Restart now</button>
      </div>
    {/if}
    {#if hwError}<p class="help warn">{hwError}</p>{/if}
    {#if desktop}
      <div class="hrow">
        <label class="check"><input type="checkbox" bind:checked={throttle} onchange={setThrottle} /> Throttle when hidden</label>
        <Help>While Libertad is minimized or hidden to the tray, it stops drawing the app and frees the pictures, GIFs and videos it held, which takes a good part of the memory it uses. Voice, the connection, chat messages and other people's profile changes carry on, and files that others send are not downloaded (even under the automatic download limit) until the window is back. Audio of shared streams and Watch Together pauses meanwhile. Applies at once.</Help>
      </div>
      {#if throttleError}<p class="help warn">{throttleError}</p>{/if}
    {/if}
    {#if desktop && displayChoice}
      <label for="s-display">Window system</label>
      <div class="hfield">
        <Dropdown id="s-display" value={display} options={[{ value: 'x11', label: 'X11 (recommended)' }, { value: 'wayland', label: 'Wayland' }]} onchange={v => { display = v as 'x11' | 'wayland'; setDisplay(); }} />
        <Help>Your desktop runs Wayland. X11 runs Libertad through XWayland. On Wayland the call bar can not do three things: it does not stay on top of other windows when you drag it out of the app, it does not follow the mouse while you drag it, and it does not pop back into the app when you drop it on the app.</Help>
      </div>
      {#if display !== displayStarted}
        <div class="row kept">
          <p class="help">Restart Libertad to apply this.</p>
          <button class="btn primary" onclick={() => desktop!.system.relaunch()}>Restart now</button>
        </div>
      {/if}
      {#if displayError}<p class="help warn">{displayError}</p>{/if}
    {/if}
    {#if desktop}
      <div class="hrow">
        <label class="check"><input type="checkbox" bind:checked={startup} onchange={setStartup} /> Run on system startup</label>
        <Help>Starts Libertad when you sign in to your computer.</Help>
      </div>
      {#if startupError}<p class="help warn">{startupError}</p>{/if}
    {/if}
    <div class="hrow">
      <label class="check"><input type="checkbox" bind:checked={store.settings.connectOnStart} onchange={() => store.saveSettings()} /> Connect to the last channel on app startup</label>
      <Help>When Libertad opens, it connects to the server you were last on and joins the channel you were last in.</Help>
    </div>
    <!-- KEEP THIS LAST: "Developer Menu" must stay at the very bottom of the System tab. Anything new for System goes above it. -->
    {#if desktop}
      <div class="hrow">
        <label class="check"><input type="checkbox" bind:checked={s.developerMenu} onchange={() => store.saveSettings()} /> Developer Menu</label>
        <Help>Adds a Developer tab under System with tools for testing and finding problems: saving the app logs, trying the update popup, device and graphics details, hardware acceleration and codec checks, and live memory and process numbers.</Help>
      </div>
    {/if}
  {:else if id === 'developer'}
    {#if (desktop || isAndroid()) && s.developerMenu}<DeveloperSettings />{/if}
  {:else if id === 'customization'}
    <CustomizationSettings />
  {:else if id === 'accounts'}
    <AccountsSettings />
  {:else if id === 'identities'}
    <p class="help first">Servers recognize you by your certificate. The default is used unless a server is set to another one.</p>
    <IdentityList />
    {#if native?.devices}
      <h3>Devices</h3>
      {#if noDevices}
        <p class="help">No device is added yet. To control the settings of your devices, add one first: open <strong>QR Code</strong> on an identity above, turn on the option to create and connect WebRTC, and press Start. On the other device, choose Add identity, Scan QR Code, turn on the same option and scan the codes. The device settings appear here once it is added.</p>
      {:else if !devices.loaded}
        <p class="help">Loading...</p>
      {:else}
        <DevicesSettings />
      {/if}
    {/if}
  {/if}
{/snippet}

<Modal title="Settings" onclose={onclose} width={880}>
  <div class="layout" bind:this={layoutEl}>
  <nav class="tabs" aria-label="Settings sections">
    {#each supers as g (g.id)}
      {@const open = activeSuper?.id === g.id}
      <button class="super" class:open aria-expanded={g.subs.length ? open : undefined} aria-current={!g.subs.length && open ? 'page' : undefined} onclick={() => openSuper(g)}>
        <Icon name={g.icon} size={18} /><span>{g.label}</span>
      </button>
      {#if g.id === 'quick'}<hr class="sep" />{/if}
      {#if open && g.subs.length}
        <div class="subs">
          {#each g.subs as x (x.id)}
            <button aria-current={tab === x.id ? 'true' : undefined} class:active={tab === x.id} onclick={() => goTo(x.id)}>{x.label}</button>
          {/each}
        </div>
      {/if}
    {/each}
  </nav>

  <div class="pane">
    {#if activeSuper?.subs.length}
      {#each activeSuper.subs as x (x.id)}
        <section id="sec-{x.id}" class="sec" data-tab={x.id}>
          <h2>{x.label}</h2>
          {@render content(x.id)}
        </section>
      {/each}
    {:else}
      {@render content(tab)}
    {/if}
  </div>
  </div>

  {#snippet footer()}
    <button class="btn primary" onclick={onclose}>Done</button>
  {/snippet}
</Modal>

<style>
  /* Discord-like: one long page of sections that stays put on the left; supertabs listed on the left, the open one unfolds its tabs under it with a line beside them; a row of tabs on narrow windows */
  /* A steady size, so the dialog does not jump between sections */
  .layout { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 28px; align-items: start; min-height: min(600px, calc(100vh - 190px)); }
  .tabs { position: sticky; top: 0; display: flex; flex-direction: column; gap: 2px; padding-top: 6px; }
  .tabs button { padding: 8px 10px; text-align: left; color: var(--text-dim); font-weight: 500; white-space: nowrap; transition: background 120ms var(--ease), color 120ms var(--ease); }
  .tabs button:hover { background: var(--bg-hover); color: var(--text); }
  .super { display: flex; align-items: center; gap: 10px; font-weight: 600; }
  .super.open { background: var(--bg-active); color: var(--text); font-weight: 650; }
  .sep { width: 100%; border: 0; border-top: 1px solid var(--line); margin: 6px 0; }
  .subs { display: flex; flex-direction: column; margin: 2px 0 6px 18px; border-left: 2px solid var(--line); }
  .subs button { position: relative; padding: 6px 12px; margin-left: -2px; border-left: 2px solid transparent; }
  .subs button.active { color: var(--text); font-weight: 600; border-left-color: var(--accent); background: none; box-shadow: none; }
  .pane { min-width: 0; }
  .sec + .sec { margin-top: 36px; padding-top: 24px; border-top: 1px solid var(--line); }
  .sec h2 { margin: 0 0 4px; font-size: 20px; font-weight: 700; }
  @media (max-width: 760px) {
    .layout { grid-template-columns: minmax(0, 1fr); gap: 0; }
    /* A solid bar (the dialog's --bg-1; there is no plain --bg) from edge to edge and up to the top of the scrolling part, so the page does not
       show through or around the tabs as it scrolls under them */
    .tabs { position: sticky; top: -8px; z-index: 5; background: var(--bg-1); flex-direction: row; flex-wrap: wrap; align-items: center; margin: -8px -24px 4px; padding: 8px 24px 0; border-bottom: 1px solid var(--line); }
    .tabs button { padding: 8px 12px; }
    .super.open { background: none; box-shadow: inset 0 -2px 0 var(--accent); }
    .sep { width: 0; height: 22px; border-top: 0; border-left: 1px solid var(--line); margin: 0 6px; }
    .subs { flex-direction: row; flex-basis: 100%; margin: 0; border-left: 0; overflow-x: auto; order: 5; }
    .subs button { margin: 0; border-left: 0; padding: 8px 12px; }
    .subs button.active { box-shadow: inset 0 -2px 0 var(--accent); }
  }
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .row { display: flex; align-items: flex-end; gap: 8px; }
  .row.kept { align-items: center; margin-top: 10px; }
  .row.kept .help { flex: 1; margin: 0; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 14px; }
  input:disabled { opacity: 0.5; }
</style>
