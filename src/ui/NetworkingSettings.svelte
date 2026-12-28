<script lang="ts">
  import { limitFrom, cleanLimit, formatSize } from '../core/file-size.ts';
  import Dropdown from './Dropdown.svelte';
  import Help from './Help.svelte';
  import { onDestroy } from 'svelte';
  import { store } from '../lib/settings.svelte.ts';
  import { desktop } from '../lib/native.ts';
  import { previewMode } from '../lib/preview.ts';
  import { files } from '../lib/files.svelte.ts';
  import { formatBytes } from '../lib/html.ts';
  import { SHARE_BITRATES } from '../lib/share.svelte.ts';
  import { parseBootstrap } from '../core/bootstrap.ts';
  import { PUBLIC_STUN } from '../core/ice-diagnose.ts';
  import { pickStun, rateAllStun } from '../lib/stun-pick.ts';
  import { fastestAnswer } from '../core/ice-diagnose.ts';
  import { p2p } from '../lib/p2p.svelte.ts';

  const s = store.settings;

  // ─── Screen sharing: STUN, relay server ───
  const STUN_PRESETS = PUBLIC_STUN;
  let stunCustom = $state(!!s.stunServer && !STUN_PRESETS.some(p => p.url === s.stunServer));
  const stunChoice = $derived(stunCustom ? 'custom' : s.stunServer);
  function chooseStun(value: string) {
    if (value === 'auto') { void autoStun(); return; }
    stunCustom = value === 'custom';
    // Keep what was typed when switching to "another server"
    if (!stunCustom) s.stunServer = value;
    else if (STUN_PRESETS.some(p => p.url === s.stunServer)) s.stunServer = '';
    store.saveSettings();
    if (!stunCustom) void verifyStun();
    else stunStatus = { kind: 'idle', text: '' };
  }

  // A chosen server is asked right away. With backups on, one that does not answer is replaced by the fastest public one that does;
  // with backups off the result is only shown.
  let stunStatus = $state<{ kind: 'idle' | 'busy' | 'ok' | 'bad'; text: string }>({ kind: 'idle', text: '' });
  let stunRun = 0;
  // "Test all servers, choose the fastest": every public server is asked on its own, and the fastest one that answers is selected
  async function autoStun() {
    const run = ++stunRun;
    stunStatus = { kind: 'busy', text: 'Testing all the servers...' };
    const rows = await rateAllStun();
    if (run !== stunRun) return;
    const best = fastestAnswer(rows);
    if (!best) {
      stunStatus = { kind: 'bad', text: 'No public STUN server answered, so UDP to STUN may be blocked on this network. Your choice was not changed. A relay server (below) may be needed.' };
      return;
    }
    s.stunServer = best.url;
    stunCustom = false;
    store.saveSettings();
    const good = rows.filter(r => r.ok).sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
    const bad = rows.filter(r => !r.ok);
    stunStatus = { kind: 'ok', text: `Tested ${rows.length} servers and selected ${best.name} (${best.ms} ms, public address ${best.ip}). All answers: ${good.map(r => `${r.name} ${r.ms} ms`).join(', ')}${bad.length ? `. No answer: ${bad.map(r => r.name).join(', ')}` : ''}.` };
  }
  async function verifyStun() {
    const server = s.stunServer.trim();
    const run = ++stunRun;
    if (!server) { stunStatus = { kind: 'idle', text: '' }; return; }
    stunStatus = { kind: 'busy', text: 'Testing the server...' };
    const r = await pickStun(server, s.stunBackup !== false);
    if (run !== stunRun || s.stunServer.trim() !== server) return; // another choice was made meanwhile
    if (r.switched) {
      s.stunServer = r.used.url;
      stunCustom = !STUN_PRESETS.some(p => p.url === r.used.url);
      store.saveSettings();
      stunStatus = { kind: 'ok', text: `${r.first.name} did not answer on this network. Switched to ${r.used.name}, the fastest that did (${r.used.ms} ms, public address ${r.used.ip}).` };
    } else if (r.used.ok) {
      stunStatus = { kind: 'ok', text: `${r.used.name} returned your public address ${r.used.ip} (${r.used.ms} ms).` };
    } else {
      stunStatus = { kind: 'bad', text: `${r.first.name} returned no address: ${r.first.why}.${s.stunBackup !== false ? ' No other public server answered either, so UDP to STUN may be blocked on this network.' : ' Choose another server, or turn on backup servers to have one picked for you.'}` };
    }
  }

  // ─── Relaying: one switch, and one limit for the swarm and the cascade, or one each ───
  const relayOn = $derived(s.relayForOthers || s.groupRelayHelp);
  function setRelay(on: boolean) {
    s.relayForOthers = on;
    s.groupRelayHelp = on;
    store.saveSettings();
  }
  function setSync(on: boolean) {
    // Switching it off starts the two boxes from the number they shared
    if (!on) s.groupRelayMaxUploadKbps = s.relayMaxUploadKbps;
    s.relaySync = on;
    store.saveSettings();
  }

  // ─── Firewall: friends need the app's UDP port to be open (electron/firewall.ts) ───
  let fw = $state<{ supported: boolean; platform: string; port: number; done: boolean } | null>(null);
  let fwBusy = $state(false);
  let fwText = $state('');
  void desktop?.net?.firewallInfo().then(i => { fw = i; }).catch(() => {});
  async function fixFirewall() {
    if (!desktop?.net || fwBusy) return;
    fwBusy = true; fwText = '';
    const r = await desktop.net.firewallFix().catch(() => 'failed' as const);
    fwBusy = false;
    fwText = r === 'ok' ? 'Done. Going online again (or restarting the app) applies it.' : r === 'cancelled' ? 'Cancelled: nothing was changed.' : r === 'unsupported' ? 'No supported firewall was found.' : 'It did not work. Open the port by hand (see the help text).';
    fw = await desktop.net.firewallInfo().catch(() => fw);
  }

  // ─── Advanced: DHT bootstrap nodes. What is typed is checked when it is left, and the bad entries are named. ───
  let bootText = $state(s.dhtBootstrap);
  let bootProblem = $state('');
  async function saveBootstrap() {
    const { list, bad } = parseBootstrap(bootText);
    bootProblem = bad.length ? `Not used, because it is not host:port (a name or address, a colon, and a port) or a wss:// address: ${bad.join(', ')}` : '';
    s.dhtBootstrap = list.join('\n');
    bootText = s.dhtBootstrap;
    store.saveSettings();
    await p2p.setBootstrap(s.dhtBootstrap);
  }

  // ─── Connect without a server: kept as a "direct:on" line in the same list ───
  const directOn = $derived(/^direct:/m.test(s.dhtBootstrap));
  function setDirect(on: boolean) {
    const rest = s.dhtBootstrap.split('\n').filter(l => l && !l.startsWith('direct:'));
    bootText = [...rest, ...(on ? ['direct:on'] : [])].join('\n');
    void saveBootstrap();
  }

  // ─── Chat and files ───
  const UPLOAD_LIMITS = [...SHARE_BITRATES, 0];
  const uploadLabel = $derived(Number(s.uploadLimit) > 0 ? `${s.uploadLimit} Mbit/s` : 'Unlimited');
  let embedHosts = $state(s.embedHosts.join('\n'));
  // Changes apply right away
  function saveFiles() {
    s.embedHosts = embedHosts.split(/[\s,]+/).map(h => h.trim()).filter(Boolean);
    store.saveSettings();
  }
  onDestroy(saveFiles);
  let maxFileProblem = $state('');
  function saveMaxFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const r = limitFrom(input.value);
    if (!r) maxFileProblem = 'Write a size like 500 MB, 100 GB or 300 TB.';
    else {
      s.maxFileSize = r.bytes;
      maxFileProblem = r.clamped ? `Changed to ${formatSize(r.bytes)}: the size must be from 1 MB to 5 PB.` : '';
      store.saveSettings();
    }
    input.value = formatSize(cleanLimit(s.maxFileSize));
  }
  // How much the kept files take, once the tab is open
  files.measure();
</script>

<h3 class="first">Screen sharing</h3>
<label for="s-stun">STUN server</label>
<div class="hfield">
  <Dropdown id="s-stun" value={stunChoice} options={[{ value: '', label: 'None (same network only)' }, { value: 'auto', label: 'Test all servers, choose the fastest' }, ...STUN_PRESETS.map(p => ({ value: p.url, label: `${p.name} (${p.url})` })), { value: 'custom', label: 'Another server...' }]} onchange={chooseStun} />
  <Help>Screen sharing connects you directly to the people watching. Across the internet both sides need a STUN server to find a route; it learns your IP address but never sees the stream. With none, no outside server is contacted and streams only work on the same network. Networks that block direct connections, like many mobile ones, need more than STUN.</Help>
</div>
{#if stunChoice === 'custom'}
  <input class="stun-custom" bind:value={s.stunServer} onchange={() => { store.saveSettings(); void verifyStun(); }} placeholder="stun.example.com:3478" autocomplete="off" aria-label="STUN server address" />
{/if}
{#if stunStatus.text}<p class="stun-status {stunStatus.kind}" role="status">{stunStatus.text}</p>{/if}
<div class="hrow">
  <label class="check" class:off={!s.stunServer.trim()}>
    <input type="checkbox" bind:checked={s.stunBackup} disabled={!s.stunServer.trim()} onchange={() => store.saveSettings()} /> Try backup STUN servers
  </label>
  <Help>When on, choosing a STUN server tests it right away. If it does not answer on this network, the other public servers (Cloudflare, Google, Telnyx and more) are tried one by one and the fastest one that answers is selected. When off, the test only says whether the server returned an address. Connections always use the one server selected: asking many at once can leave a symmetric NAT router without any public address.{s.stunServer.trim() ? '' : ' Choose a STUN server above to use this: with none, no outside server is contacted.'}</Help>
</div>
<label for="s-relay">Relay server <span class="opt">(optional)</span></label>
<div class="hfield">
  <input id="s-relay" bind:value={s.relayServer} onchange={() => { s.relayServer = s.relayServer.trim(); store.saveSettings(); }}
    placeholder="https://voice.example.com  or  turn:user:password@host:3478" autocomplete="off" />
  <Help>
    <p>The address of a Libertad relay server, or of your own TURN server as turn:user:password@host:3478 (turns: for TLS). When a direct connection is not possible (mobile data, strict company networks), the stream goes through that server instead, by itself. Its operator sees your IP address and carries the stream, but cannot watch it.</p>
  </Help>
</div>

<h3>Relaying for others</h3>
<div class="hrow">
  <label class="check">
    <input type="checkbox" checked={relayOn} onchange={e => setRelay(e.currentTarget.checked)} /> Relay for others
  </label>
  <Help>
    <p>This device may pass shared streams on to other viewers (swarm) and may be chosen to carry a group call that someone else started (cascade). Never on a metered connection or a low battery.</p>
    <p>One person in a group call carries everyone's voice (it stays encrypted: the relay cannot hear it). When a call is bigger than one relay can carry, more well-connected members are chosen to relay part of it, up to three in all (cascaded relays). Relaying also lets you pass shared screens on to other viewers (the swarm). The person who starts a call always relays it while they are in it. Whoever relays sees your IP address, and sees who speaks and when. A device on a metered connection or a low battery is never chosen, whatever this says.</p>
  </Help>
</div>
{#if relayOn}
  <div class="hrow">
    <label class="check"><input type="checkbox" checked={s.relaySync !== false} onchange={e => setSync(e.currentTarget.checked)} /> Sync the swarm and cascade limits</label>
  </div>
  {#if s.relaySync !== false}
    <label for="s-relayup">Most upload to spend on relaying (kbit/s)</label>
    <div class="hfield">
      <input id="s-relayup" type="number" min="0" max="1000000" step="500" bind:value={s.relayMaxUploadKbps} onchange={() => store.saveSettings()} />
      <Help>One limit for both. Carrying a group call comes first; shared streams get what is left of it. At 0 this device is not chosen.</Help>
    </div>
  {:else}
    <label for="s-relayup">Swarm: most upload to spend on shared streams (kbit/s)</label>
    <div class="hfield">
      <input id="s-relayup" type="number" min="0" max="1000000" step="500" bind:value={s.relayMaxUploadKbps} onchange={() => store.saveSettings()} />
      <Help>Each of the two has its own limit. At 0 this device is not chosen for that.</Help>
    </div>
    <label for="s-grelayup">Cascade: most upload to spend on group call relaying (kbit/s)</label>
    <div class="hfield">
      <input id="s-grelayup" type="number" min="0" max="1000000" step="500" bind:value={s.groupRelayMaxUploadKbps} onchange={() => store.saveSettings()} />
      <Help>Each of the two has its own limit. At 0 this device is not chosen for that.</Help>
    </div>
  {/if}
  <div class="hrow">
    <label class="check">
      <input type="checkbox" bind:checked={s.swarmMatchHost} onchange={() => store.saveSettings()} /> Follow the host's bitrate for shared streams
    </label>
    <Help>Pass a shared stream on at up to 1.5 times the host's bitrate setting, whatever the limit above says. Turning it off can make you a receive-only viewer, which can lower the quality for part of the swarm.</Help>
  </div>
{/if}

{#if fw?.supported}
  <h3>Firewall</h3>
  <div class="hrow">
    <button class="btn" type="button" onclick={fixFirewall} disabled={fwBusy}>{fwBusy ? 'Waiting for permission...' : fw.done ? 'Allow through the firewall again' : 'Allow Libertad through the firewall'}</button>
    <Help>Friends reach you over UDP. If your friends and you are both online but do not see each other, a firewall is usually blocking it. {fw.platform === 'win32' ? 'This adds one Windows Firewall rule for Libertad (Windows asks for permission).' : `This opens UDP ${fw.port}-${fw.port + 1} in ufw or firewalld (you are asked for your password). By hand: sudo ufw allow ${fw.port}:${fw.port + 1}/udp`}</Help>
  </div>
  {#if fwText}<p class="help">{fwText}</p>{/if}
{/if}

<div class="hrow">
  <label class="check"><input type="checkbox" checked={directOn} onchange={e => setDirect(e.currentTarget.checked)} /> Connect without a server when UDP is blocked</label>
  <Help>
    <p>For friends, calls and groups. This computer takes encrypted connections on TCP port 8443 (changeable in Developer, Network Ports), asks to open it in your firewall and asks your router to open it (UPnP), so a friend whose network blocks UDP can reach you, or reach another friend through you. Your computer then also passes their HyperDHT traffic on as UDP. Turn it on for both people.</p>
    <p>To find each other, your IP address is published on public BitTorrent trackers under a code made from your friend key. Anyone who has your friend code can look it up. It only works if at least one person involved, or a friend you both have, can be reached from the internet.</p>
  </Help>
</div>
<h3>Advanced</h3>
<label for="s-boot">DHT bootstrap nodes and tunnels <span class="opt">(optional)</span></label>
<div class="hfield">
  <textarea id="s-boot" rows="3" bind:value={bootText} onchange={saveBootstrap} placeholder="bootstrap.example.com:49737  or  wss://tunnel.example.com" autocomplete="off" spellcheck="false"></textarea>
  <Help>Friends and group calls find each other through the HyperDHT network, which starts from a few public nodes. Leave this empty to use them. Name your own (one host:port on each line) if your network blocks the public ones or you run your own. If a network blocks UDP, friends, calls and groups cannot connect this way: add the address of a tunnel (wss://, scripts/tunnel.mjs) on both people's devices. It is used only when a direct try fails, and it sees your IP address but not what is said. Going online again applies a change.</Help>
</div>
{#if bootProblem}<p class="help warn">{bootProblem}</p>{/if}

<div class="hfield head"><h3>Chat and files</h3>
<Help>Files go directly from computer to computer to other Libertad users, over an encrypted WebRTC connection, and use the same STUN and relay servers as screen sharing. If no direct connection is possible, the Mumble server carries the file instead, about 12 MB a minute from each person who has it on a server with default limits. Regular Mumble users see the name and the preview picture. Small pictures go inline for everyone.</Help></div>
<label for="s-auto">Download files by themselves up to</label>
<div class="hfield">
  <Dropdown id="s-auto" value={String(s.autoDownload)} options={[{ value: '0', label: 'Never, only when clicked' }, { value: '5', label: '5 MB' }, { value: '20', label: '20 MB' }, { value: '100', label: '100 MB' }, { value: '500', label: '500 MB' }]} onchange={v => { s.autoDownload = Number(v); saveFiles(); }} />
  <Help>Files of 256 MB and up always wait for a click, then ask where to save. They are written straight to that place and not kept in the app, so they take space only once.</Help>
</div>
<label for="s-maxfile">Largest file to send</label>
<div class="hfield">
  <input id="s-maxfile" type="text" value={formatSize(cleanLimit(s.maxFileSize))} placeholder="100 GB" autocomplete="off" spellcheck="false" onchange={saveMaxFile} />
  <Help>The most a file may be when you send it in a server's chat or in a group. Write it with a unit: 500 MB, 100 GB, 300 TB, 2 PB (a number alone means GB). The most that can be set is 5 PB. A server's own message limits and the free space on both computers may stop a very large file before this does.</Help>
</div>
{#if maxFileProblem}<p class="help warn">{maxFileProblem}</p>{/if}
<label for="s-banner">Largest profile picture, banner or card to fetch from other people (Mbit)</label>
<div class="hfield">
<input id="s-banner" type="number" min="0" max="1000" step="1" value={s.bannerMaxMbit}
  onchange={e => { const v = Math.min(1000, Math.max(0, Math.round(Number(e.currentTarget.value)) || 0)); s.bannerMaxMbit = v; e.currentTarget.value = String(v); saveFiles(); }} />
<Help>Avatars, banners and cards (pictures, GIFs and videos) are shared directly from the other person's computer over WebRTC, and are fetched when you see them, as long as they are no larger than this. The same limit applies to your friends' pictures (their avatar, banner and card): larger ones are not fetched or shown, and changing the limit takes effect at once. 8 Mbit is 1 MB. Enter 0 to never fetch them; you then see plain colors and letters.</Help>
</div>
<div class="hrow">
  <label class="check"><input type="checkbox" bind:checked={s.sendThumbnails} onchange={saveFiles} /> Send a preview picture with pictures and videos</label>
</div>
<div class="row kept">
  <button class="btn" disabled={!files.usage} onclick={() => files.clear()}>Delete kept files</button>
  <Help>Files under 256 MB that you sent or received are kept on this computer, up to 100 GB, so others can get them from you later. {files.usage != null ? `In use: ${formatBytes(files.usage)}.` : ''}</Help>
</div>

<label for="s-upload">Upload speed limit: {uploadLabel}</label>
<div class="hfield">
  <input id="s-upload" type="range" min="0" max={UPLOAD_LIMITS.length - 1} step="1" value={UPLOAD_LIMITS.indexOf(Number(s.uploadLimit) || 0)}
    oninput={e => { s.uploadLimit = UPLOAD_LIMITS[Number(e.currentTarget.value)]; saveFiles(); }} />
  <Help>The most this computer sends of files, all downloads by others added together. It does not limit your downloads, voice or screen sharing.</Help>
</div>

<h3>Embeds</h3>
<label for="s-embed">Also show media inline from these hosts</label>
<div class="hfield">
  <textarea id="s-embed" bind:value={embedHosts} onchange={saveFiles} rows="3" placeholder="one host per line, e.g. i.example.com"></textarea>
  <Help>Links from other hosts stay plain links, so opening a chat never contacts servers you did not choose.</Help>
</div>
<label for="s-lp">Link previews</label>
<Dropdown id="s-lp" value={previewMode()} options={[{ value: 'direct', label: `Fetched by this computer (linked sites see your IP)${desktop ? '' : ' - needs the desktop app'}`, disabled: !desktop }, { value: 'off', label: 'Off' }]} onchange={v => { s.linkPreviews = v as typeof s.linkPreviews; saveFiles(); }} />
<label for="s-yt">YouTube links</label>
<Dropdown id="s-yt" value={s.youtube} options={[{ value: 'off', label: 'Plain links' }, { value: 'click', label: 'Player card, loads from YouTube when clicked' }, { value: 'thumbnail', label: 'Player card with thumbnail (loads the thumbnail from YouTube)' }]} onchange={v => { s.youtube = v as typeof s.youtube; saveFiles(); }} />

<style>
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  h3.first { margin-top: 8px; }
  .stun-custom { margin-top: 6px; }
  .stun-status { margin: 6px 0 0; font-size: 13px; color: var(--text-dim); }
  .stun-status.ok { color: var(--success); }
  .stun-status.bad { color: var(--warn); }
  .opt { text-transform: none; font-weight: 400; letter-spacing: 0; color: var(--text-faint); }
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .warn { color: var(--warn); }
  .row { display: flex; align-items: flex-end; gap: 8px; }
  .row.kept { align-items: center; margin-top: 10px; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 14px; }
  .check.off { opacity: 0.6; }
  textarea { resize: vertical; }
</style>
