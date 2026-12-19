<script lang="ts">
  import Help from './Help.svelte';
  // The System tab of Settings on Android (the desktop one is about Chromium start-up flags, GPUs and updates, none of which
  // exist here). Speaker choice, and shortcuts to the Android pages that decide whether a connection survives in the background.
  import { store } from '../lib/settings.svelte.ts';
  import { speakerPref, backgroundPref, capacitorConnectionService, setAndroidImmersive } from '../lib/android-service.ts';
  import { keepOnlineInBackground } from '../lib/android-background.ts';
  import { setAndroidSpeakerphone } from '../lib/native-android.ts';
  import { rawPipPlugin, enterPip, watchPip, pipProblem } from '../lib/android-pip.ts';
  import { withTimeout } from '../lib/capacitor-plugin.ts';
  import { checkAndroidUpdate, androidAutoUpdate } from '../lib/android-update.ts';

  // Updates: the same as on the desktop (Auto update asks at start-up; the Update button checks and then shows the update window, with its changelog, before installing)
  let autoUpdate = $state(androidAutoUpdate.get());
  let updBusy = $state(false);
  let updMsg = $state('');
  async function updateNow() {
    updBusy = true; updMsg = 'Checking for updates...';
    try {
      const u = await checkAndroidUpdate();
      if (!u.available) { updMsg = `Libertad ${u.current} is up to date.`; return; }
      updMsg = `Libertad ${u.latest} (${u.flavor}) is available.`;
      // The update window (with its Changelog button) asks before anything is downloaded
      window.dispatchEvent(new CustomEvent('libertad:update-found', { detail: { current: u.current, latest: u.latest, kind: 'apk', size: u.size, name: u.name, body: u.body, android: u } }));
    } catch (e) { updMsg = `Update check failed: ${(e as Error).message}`; }
    finally { updBusy = false; }
  }

  let loud = $state(speakerPref.get());
  let error = $state('');
  let note = $state('');

  async function setLoud() {
    speakerPref.set(loud);
    error = '';
    try { await setAndroidSpeakerphone(loud); }
    catch (e) { error = `Could not switch the sound: ${(e as Error).message}`; }
  }
  // The two background choices (kept on this phone; the native side keeps a copy for the boot receiver)
  let keepOnline = $state(backgroundPref.keepOnline());
  let showNote = $state(backgroundPref.showNotification());
  async function setKeepOnline() {
    error = '';
    try { await keepOnlineInBackground(keepOnline); }
    catch (e) { error = `Could not go online: ${msg(e)}`; }
  }
  function setShowNote() { backgroundPref.setShowNotification(showNote); }

  const PAGES = { battery: 'Battery settings', notifications: 'Notification settings', autostart: 'Autostart settings', app: 'App permissions' } as const;
  async function open(what: keyof typeof PAGES) {
    error = '';
    note = '';
    try {
      await withTimeout((await capacitorConnectionService()).openSettings({ what }), 5000, 'The phone');
      note = `Opened ${PAGES[what].toLowerCase()}. Come back to Libertad when you are done.`;
    } catch (e) {
      error = `Could not open Android settings: ${msg(e)}${/not implemented|did not answer/i.test(msg(e)) ? '. The native part of this build is old: build it again (npm run build:android, then npx cap run android).' : ''}`;
    }
  }

  // What this phone says about full screen and the small window (picture-in-picture): one tap, in words, for when either
  // does not behave. It also shows when this install was made, which tells a build that did not take from one that did.
  let report = $state('');
  let busy = $state(false);
  const say = (lines: string[]) => { report = lines.join('\n'); };
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const OLD_BUILD = 'Build the app again: npm run build:android, then npx cap run android.';
  async function check() {
    busy = true;
    const lines: string[] = [];
    try {
      const d = await withTimeout((await capacitorConnectionService()).diagnose(), 5000, 'The phone');
      lines.push(`Phone: ${d.device}, Android ${d.release} (API ${d.sdk})${d.targetSdk ? `, the app is built for API ${d.targetSdk}` : ''}`);
      if (d.webview) lines.push(`Web view: ${d.webview}`);
      if (d.cutoutTop || d.cutoutSide) lines.push(`Notch / camera hole: ${d.cutoutTop ? `${d.cutoutTop} px at the top` : ''}${d.cutoutTop && d.cutoutSide ? ', ' : ''}${d.cutoutSide ? `${d.cutoutSide} px at the side` : ''}`);
      if (d.installedAt) lines.push(`This app was installed: ${new Date(d.installedAt).toLocaleString()}`);
    } catch (e) { lines.push(`Phone: not answering (${msg(e)}). The native part of this build is old. ${OLD_BUILD}`); }
    try {
      const p = await withTimeout((await rawPipPlugin()).state(), 5000, 'The phone');
      lines.push(`Small window: ${p.supported ? 'this phone has it' : 'this phone does NOT have it'}; permission ${p.allowed ? 'on' : 'OFF (the button asks for it)'}`);
    } catch (e) { lines.push(`Small window: not in this build (${msg(e)}). ${OLD_BUILD}`); }
    say(lines);
    busy = false;
  }
  async function testFullscreen() {
    busy = true;
    say(['Full screen for 3 seconds...']);
    try {
      const on = await setAndroidImmersive(true, false);
      await new Promise(r => setTimeout(r, 3000));
      await setAndroidImmersive(false);
      const lines = [on.statusBarVisible
        ? 'The status bar was still visible' + (on.legacy ? ', even with the older way too.' : '.')
        : `The status bar was hidden${on.legacy ? ' (the older way was needed)' : ''}.`];
      if (on.offsetTop || on.offsetLeft) lines.push(`The page started ${on.offsetTop ?? 0} px from the top and ${on.offsetLeft ?? 0} px from the left of the screen: the notch area was not covered.`);
      else if (on.offsetTop === 0) lines.push('The page reached the corner of the screen (notch area covered).');
      say(lines);
    } catch (e) {
      await setAndroidImmersive(false).catch(() => {});
      say([`Full screen failed: ${msg(e)}`]);
    }
    busy = false;
  }
  // A small picture of its own, so there is something to show in the small window (nothing else is on screen while testing)
  async function testPip() {
    busy = true;
    say(['Asking for the small window...']);
    const el = document.createElement('div');
    el.textContent = 'Libertad: the small window works';
    el.style.cssText = 'position:fixed;left:-9999px;top:0;width:160px;height:90px;display:flex;align-items:center;justify-content:center;text-align:center;color:#fff;background:#222;font:600 16px sans-serif';
    document.body.appendChild(el);
    let seen = false;
    let cleaned = false;
    let stop = () => {};
    const timer = setTimeout(() => cleanup(), 5 * 60 * 1000);
    function cleanup() { if (cleaned) return; cleaned = true; clearTimeout(timer); stop(); el.remove(); }
    stop = watchPip(on => { if (on) seen = true; else if (seen) cleanup(); });
    try {
      const r = await withTimeout(enterPip(() => ({ el, width: 16, height: 9, running: false })), 8000, 'The phone');
      if (r.entered) say(['It opened (the app is in the small window: tap it to come back).']);
      else if (r.reason === 'permission') say(['The permission is off: a dialog asks for it. Turn "Picture-in-picture" on for Libertad on the page it opens, and come back: the small window opens by itself.']);
      else { say([pipProblem(r) || 'It did not open.']); cleanup(); }
    } catch (e) { say([`The small window failed: ${msg(e)}. ${OLD_BUILD}`]); cleanup(); }
    busy = false;
  }
</script>

<h3>Updates</h3>
<div class="actions">
  <label class="check"><input type="checkbox" bind:checked={autoUpdate} onchange={() => androidAutoUpdate.set(autoUpdate)} /> Auto update</label>
  <button class="btn" disabled={updBusy} onclick={updateNow}>Update</button>
  <button class="btn" onclick={() => window.dispatchEvent(new CustomEvent('libertad:downgrade-open'))}>Downgrade</button>
  <Help>Checks GitHub when Libertad starts (it compares the release file's checksum with yours) and asks before downloading it. The Update button checks the same way and shows the update window, with its changelog, first. Downgrade lists the older releases on GitHub so you can go back to one. It installs the same kind of APK you have now (universal, arm64-v8a or armeabi-v7a), checked against its published checksum. The first time, Android asks you to allow installing from Libertad.</Help>
</div>
{#if updMsg}<p class="help">{updMsg}</p>{/if}

<h3>Sound output</h3>
<div class="hrow">
  <label class="check"><input type="checkbox" bind:checked={loud} onchange={setLoud} /> Play through the loudspeaker</label>
  <Help>Off: the earpiece, like a phone call. A headset, wired or Bluetooth, is always used when it is connected. The change applies at once while you are connected.</Help>
</div>

<div class="hfield head">
  <h3>Staying connected in the background</h3>
  <Help>While connected, Libertad runs a notification service so Android keeps it alive. Some phones (Xiaomi, Samsung, Huawei, OnePlus and others) still stop apps that are not "unrestricted". If you drop off when the screen is off, set Libertad to unrestricted under battery, and allow notifications.</Help>
</div>
<div class="actions">
  <button class="btn" onclick={() => open('battery')}>Battery settings</button>
  <button class="btn" onclick={() => open('notifications')}>Notification settings</button>
  <button class="btn" onclick={() => open('autostart')}>Autostart settings</button>
  <button class="btn" onclick={() => open('app')}>App permissions</button>
</div>
{#if error}<p class="help warn">{error}</p>{:else if note}<p class="help">{note}</p>{/if}

<div class="hfield head">
  <h3>Full screen and small window</h3>
  <Help>If full screen keeps the status bar, or the pop-out button does nothing, these ask this phone and say what it answers.</Help>
</div>
<div class="actions">
  <button class="btn" disabled={busy} onclick={check}>Check this phone</button>
  <button class="btn" disabled={busy} onclick={testFullscreen}>Test full screen</button>
  <button class="btn" disabled={busy} onclick={testPip}>Test small window</button>
</div>
{#if report}<pre class="report">{report}</pre>{/if}

<h3>Startup</h3>
<div class="hrow">
  <label class="check"><input type="checkbox" bind:checked={keepOnline} onchange={setKeepOnline} /> Keep the app online for friend discovery in the background</label>
  <Help>Friends can call you at any time, even when Libertad is closed. A small background service keeps you online; when you leave the app while you are not in a call or on a server, the app closes itself after 15 seconds and only that service stays. A call opens the app on the answer / decline screen. This also turns on \"Go online when the app starts\", and after a restart, or after you clear the recent apps, the phone brings the service back (phones with an autostart list need Libertad allowed there). On Xiaomi / HyperOS two more things are needed: lock Libertad in the recent apps (long-press its card, tap the lock), and turn on \"Display pop-up windows while running in the background\" under App permissions. That second one is what lets the service open the app out of sight to go online again by itself after the phone ended it (for example after you clear the recent apps); with it off, the notification asks you to tap it instead.</Help>
</div>
<div class="hrow">
  <label class="check"><input type="checkbox" bind:checked={showNote} disabled={!keepOnline} onchange={setShowNote} /> Show a notification while online in the background</label>
  <Help>Shows that you are online even when the app is closed. Android requires some notification for a background service, so with this off it is kept as a minimal, silent one at the bottom of the notification shade, without a status bar icon.</Help>
</div>
<div class="hrow">
  <label class="check"><input type="checkbox" bind:checked={store.settings.connectOnStart} onchange={() => store.saveSettings()} /> Connect to the last channel on app startup</label>
  <Help>When Libertad opens, it connects to the server you were last on and joins the channel you were last in.</Help>
</div>

<!-- KEEP THIS LAST: "Developer Menu" must stay at the very bottom of the System tab, as on the desktop. Anything new for System goes above it. -->
<div class="hrow">
  <label class="check"><input type="checkbox" bind:checked={store.settings.developerMenu} onchange={() => store.saveSettings()} /> Developer Menu</label>
  <Help>Adds a Developer tab under System with tools for testing and finding problems: saving the app logs, device and WebView details, codec checks, friend network (DHT) and torrent status, and live memory numbers.</Help>
</div>

<style>
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .help.warn { color: var(--danger); }
  .report { margin: 12px 0 0; padding: 10px 12px; white-space: pre-wrap; font: 12px/1.5 var(--mono, monospace); background: var(--bg-0); border: 1px solid var(--line); user-select: text; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
</style>
