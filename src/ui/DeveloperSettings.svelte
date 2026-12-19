<script lang="ts">
  import { encodeSupport, type EncodableCodec } from '../lib/encode-support.ts';
  import Help from './Help.svelte';
  import { onMount } from 'svelte';
  import { desktop, developerApi, type DeveloperReport, type DeveloperLive } from '../lib/native.ts';
  import { checkAndroidUpdate } from '../lib/android-update.ts';
  import { formatBytes } from '../lib/html.ts';
  import DeveloperMore from './DeveloperMore.svelte';

  // Settings > Developer: logs, update popup test, device and graphics details, live numbers. Only reads things (or opens them
  // for the person testing); shown when "Developer Menu" is on at the bottom of Settings > System.
  // The desktop app's calls, or the phone's (the same shapes); what only a computer has is shown when `desktop` is set
  const dev = developerApi!;
  let report = $state<DeveloperReport | null>(null);
  let live = $state<DeveloperLive | null>(null);
  let error = $state('');
  let loading = $state(false);

  let logMsg = $state('');
  let toolMsg = $state('');
  let auto = $state(false);

  async function load() {
    loading = true; error = '';
    try { report = await dev.report(); live = report.live; }
    catch (e) { error = clean(e); }
    finally { loading = false; }
    void testCodecs();
    void readWebgl();
    void readMedia();
  }
  const clean = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  onMount(() => {
    void load();
    // The moving numbers, every 2 seconds while the box is ticked
    const t = setInterval(() => { if (auto) dev.live().then(l => { live = l; }).catch(() => {}); }, 2000);
    return () => clearInterval(t);
  });

  // ─── Logs ───
  async function saveLogs() {
    logMsg = '';
    try { const p = await dev.saveLogs(); logMsg = p ? (desktop ? `Saved to ${p}` : p) : ''; }
    catch (e) { logMsg = `Could not save: ${clean(e)}`; }
  }
  async function run(fn: () => Promise<void>) {
    toolMsg = '';
    try { await fn(); } catch (e) { toolMsg = clean(e); }
  }

  // ─── Updater ───
  let popupKind = $state<'appimage' | 'windows' | 'manual'>('appimage');
  let checkMsg = $state('');
  let checkBusy = $state(false);
  function showPopup() {
    const cur = report?.app.version ?? '0.0.0';
    const p = cur.split('.').map(n => parseInt(n, 10) || 0);
    const latest = `${p[0] ?? 0}.${p[1] ?? 0}.${(p[2] ?? 0) + 1}`;
    window.dispatchEvent(new CustomEvent('libertad:update-preview', { detail: { current: cur, latest, kind: desktop ? popupKind : 'apk', size: 48 * 1024 * 1024 } }));
  }
  async function checkOnly() {
    checkBusy = true; checkMsg = 'Asking GitHub...';
    try {
      if (!desktop) {
        const a = await checkAndroidUpdate();
        checkMsg = a.available
          ? `Update found: ${a.latest} (you have ${a.current}), ${a.flavor} file, ${formatBytes(a.size)}. Nothing was downloaded.`
          : `Up to date: ${a.current}. Latest release ${a.latest}.`;
        return;
      }
      const u = await desktop.update.check();
      checkMsg = u.available
        ? `Update found: ${u.latest} (you have ${u.current}), ${u.kind === 'manual' ? 'open the release page' : `${u.kind} file, ${formatBytes(u.size)}`}. Nothing was downloaded.`
        : `Up to date: ${u.current}. Latest release ${u.latest}.`;
    } catch (e) { checkMsg = `Check failed: ${clean(e)}`; }
    finally { checkBusy = false; }
  }

  // ─── What the page itself can tell ───
  // Which codecs this Chromium can encode and decode, and whether on the video chip (hardware) or the processor
  type Support = 'hardware' | 'software' | 'no';
  type Codecs = { isConfigSupported(c: Record<string, unknown>): Promise<{ supported?: boolean }> };
  const W = globalThis as unknown as { VideoEncoder?: Codecs; VideoDecoder?: Codecs };
  const CODECS = [
    { name: 'H.264', id: 'avc1.42E01E' },
    { name: 'VP8', id: 'vp8' },
    { name: 'VP9', id: 'vp09.00.10.08' },
    { name: 'AV1', id: 'av01.0.04M.08' },
    { name: 'HEVC (H.265)', id: 'hvc1.1.6.L93.B0' }
  ];
  let codecs = $state<{ name: string; encode: Support | 'n/a'; decode: Support | 'n/a' }[]>([]);
  let codecsBusy = $state(false);
  async function probe(kind: 'encode' | 'decode', codec: string): Promise<Support | 'n/a'> {
    const api = kind === 'encode' ? W.VideoEncoder : W.VideoDecoder;
    if (!api) return 'n/a';
    const ask = (pref: string) => api.isConfigSupported(kind === 'encode'
      ? { codec, width: 1280, height: 720, bitrate: 2_000_000, framerate: 30, hardwareAcceleration: pref }
      : { codec, codedWidth: 1280, codedHeight: 720, hardwareAcceleration: pref });
    try { if ((await ask('prefer-hardware')).supported) return 'hardware'; } catch { /* not asked this way */ }
    try { if ((await ask('prefer-software')).supported) return 'software'; } catch { /* no */ }
    return 'no';
  }
  async function testCodecs() {
    codecsBusy = true;
    const out: typeof codecs = [];
    // Encode (Send) is asked of WebRTC itself (a real picture sent and decoded on this computer): the WebCodecs encoder can say No where WebRTC's
    // own encoder works (H.264 on the graphics chip, for one). HEVC is not offered by WebRTC here: WebCodecs is asked for it.
    const sendable: Record<string, EncodableCodec> = { 'H.264': 'video/H264', VP8: 'video/VP8', VP9: 'video/VP9', AV1: 'video/AV1' };
    for (const c of CODECS) {
      const m = sendable[c.name];
      let encode: Support | 'n/a';
      if (m) { const r = await encodeSupport(m); encode = !r.ok ? 'no' : r.hw === true ? 'hardware' : 'software'; } else encode = await probe('encode', c.id);
      out.push({ name: c.name, encode, decode: await probe('decode', c.id) });
    }
    codecs = out;
    codecsBusy = false;
  }

  // The chip that really draws the page, as WebGL names it
  let webgl = $state('');
  function readWebgl() {
    try {
      const gl = document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl');
      if (!gl) { webgl = 'WebGL is not available (the page is drawn by the processor)'; return; }
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
      const vendor = ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR));
      webgl = `${renderer} (${vendor})`;
    } catch { webgl = 'could not be read'; }
  }

  let media = $state<{ mics: number; speakers: number; cameras: number } | null>(null);
  async function readMedia() {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      media = { mics: list.filter(d => d.kind === 'audioinput').length, speakers: list.filter(d => d.kind === 'audiooutput').length, cameras: list.filter(d => d.kind === 'videoinput').length };
    } catch { media = null; }
  }

  const heap = $derived.by(() => {
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
    return live && m ? `${formatBytes(m.usedJSHeapSize)} of ${formatBytes(m.totalJSHeapSize)}` : '';
  });

  // ─── Helpers for the view ───
  // Windows has no load average (all zeros)
  const loadText = (l: DeveloperLive): string => (l.load.some(n => n > 0) ? l.load.join(', ') : '');
  const dur = (s: number) => { const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return `${d ? `${d} d ` : ''}${h || d ? `${h} h ` : ''}${m} min`; };
  const tone = (v: string) => /^enabled/.test(v) ? 'ok' : /^(disabled|unavailable)/.test(v) ? 'bad' : '';
  const label = (s: Support | 'n/a') => s === 'hardware' ? 'Hardware' : s === 'software' ? 'Processor only' : s === 'no' ? 'No' : 'Not available';

  // The whole picture as text, to paste into a bug report
  function reportText(): string {
    if (!report) return '';
    const r = report, l = live ?? r.live;
    const out: string[] = [];
    const add = (...p: (string | false | undefined)[]) => { for (const x of p) if (typeof x === 'string') out.push(x); };
    add(desktop
      ? `Libertad ${r.app.version} (${r.app.packaged ? 'installed' : 'development'}${r.app.appImage ? ', AppImage' : ''}) | Electron ${r.app.electron} | Chromium ${r.app.chrome} | Node ${r.app.node} | V8 ${r.app.v8}`
      : `Libertad ${r.app.version} | Android WebView ${r.app.chrome} | Node ${r.app.node} | V8 ${r.app.v8}`, '');
    add('# Device', `Name: ${r.device.hostname}`, r.device.model && `Model: ${r.device.model}`, `System: ${r.device.os} (${r.device.arch}, ${r.device.kernel})`,
      `Processor: ${r.device.cpu}, ${r.device.cores} threads${r.device.cpuMhz ? `, ${r.device.cpuMhz} MHz` : ''}`, `Memory: ${formatBytes(l.memTotal)} total, ${formatBytes(l.memFree)} free`,
      (r.device.session || r.device.desktop) && `Session: ${r.device.session} ${r.device.desktop}`.trim(), `Locale: ${r.app.locale}`);
    for (const d of r.displays) add(`Display: ${d.width}x${d.height}${desktop || d.hz ? ` @${d.hz} Hz` : ''}, scale ${d.scale}, ${d.depth}-bit${d.primary ? ', primary' : ''}${d.label ? `, ${d.label}` : ''}`);
    add('', '# Graphics', `Hardware acceleration: ${r.graphics.hardwareAcceleration ? 'on' : 'off'} in this run, ${r.graphics.hardwareAccelerationSaved ? 'on' : 'off'} saved`, `Video chip setting: ${r.graphics.gpuSetting}${r.graphics.gpuReverted ? ` (took back ${r.graphics.gpuReverted})` : ''}`);
    for (const g of r.graphics.gpus) add(`Chip: ${g.label}`);
    for (const d of r.graphics.devices) add(`Chromium sees: ${d.vendor} ${d.device}${d.active ? ' (active)' : ''}${d.driver ? `, driver ${d.driver}` : ''}`);
    if (webgl) add(`WebGL: ${webgl}`);
    if (r.graphics.libvaDriver) add(`LIBVA_DRIVER_NAME: ${r.graphics.libvaDriver}`);
    if (r.graphics.ozone) add(`Ozone platform: ${r.graphics.ozone}`);
    add('', 'Chromium feature status:');
    for (const [k, v] of Object.entries(r.graphics.features)) add(`  ${k}: ${v}`);
    if (r.graphics.vaapi) add('', r.graphics.vaapi.installed ? `VA-API (${r.graphics.vaapi.driver || 'driver unknown'}):` : 'VA-API: vainfo is not installed', ...r.graphics.vaapi.profiles.map(p => `  ${p.profile}: ${p.decode ? 'decode' : ''}${p.decode && p.encode ? ' + ' : ''}${p.encode ? 'encode' : ''}`));
    if (codecs.length) add('', 'Codecs (encode / decode):', ...codecs.map(c => `  ${c.name}: ${label(c.encode)} / ${label(c.decode)}`));
    add('', '# Runtime', `Data folder: ${r.app.userData}`, `Log: ${r.app.logFile} (${formatBytes(r.app.logBytes)})`, `Running for: app ${dur(l.appUptime)}, computer ${dur(l.uptime)}`,
      `${desktop ? 'Main process' : 'Node backend'} memory: ${formatBytes(l.main.rss)} (heap ${formatBytes(l.main.heapUsed)})`, ...l.processes.map(p => `  ${p.type}${p.name ? ` ${p.name}` : ''} #${p.pid}: ${p.cpu}% CPU, ${p.memMB} MB`));
    if (media) add(`Media devices: ${media.mics} microphones, ${media.speakers} speakers, ${media.cameras} cameras`);
    add(`System file: ${JSON.stringify(r.system)}`);
    return out.join('\n');
  }
  let copyMsg = $state('');
  async function copyReport() {
    try { await navigator.clipboard.writeText(reportText()); copyMsg = 'Copied.'; } catch { copyMsg = 'Could not copy.'; }
    setTimeout(() => { copyMsg = ''; }, 2500);
  }
</script>

<div class="row kept">
  <button class="btn" disabled={loading} onclick={load}>Refresh all</button>
  <button class="btn" disabled={!report} onclick={copyReport}>Copy report</button>
  <Help>Checks and test helpers for finding problems. They only read information, or open things for you; none of them changes how Libertad works.</Help>
</div>
{#if copyMsg}<p class="help">{copyMsg}</p>{/if}
{#if error}<p class="help warn">{error}</p>{/if}

<h3>Logs</h3>
<div class="row kept">
  <button class="btn primary" onclick={saveLogs}>Save logs...</button>
  <Help>The app writes what it does and what goes wrong to a log file{report ? ` (${formatBytes(report.app.logBytes)} now)` : ''}. Send it with a bug report.</Help>
</div>
{#if logMsg}<p class="help">{logMsg}</p>{/if}
<div class="row buttons">
{#if desktop}
  <button class="btn" onclick={() => run(() => desktop!.developer.openLogFolder())}>Show log file</button>
{/if}
{#if desktop}
  <button class="btn" onclick={() => run(() => desktop!.developer.openDataFolder())}>Open data folder</button>
{/if}
</div>

<h3>Updater</h3>
<div class="row buttons">
{#if desktop}
  <select bind:value={popupKind} aria-label="Kind of update to show">
    <option value="appimage">As an AppImage update</option>
    <option value="windows">As a Windows installer update</option>
    <option value="manual">As a download page link</option>
  </select>
{/if}
  <button class="btn" onclick={showPopup}>Show update popup</button>
  <button class="btn" disabled={checkBusy} onclick={checkOnly}>Check GitHub (no install)</button>

  <Help>The popup is the real one, with made-up version numbers; Yes plays a fake download and installs nothing.</Help>
</div>
{#if checkMsg}<p class="help">{checkMsg}</p>{/if}

{#if report}
  {@const r = report}
  {@const l = live ?? r.live}
  <h3>Device</h3>
  <dl class="kv">
    <dt>Name</dt><dd>{r.device.hostname}</dd>
    {#if r.device.model}<dt>Model</dt><dd>{r.device.model}</dd>{/if}
    <dt>System</dt><dd>{r.device.os} ({r.device.arch}, {r.device.kernel})</dd>
    <dt>Processor</dt><dd>{r.device.cpu || 'unknown'}, {r.device.cores} threads{r.device.cpuMhz ? `, ${r.device.cpuMhz} MHz` : ''}</dd>
    <dt>Memory</dt><dd>{formatBytes(l.memTotal)} total, {formatBytes(l.memFree)} free</dd>
    {#if r.device.session || r.device.desktop}<dt>Session</dt><dd>{[r.device.session, r.device.desktop].filter(Boolean).join(' / ')}</dd>{/if}
    <dt>Language</dt><dd>{r.app.locale}</dd>
    {#each r.displays as d, i (i)}
      <dt>Display {i + 1}</dt><dd>{d.width} x {d.height}{desktop || d.hz ? `, ${d.hz} Hz` : ''}, scale {d.scale}, {d.depth}-bit{d.primary ? ', main' : ''}{d.label ? ` (${d.label})` : ''}</dd>
    {/each}
    {#if media}<dt>Audio and video</dt><dd>{media.mics} microphones, {media.speakers} speakers, {media.cameras} cameras</dd>{/if}
  </dl>

  <h3>Graphics and hardware acceleration</h3>
  <dl class="kv">
    <dt>Hardware acceleration</dt>
    <dd>
      <span class={r.graphics.hardwareAcceleration ? 'ok' : 'bad'}>{r.graphics.hardwareAcceleration ? 'On' : 'Off'}</span> in this run{r.graphics.hardwareAcceleration !== r.graphics.hardwareAccelerationSaved ? `; saved as ${r.graphics.hardwareAccelerationSaved ? 'on' : 'off'} (applies after a restart)` : ''}
    </dd>
{#if desktop}
    <dt>Video chip choice</dt><dd>{r.graphics.gpuSetting}{r.graphics.gpuReverted ? `, took back "${r.graphics.gpuReverted}" (it showed no picture)` : ''}</dd>
{/if}
{#if desktop}
    {#each r.graphics.gpus as g (g.id)}<dt>Chip</dt><dd>{g.label}</dd>{/each}
{/if}
{#if desktop}
    {#each r.graphics.devices as d, i (i)}<dt>Chromium sees</dt><dd>{d.vendor} {d.device}{d.active ? ' (active)' : ''}{d.driver ? `, driver ${d.driver}` : ''}</dd>{/each}
{/if}
    {#if webgl}<dt>Draws the page</dt><dd>{webgl}</dd>{/if}
{#if desktop}
    {#if r.graphics.libvaDriver}<dt>VA-API driver</dt><dd>{r.graphics.libvaDriver}</dd>{/if}
{/if}
{#if desktop}
    {#if r.graphics.ozone}<dt>Window system</dt><dd>{r.graphics.ozone}</dd>{/if}
{/if}
  </dl>

{#if Object.keys(r.graphics.features).length}
  <h4>Chromium's verdict per feature</h4>
  <table>
    <tbody>
      {#each Object.entries(r.graphics.features) as [k, v] (k)}
        <tr><td>{k.replace(/_/g, ' ')}</td><td class={tone(v)}>{v.replace(/_/g, ' ')}</td></tr>
      {/each}
    </tbody>
  </table>
{/if}

  <h4>Codecs on this {desktop ? 'computer' : 'phone'}</h4>
  <table>
    <thead><tr><th></th><th>Encode (send)</th><th>Decode (watch)</th></tr></thead>
    <tbody>
      {#each codecs as c (c.name)}
        <tr><td>{c.name}</td><td class={c.encode === 'hardware' ? 'ok' : c.encode === 'no' ? 'bad' : ''}>{label(c.encode)}</td><td class={c.decode === 'hardware' ? 'ok' : c.decode === 'no' ? 'bad' : ''}>{label(c.decode)}</td></tr>
      {/each}
    </tbody>
  </table>
  <div class="row buttons">
    <button class="btn" disabled={codecsBusy} onclick={testCodecs}>{codecsBusy ? 'Testing...' : 'Test again'}</button>

    <Help>Hardware means the video chip does the work; Processor only means it works but costs CPU. With hardware acceleration off, everything shows as Processor only.</Help>
  </div>

  {#if r.graphics.vaapi}
    <h4>VA-API (Linux video engines)</h4>
    {#if !r.graphics.vaapi.installed}
      <p class="help">The vainfo program is not installed, so the video chips cannot be listed. On Debian and Ubuntu it is in the vainfo package.</p>
    {:else if !r.graphics.vaapi.profiles.length}
      <p class="help warn">{r.graphics.vaapi.error ?? 'No video engine found.'}</p>
    {:else}
      <p class="help">{r.graphics.vaapi.driver || 'Driver unknown'}</p>
      <table>
        <thead><tr><th>Profile</th><th>Decode</th><th>Encode</th></tr></thead>
        <tbody>
          {#each r.graphics.vaapi.profiles as p (p.profile)}
            <tr><td>{p.profile}</td><td class={p.decode ? 'ok' : ''}>{p.decode ? 'Yes' : '-'}</td><td class={p.encode ? 'ok' : ''}>{p.encode ? 'Yes' : '-'}</td></tr>
          {/each}
        </tbody>
      </table>
    {/if}
  {/if}

  <h3>Runtime</h3>
  <dl class="kv">
    <dt>Libertad</dt><dd>{r.app.version}, {r.app.packaged ? 'installed app' : 'development run'}{r.app.appImage ? ', AppImage' : ''}</dd>
    {#if desktop}<dt>Electron</dt><dd>{r.app.electron} (Chromium {r.app.chrome}, Node {r.app.node}, V8 {r.app.v8})</dd>{:else}<dt>WebView</dt><dd>Chromium {r.app.chrome} (draws the page); Node {r.app.node}, V8 {r.app.v8} (the backend)</dd>{/if}
    <dt>Data folder</dt><dd class="path">{r.app.userData}</dd>
    {#if r.app.appImage}<dt>AppImage file</dt><dd class="path">{r.app.appImage}</dd>{/if}
    <dt>Running for</dt><dd>backend {dur(l.appUptime)}, {desktop ? 'computer' : 'phone'} {dur(l.uptime)}</dd>
    {#if loadText(l)}<dt>Load average</dt><dd>{loadText(l)}</dd>{/if}
    <dt>{desktop ? 'Main process' : 'Node backend'}</dt><dd>{formatBytes(l.main.rss)} (heap {formatBytes(l.main.heapUsed)} of {formatBytes(l.main.heapTotal)})</dd>
    {#if heap}<dt>Page script heap</dt><dd>{heap}</dd>{/if}
  </dl>

  <h4>Processes</h4>
  <table>
    <thead><tr><th>Kind</th><th>PID</th><th>CPU</th><th>Memory</th></tr></thead>
    <tbody>
      {#each l.processes as p (p.pid)}
        <tr><td>{p.type}{p.name ? ` (${p.name})` : ''}</td><td>{p.pid}</td><td>{p.cpu}%</td><td>{p.memMB} MB</td></tr>
      {/each}
    </tbody>
  </table>
  <div class="row buttons">
    <label class="check first"><input type="checkbox" bind:checked={auto} /> Refresh every 2 seconds</label>
    <button class="btn" onclick={() => dev.live().then(x => { live = x; }).catch(() => {})}>Refresh now</button>
  </div>
{/if}

<h3>Tools</h3>
<div class="row buttons">
{#if desktop}
  <button class="btn" onclick={() => run(() => desktop!.developer.openDevTools())}>Open DevTools</button>
{/if}
  <button class="btn" onclick={() => run(async () => { if (desktop) await desktop.developer.reload(); else location.reload(); })}>{desktop ? 'Reload window' : 'Reload app page'}</button>
</div>
{#if toolMsg}<p class="help warn">{toolMsg}</p>{/if}

<DeveloperMore {report} />

<style>
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  h4 { margin: 18px 0 0; font-size: 13px; font-weight: 650; color: var(--text-dim); }
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .help.warn { color: var(--danger); }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .row.kept { margin-top: 10px; }
  .row.buttons { margin-top: 10px; }
  .check { display: flex; align-items: center; gap: 8px; font-size: 14px; margin-right: auto; }
  .kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 10px 0 0; font-size: 13px; }
  .kv dt { color: var(--text-dim); }
  .kv dd { margin: 0; overflow-wrap: anywhere; }
  .kv dd.path { font-family: ui-monospace, monospace; font-size: 12px; user-select: text; }
  table { width: 100%; margin-top: 8px; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-weight: 600; color: var(--text-dim); }
  th, td { padding: 3px 12px 3px 0; border-bottom: 1px solid var(--line); text-transform: capitalize; }
  td:first-child { text-transform: none; }
  .ok { color: var(--success); }
  .bad { color: var(--danger); }
  select { max-width: 100%; }
</style>
