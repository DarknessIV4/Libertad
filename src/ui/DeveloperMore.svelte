<script lang="ts">
  import Help from './Help.svelte';
  import Icon from './Icon.svelte';
  import { checkPortText, type PortRow } from '../core/firewall-plan.ts';
  import { onMount } from 'svelte';
  import { desktop, developerApi, torrentApi, type GroupLinkStat, type FileBenchResult, type DeveloperReport, type DeveloperActivity, type DeveloperEnvironment } from '../lib/native.ts';
  import { formatBytes } from '../lib/html.ts';
  import { sessions } from '../lib/session.svelte.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { iceServers } from '../lib/ice.ts';
  import { stunList } from '../core/ice-diagnose.ts';
  import { sounds, SOUND_EVENTS, type SoundEvent } from '../lib/audio/sounds.svelte.ts';
  import { trayTest } from '../lib/tray.svelte.ts';
  import ShareDialog from './ShareDialog.svelte';
  import TorrentTestPreview from './TorrentTestPreview.svelte';
  import YouTubeTestPreview from './YouTubeTestPreview.svelte';
  import { youtubeVideo } from '../lib/html.ts';
  import StreamBench from './StreamBench.svelte';
  import type { TorrentMeta } from '../core/torrent-meta.ts';
  import { startMeters, readMeters, resetMeters, pageCounts, localStorageInfo, rtcSnapshot, stunTest, dataTotals, type RtcRow, type StunResult } from '../lib/dev-stats.ts';

  // The rest of Settings > Developer: voice, network, video, torrents, performance, storage, health, tests and environment.
  // Slow things (disk sizes, ffmpeg, portals) are read on Refresh; the moving numbers every 2 seconds while "Live" is ticked.
  let { report }: { report: DeveloperReport | null } = $props();
  const dev = developerApi!;
  const clean = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  let liveOn = $state(true);
  let activity = $state<DeveloperActivity | null>(null);
  let rtc = $state<RtcRow[]>([]);
  let meters = $state(readMeters());
  let counts = $state(pageCounts());
  let dht = $state<Awaited<ReturnType<typeof dev.dhtInfo>> | null>(null);
  let audio = $state<{ rate: number; base: number; out: number } | null>(null);
  let upMbit = $state(0);
  let env = $state<DeveloperEnvironment | null>(null);
  let ffmpeg = $state<Awaited<ReturnType<typeof dev.ffmpeg>> | null>(null);
  let storage = $state<Awaited<ReturnType<typeof dev.storage>> | null>(null);
  let crashes = $state<Awaited<ReturnType<typeof dev.crashes>> | null>(null);
  let ls = $state(localStorageInfo());
  // The test torrent: the Torrent together menu, then the chosen links played in a preview (nothing is shared)
  let testMenu = $state(false);
  let testRun = $state<{ queue: TorrentMeta[]; title: string; key: number } | null>(null);
  let testKey = 0;
  // The YouTube test: a link, then the player loaded as a party loads it, with what it is doing shown next to it (nothing is shared)
  let ytLink = $state('');
  let ytRun = $state<{ id: string; start: number; key: number } | null>(null);
  let ytKey = 0;
  // What the player is told about the browser, and which codecs it may pick (see electron/yt-compat.ts); applied when the player loads
  type YtCompatState = NonNullable<Awaited<ReturnType<NonNullable<NonNullable<typeof desktop>['youtubeCompat']>>>>;
  let ytCompat = $state<YtCompatState | null>(null);
  onMount(() => { void desktop?.youtubeCompat?.().then(c => { ytCompat = c; }).catch(() => { /* an older main process */ }); });
  async function setYtCompat(next: { identity?: 'chrome' | 'firefox' | 'off'; codecs?: 'h264' | 'no-av1' | 'off' }) {
    try { if (desktop?.youtubeSetCompat) ytCompat = await desktop.youtubeSetCompat(next); } catch (e) { say(clean(e)); }
  }
  function startYt() {
    const v = youtubeVideo(ytLink.trim()) ?? (/^[A-Za-z0-9_-]{11}$/.test(ytLink.trim()) ? { id: ytLink.trim(), start: 0 } : null);
    if (!v) { say('That is not a YouTube link or video id.'); return; }
    ytRun = { ...v, key: ++ytKey };
  }
  // The file sharing test: a file the person picks goes through the real pieces of a group transfer on this computer (nothing is sent anywhere)
  let benchFile = $state<File | null>(null);
  let benchLimit = $state(256);
  let benchBusy = $state(false);
  let benchStage = $state('');
  let bench = $state<FileBenchResult | null>(null);
  async function runBench() {
    if (!benchFile || !dev.fileTest || benchBusy) return;
    benchBusy = true; bench = null; benchStage = 'Starting';
    const poll = setInterval(() => { void dev.fileTestStage?.().then(s => { if (s) benchStage = s; }, () => {}); }, 400);
    try {
      const r = await dev.fileTest(benchFile, benchLimit * 1024 * 1024);
      if (!r) say('That file has no path on disk (a pasted or dragged-in picture, say). Pick it with the button.');
      else bench = r;
    } catch (e) { say(clean(e)); } finally { clearInterval(poll); benchBusy = false; benchStage = ''; }
  }
  // The live links to the people of the groups, with the speed each carries now (worked out from the bytes counted since the last look)
  type LinkRow = GroupLinkStat & { id: string; rxs: number; txs: number };
  let links = $state<LinkRow[]>([]);
  const lastBytes = new Map<string, { rx: number; tx: number; at: number }>();
  const privateHost = (h: string) => /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|127\.|f[cd][0-9a-f]{2}:|fe80:|::1)/i.test(h);
  async function readLinks() {
    const now = performance.now();
    const list = await dev.linkStats?.().catch(() => [] as GroupLinkStat[]) ?? [];
    links = list.map(l => {
      const id = `${l.group}|${l.name}|${l.host}:${l.port}`, p = lastBytes.get(id);
      const dt = p ? (now - p.at) / 1000 : 0;
      lastBytes.set(id, { rx: l.rx, tx: l.tx, at: now });
      return { ...l, id, rxs: dt > 0.2 ? Math.max(0, l.rx - p!.rx) / dt : 0, txs: dt > 0.2 ? Math.max(0, l.tx - p!.tx) / dt : 0 };
    });
    for (const k of [...lastBytes.keys()]) if (!links.some(l => l.id === k)) lastBytes.delete(k);
  }
  onMount(() => { if (!dev.linkStats) return; void readLinks(); const t = setInterval(() => { if (liveOn) void readLinks(); }, 1000); return () => clearInterval(t); });
  const mbps = (n: number) => `${n >= 100 ? Math.round(n) : n} MB/s`;
  // ─── Network ports (electron/firewall.ts) ───
  let ports = $state<PortRow[]>([]);
  let portText = $state<Record<string, string>>({});
  let picked = $state<Record<string, boolean>>({});
  let portBusy = $state('');
  let portMsg = $state('');
  let portRestart = $state(false);
  // A saved port that a running part does not have yet is applied by a restart, also after this page was closed and opened again
  const needsRestart = $derived(portRestart || ports.some(p => p.editable && p.bound > 0 && p.bound !== p.port));
  async function readPorts() {
    const rows = await desktop?.net?.ports().catch(() => null);
    if (!rows) return;
    for (const r of rows) {
      const before = ports.find(x => x.id === r.id);
      // A box the person is typing in keeps its text
      if (portText[r.id] === undefined || portText[r.id] === String(before?.port)) portText[r.id] = String(r.port);
      if (picked[r.id] === undefined) picked[r.id] = r.scope !== 'local';
    }
    ports = rows;
  }
  const fwSay = (r: string) => r === 'ok' ? 'Allowed through the firewall.' : r === 'cancelled' ? 'Cancelled: the firewall was not changed.' : r === 'unsupported' ? 'No supported firewall was found, so nothing blocks it.' : 'The firewall could not be changed. Open the port by hand.';
  async function savePort(r: PortRow) {
    const n = checkPortText(portText[r.id] ?? '');
    if (typeof n === 'string') { portMsg = n; return; }
    portBusy = r.id; portMsg = 'Waiting for permission...';
    try {
      const res = await desktop!.net.setPort(r.id, String(n));
      if (!res.ok) { portMsg = res.error ?? 'The port was not saved.'; portText[r.id] = String(r.port); }
      else {
        portMsg = `Saved ${res.port}.${res.firewall ? ` ${fwSay(res.firewall)}` : ''}`;
        if (res.port !== r.port && r.bound) portRestart = true;
      }
    } catch (e) { portMsg = clean(e); } finally { portBusy = ''; await readPorts(); }
  }
  async function grantPicked() {
    const ids = ports.filter(p => picked[p.id] && p.scope !== 'local').map(p => p.id);
    portBusy = 'grant'; portMsg = 'Waiting for permission...';
    try { portMsg = fwSay(await desktop!.net.grantPorts(ids)); } catch (e) { portMsg = clean(e); } finally { portBusy = ''; await readPorts(); }
  }
  async function checkAccess() {
    portBusy = 'check'; portMsg = 'Waiting for permission...';
    try {
      const r = await desktop!.net.checkAccess();
      portMsg = r.result === 'read' ? (r.rules ? `Read the firewall as administrator: ${r.rules} open port rules found. The statuses are real now.` : 'Firewall read. Nothing was found that blocks or needs a rule.')
        : r.result === 'cancelled' ? 'Cancelled: the firewall was not read.' : r.result === 'unsupported' ? 'No supported firewall was found, so nothing blocks it.' : 'The firewall could not be read (no password dialog is available?).';
    } catch (e) { portMsg = clean(e); } finally { portBusy = ''; await readPorts(); }
  }
  const portOk = (s: string) => s === 'working' ? 'ok' : s === 'blocked' || s === 'not working' ? 'bad' : '';
  let stun = $state<StunResult | null>(null);
  let stunBusy = $state(false);
  let msg = $state('');
  let logLines = $state<string[]>([]);
  let level = $state<'all' | 'warn' | 'error'>('all');
  let search = $state('');
  let confirm = $state('');
  let viewJson = $state(false);
  let soundId = $state<SoundEvent>(SOUND_EVENTS[0].id);

  const say = (m: string) => { msg = m; };
  async function act(fn: () => Promise<unknown>, ok = '') { msg = ''; try { const r = await fn(); say(typeof r === 'string' && r ? r : ok); } catch (e) { say(clean(e)); } }

  // ─── Reading ───
  let lastSent = 0, lastAt = 0;
  async function tick() {
    const [a, r, d, l] = await Promise.all([dev.activity().catch(() => null), rtcSnapshot(), dev.dhtInfo().catch(() => null), dev.logTail(400).catch(() => [] as string[])]);
    activity = a; rtc = r; dht = d; logLines = l;
    void readPorts();
    meters = readMeters(); counts = pageCounts();
    const now = performance.now();
    if (lastAt) upMbit = Math.round((dataTotals.sent - lastSent) * 8 / ((now - lastAt) / 1000) / 1e5) / 10;
    lastSent = dataTotals.sent; lastAt = now;
  }
  async function slow() {
    ls = localStorageInfo();
    const [e, f, s, c] = await Promise.all([dev.environment().catch(() => null), dev.ffmpeg().catch(() => null), dev.storage().catch(() => null), dev.crashes().catch(() => null)]);
    env = e; ffmpeg = f; storage = s; crashes = c;
    try { const ctx = new AudioContext({ latencyHint: 'interactive' }); audio = { rate: ctx.sampleRate, base: ctx.baseLatency, out: ctx.outputLatency ?? 0 }; void ctx.close(); } catch { audio = null; }
  }
  onMount(() => {
    const stop = startMeters();
    void slow(); void tick();
    const t = setInterval(() => { if (liveOn && !document.hidden) void tick(); }, 2000);
    return () => { stop(); clearInterval(t); };
  });

  // ─── Derived views ───
  const levelOf = (l: string) => /error|fail|gone|crash|uncaught|refused/i.test(l) ? 'error' : /warn|ignored|revert|took back|lost/i.test(l) ? 'warn' : 'info';
  const shownLogs = $derived(logLines.filter(l => (level === 'all' || (level === 'warn' ? levelOf(l) !== 'info' : levelOf(l) === 'error')) && (!search || l.toLowerCase().includes(search.toLowerCase()))));
  const connections = $derived(sessions.list.map(s => ({
    server: s.server?.label ?? '(unknown)', status: s.status, ping: s.rtt, udp: s.voiceTransport.udp, udpRtt: s.voiceTransport.rtt,
    cert: s.serverCert?.chain[0] ?? null, trusted: s.serverCert?.authorized ?? false, fp: s.serverCert?.fingerprint ?? ''
  })));
  const expiry = (to: string) => { const d = Math.round((Date.parse(to) - Date.now()) / 86400000); return Number.isNaN(d) ? to : d < 0 ? `expired ${-d} d ago` : `${d} d left`; };
  const heapNow = $derived(meters.heap.at(-1) ?? 0);
  const heapGrowth = $derived(meters.heap.length > 1 ? heapNow - meters.heap[0] : 0);
  const spark = $derived.by(() => {
    const h = meters.heap; if (h.length < 2) return '';
    const lo = Math.min(...h), hi = Math.max(...h, lo + 1);
    return h.map((v, i) => `${Math.round(i / (h.length - 1) * 240)},${Math.round(36 - (v - lo) / (hi - lo) * 34)}`).join(' ');
  });
  const video = $derived(rtc.find(r => r.video)?.video ?? null);
  const dur = (s: number) => `${Math.floor(s / 60)} min ${s % 60} s`;

  // ─── Report ───
  function snapshot() {
    return {
      time: new Date().toISOString(), app: report?.app, device: report?.device, graphics: report?.graphics, system: report?.system,
      voice: { level: voice.level, running: voice.running, stats: voice.stats, effectiveBitrate: voice.effectiveBitrate, settings: voice.settings, audio },
      connections, webrtc: rtc, dataChannels: { ...dataTotals, uploadMbit: upMbit, limitMbit: store.settings.uploadLimit }, dht, stun,
      activity, ffmpeg, environment: env, storage, crashes, performance: { ...meters, heap: undefined, heapNow, counts }, localStorageBytes: ls.bytes,
      logTail: logLines.slice(-100)
    };
  }
  const reportJson = () => JSON.stringify(snapshot(), null, 2);
  async function copyJson() { await act(async () => { await navigator.clipboard.writeText(reportJson()); return 'Copied.'; }); }
  async function saveReport() { await act(async () => { const p = await dev.saveText(`libertad-report-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`, reportJson()); return p ? (desktop ? `Saved to ${p}` : p) : ''; }); }
  async function exportSystem() { await act(async () => { const p = await dev.saveText('system.json', JSON.stringify(report?.system ?? {}, null, 2)); return p ? (desktop ? `Saved to ${p}` : p) : ''; }); }

  // ─── Tests ───
  const resetAll = () => { try { localStorage.removeItem('libertad.settings'); } catch { /* nothing */ } location.reload(); };
  const clearAll = () => { try { localStorage.clear(); } catch { /* nothing */ } location.reload(); };
  function ask(kind: string, fn: () => void) { if (confirm === kind) { confirm = ''; fn(); } else confirm = kind; }
  function fakeUpdateFailure() {
    window.dispatchEvent(new CustomEvent('libertad:update-preview', { detail: { current: report?.app.version ?? '0.0.0', latest: '9.9.9', kind: 'appimage', size: 48 * 1024 * 1024, fail: true } }));
  }
  const toggleVerbose = () => act(async () => { const on = await dev.setVerbose(!activity?.verbose); if (activity) activity.verbose = on; return `Verbose logging ${on ? 'on' : 'off'} (until the app restarts).`; });
  // Tests what a connection would use (the chosen STUN, its backups and the relay). With no STUN chosen it still tests the two public ones,
  // so the test says whether STUN would work here at all.
  async function runStun() {
    stunBusy = true;
    try {
      const set = await iceServers();
      const chosen = store.settings.stunServer.trim();
      // Connections ask one STUN server; the test also asks the backups, to show which servers this network lets through
      const all = stunList(chosen || 'stun.l.google.com:19302', chosen ? store.settings.stunBackup !== false : true).map(urls => ({ urls }));
      const relays = set.filter(s => [s.urls].flat().some(u => /^turns?:/i.test(u)));
      stun = await stunTest([...all, ...relays]);
    } catch (e) { say(clean(e)); } finally { stunBusy = false; }
  }
  const copyStunLog = () => act(async () => { await navigator.clipboard.writeText(stun?.log.join('\n') ?? ''); return 'STUN log copied.'; });
  async function appImageStatus() {
    const a = env?.appImage;
    say(!a ? 'Not running as an AppImage.' : `AppImage ${a.file}. Mounted at ${a.mountedAt || 'unknown'}. Extract-and-run: ${a.extractAndRun ? 'on' : 'off'}. /dev/fuse: ${a.fuseDevice ? 'present' : 'missing'}. fusermount: ${a.fusermount ? 'found' : 'missing'}.`);
  }
  const ok = (b: boolean) => (b ? 'ok' : 'bad');
</script>

<div class="row buttons top">
  <label class="check first"><input type="checkbox" bind:checked={liveOn} /> Live (every 2 seconds)</label>
  <button class="btn" onclick={() => { void slow(); void tick(); }}>Refresh details</button>
  <button class="btn" onclick={copyJson}>Copy report as JSON</button>
  <button class="btn" onclick={saveReport}>Save report...</button>
</div>
{#if msg}<p class="help">{msg}</p>{/if}

<h3>Voice and calls</h3>
<dl class="kv">
  <dt>Mic level</dt><dd><span class="bar"><i style="width:{Math.max(0, Math.min(100, (voice.level + 80) * 100 / 80))}%"></i></span> {voice.running ? `${Math.round(voice.level)} dBFS` : 'voice is not running'}</dd>
  {#if audio}<dt>Audio device</dt><dd>{audio.rate} Hz, latency {Math.round(audio.base * 1000)} ms in, {Math.round(audio.out * 1000)} ms out</dd>{/if}
  <dt>Opus</dt><dd>{Math.round(voice.settings.bitrate / 1000)} kbps set ({Math.round(voice.effectiveBitrate / 1000)} in use), {voice.settings.frameMs} ms frames</dd>
  <dt>Voice packets</dt><dd>sent {voice.stats.sent}, received {voice.stats.received}, decoded {voice.stats.decoded}, lost {voice.stats.lost}</dd>
  <dt>Audio service restarts</dt><dd>{activity?.audioRestarts ?? 0}</dd>
</dl>
{#if rtc.length}
  <table>
    <thead><tr><th>Connection</th><th>Path</th><th>RTT</th><th>Jitter</th><th>Lost</th><th>In</th><th>Out</th></tr></thead>
    <tbody>
      {#each rtc as r, i (i)}
        <tr><td>{r.state}</td><td class={r.path === 'relay' ? 'bad' : r.path === 'direct' ? 'ok' : ''}>{r.path}</td><td>{r.rtt} ms</td><td>{r.jitter} ms</td><td>{r.lost}</td><td>{r.inKbps} kbps</td><td>{r.outKbps} kbps</td></tr>
      {/each}
    </tbody>
  </table>
{:else}<p class="help">No WebRTC connection is open (screen sharing, file transfer and device pairing use them).</p>{/if}

<h3>Connections and network</h3>
{#if connections.length}
  <table>
    <thead><tr><th>Server</th><th>State</th><th>Ping</th><th>Voice</th><th>Certificate</th></tr></thead>
    <tbody>
      {#each connections as c, i (i)}
        <tr><td>{c.server}</td><td class={c.status === 'connected' ? 'ok' : ''}>{c.status}</td><td>{c.ping || '-'} ms</td><td>{c.udp ? `UDP (${c.udpRtt} ms)` : 'TCP'}</td>
          <td>{c.cert ? `${c.cert.subject.replace(/\n/g, ' ')}, ${expiry(c.cert.validTo)}${c.trusted ? '' : ', not trusted'}` : '-'}</td></tr>
      {/each}
    </tbody>
  </table>
{:else}<p class="help">No Mumble connection is open.</p>{/if}
<dl class="kv">
  <dt>HyperDHT</dt><dd>{#if !dht?.running}not running (friends are off){:else}<span class={ok(dht.bootstrapped)}>{dht.bootstrapped ? 'bootstrapped' : 'not bootstrapped'}</span>, {dht.online} of {dht.friends} friends online, <span class={ok(!dht.firewalled)}>{dht.firewalled ? 'firewalled: hole punching may fail' : 'reachable: hole punching should work'}</span>{dht.host ? `, ${dht.host}:${dht.port}` : ''}{/if}</dd>
  <dt>Data channels</dt><dd>{dataTotals.open} open, {formatBytes(dataTotals.sent)} out, {formatBytes(dataTotals.received)} in</dd>
  <dt>Upload speed</dt><dd>{upMbit} Mbit/s now, limit {store.settings.uploadLimit ? `${store.settings.uploadLimit} Mbit/s` : 'none'}</dd>
  <dt>STUN test</dt><dd>{#if stun}<span class={stun.kind === 'cone' ? 'ok' : 'bad'}>{stun.ip ? `Public IP ${stun.ip}. ` : ''}{stun.nat}</span>{:else}not run{/if}</dd>
  {#if stun}
    <dt>What it means</dt><dd>{stun.advice}</dd>
    <dt>IPv6</dt><dd>{stun.ipv6 ? 'this computer has an IPv6 address: IPv6 can connect where IPv4 cannot, if the other side has it too' : 'no IPv6 address found'}</dd>
    {#if stun.relay}<dt>Relay</dt><dd><span class={stun.relay.startsWith('Relay works') ? 'ok' : 'bad'}>{stun.relay}</span></dd>{/if}
  {/if}
</dl>
{#if stun?.servers.length}
  <table>
    <thead><tr><th>STUN server</th><th>Result</th><th>Public address</th><th>Time</th></tr></thead>
    <tbody>
      {#each stun.servers as r (r.server)}
        <tr><td>{r.server}</td><td class={r.status === 'failed' ? 'bad' : 'ok'}>{r.status === 'answered' ? 'answered' : r.status === 'same' ? 'same address' : 'no answer'}{r.note ? `: ${r.note}` : ''}</td><td>{r.mapped || '-'}</td><td>{r.ms ? `${r.ms} ms` : '-'}</td></tr>
      {/each}
    </tbody>
  </table>
{/if}
<div class="row buttons">
  <button class="btn" disabled={stunBusy} onclick={runStun}>{stunBusy ? 'Asking...' : 'Run STUN test'}</button>
  {#if stun?.log.length}<button class="btn" onclick={copyStunLog}>Copy STUN log</button>{/if}
</div>
{#if stun?.log.length}<pre class="log">{stun.log.join('\n')}</pre>{/if}

{#if desktop?.net?.ports}
<h3>Network Ports</h3>
<p class="help">Every port the app uses. Ports with a box can be changed: type a free port and press the save icon (the system then asks to allow it through the firewall). Tick ports and press Grant permission to allow them again; Check Access (Linux, ufw) asks for your password once to read the firewall for real; it also removes firewall rules tagged Libertad for ports the app no longer uses.</p>
<table class="ports">
  <thead><tr><th></th><th>Used for</th><th>Protocol</th><th>Port</th><th>Status</th></tr></thead>
  <tbody>
    {#each ports as p (p.id)}
      <tr>
        <td><input type="checkbox" aria-label="Select {p.label}" disabled={p.scope === 'local'} bind:checked={picked[p.id]} /></td>
        <td title={p.purpose}>{p.label}<div class="dim">{p.scope === 'local' ? 'this computer only' : p.scope === 'lan' ? 'local network' : 'internet'}</div></td>
        <td>{p.protos.map(x => x.toUpperCase()).join(' + ')}</td>
        <td>
          {#if p.editable}
            <span class="portbox">
              <input type="text" inputmode="numeric" class="port" aria-label="Port for {p.label}" bind:value={portText[p.id]} disabled={!!portBusy}
                onkeydown={e => { if (e.key === 'Enter') void savePort(p); }} />
              <button class="btn icon" type="button" title="Save port" aria-label="Save port for {p.label}" disabled={!!portBusy || (portText[p.id] ?? '').trim() === String(p.port)} onclick={() => savePort(p)}><Icon name="save" size={16} /></button>
            </span>
          {:else}{p.port}{/if}
          {#if p.bound && p.bound !== p.port}<div class="dim">in use now: {p.bound}</div>{/if}
        </td>
        <td title={p.note}><span class={portOk(p.status)}>{p.status}</span><div class="dim">{p.note}</div></td>
      </tr>
    {/each}
  </tbody>
</table>
<div class="row buttons">
  <button class="btn" disabled={!!portBusy || !ports.some(p => picked[p.id] && p.scope !== 'local')} onclick={grantPicked}>{portBusy === 'grant' ? 'Waiting for permission...' : 'Grant permission'}</button>
  <button class="btn" disabled={!!portBusy} title="On Linux with ufw this asks for your password once and reads the firewall as administrator, so the statuses are real" onclick={checkAccess}>{portBusy === 'check' ? 'Waiting for permission...' : 'Check Access'}</button>
  {#if needsRestart}<button class="btn" onclick={() => desktop!.system.relaunch()}>Restart to use the new port</button>{/if}
</div>
{#if portMsg}<p class="help">{portMsg}</p>{/if}
{/if}

<h3>Screen sharing and video</h3>
<dl class="kv">
  <dt>Encoding now</dt><dd>{#if video}{video.encoder || 'unknown encoder'}, {video.size}, {video.fps} fps, {video.kbps} kbps, {video.dropped} dropped frames{video.limited ? `, limited by ${video.limited}` : ''}{:else}no video is being sent{/if}</dd>
  {#if env?.pipewire}<dt>PipeWire</dt><dd><span class={ok(env.pipewire.available)}>{env.pipewire.available ? 'available' : 'not found'}</span>, virtual mic {env.pipewire.virtualMic ? 'present' : 'not created (made when sharing with audio)'}</dd>{/if}
  {#if env?.windowsAudio}<dt>Per-app audio capture</dt><dd><span class={ok(env.windowsAudio.perAppCapture)}>{env.windowsAudio.perAppCapture ? 'supported' : 'not supported'}</span> (Windows build {env.windowsAudio.build})</dd>{/if}
</dl>
<StreamBench />

<h3>Torrent Together</h3>
<dl class="kv">
{#if desktop}
  <dt>ffmpeg</dt><dd>{#if !ffmpeg}reading...{:else if !ffmpeg.length}<span class="bad">missing</span>{:else}{#each ffmpeg as f (f.ffmpeg)}<div><span class="ok">found</span> {f.version || f.ffmpeg}{f.hardware ? `, hardware encoder: ${f.hardware}` : ', no hardware encoder'}</div>{/each}{/if}</dd>
{/if}
  <dt>Torrent engine</dt><dd>{activity?.torrents?.started ? `running, port ${activity.torrents.port || 'unknown'}` : 'not started'}</dd>
{#if desktop}
  <dt>Transcode jobs</dt><dd>{activity?.torrents?.transcodeJobs ?? 0} running</dd>
{/if}
</dl>
{#if activity?.torrents?.torrents.length}
  <table>
    <thead><tr><th>Torrent</th><th>Peers</th><th>Down</th><th>Up</th></tr></thead>
    <tbody>{#each activity.torrents.torrents as t, i (i)}<tr><td>{t.name}</td><td>{t.peers}</td><td>{formatBytes(t.down)}/s</td><td>{formatBytes(t.up)}/s</td></tr>{/each}</tbody>
  </table>
{/if}
{#if torrentApi}
  <div class="row buttons">
    <button class="btn" onclick={() => (testMenu = true)}>Test torrent</button>

    <Help>Opens the Torrent together menu: search or paste a link, look it up, choose the file and press Start. It then plays here as it does in a party (download, conversion, subtitles, voices), on this computer only. Nobody is told and nothing is shared.</Help>
  </div>
  {#if testMenu}<ShareDialog test={(queue, title) => { testRun = { queue, title, key: ++testKey }; }} onclose={() => (testMenu = false)} />{/if}
  {#if testRun}{#key testRun.key}<TorrentTestPreview queue={testRun.queue} title={testRun.title} onclose={() => (testRun = null)} />{/key}{/if}
{/if}

<h3>YouTube Together</h3>
<div class="row">
  <input type="text" class="ytlink" placeholder="YouTube link or video id" bind:value={ytLink} aria-label="YouTube link to test"
    onkeydown={e => { if (e.key === 'Enter') startYt(); }} />
  <button class="btn" disabled={!ytLink.trim()} onclick={startYt}>Test YouTube</button>
  <Help>Plays the link here the way a party plays it (same player, same address options, same handshake), on this computer only. Nobody is told and nothing is shared. Under the picture: what the player reports, what the video inside it is really doing (clock, buffer, decoded pictures, brightness), the failed requests to YouTube's video servers, and buttons to jump to 1:30 or 4:00, reload, or switch between youtube.com and youtube-nocookie.com. A video that stalls or goes black says so in the line under the picture.</Help>
</div>
{#if ytCompat}
  <div class="row">
    <label for="yt-identity">Player says it is</label>
    <select id="yt-identity" value={ytCompat.identity} onchange={e => setYtCompat({ identity: e.currentTarget.value as 'chrome' | 'firefox' | 'off' })}>
      <option value="chrome">Google Chrome</option><option value="firefox">Firefox</option><option value="off">As Electron is</option>
    </select>
    <label for="yt-codecs">Video codecs</label>
    <select id="yt-codecs" value={ytCompat.codecs} onchange={e => setYtCompat({ codecs: e.currentTarget.value as 'h264' | 'no-av1' | 'off' })}>
      <option value="h264">H.264 only</option><option value="no-av1">No AV1</option><option value="off">The player's choice</option>
    </select>
    <Help>For a video that freezes and goes black a minute in. Google Chrome (the default) gives the player the browser name, client hints and window.chrome that Chrome has, which Electron lacks; Firefox is the other way to ask and is less likely to be believed (the engine is still Chromium). H.264 only keeps the player from VP9 and AV1, the codecs a decoder most often fails on when the stream changes (it caps the picture at 1080p). Both apply the next time the player loads: use Reload in the test, or start the video again. If a video still fails, the party's player tries the other address and the other browser by itself.</Help>
  </div>
{/if}
{#if ytRun}{#key ytRun.key}<YouTubeTestPreview id={ytRun.id} start={ytRun.start} onclose={() => (ytRun = null)} />{/key}{/if}

{#if dev.fileTest}
<h3>File sharing</h3>
<div class="row">
  <input type="file" onchange={e => { benchFile = e.currentTarget.files?.[0] ?? null; bench = null; }} />
  <select bind:value={benchLimit} aria-label="How much of the file to test">
    <option value={64}>first 64 MB</option><option value={256}>first 256 MB</option><option value={1024}>first 1 GB</option><option value={4096}>first 4 GB</option><option value={0}>the whole file</option>
  </select>
</div>
<div class="row buttons">
  <button class="btn" disabled={!benchFile || benchBusy} onclick={runBench}>{benchBusy ? 'Testing...' : 'Test file sharing'}</button>
  {#if benchBusy}<span class="dim">{benchStage}</span>{/if}
  <Help>Pushes the chosen file through the same code a group file goes through: reading, SHA-256, writing to disk, framing, and a send and receive between two ends inside this app over a local socket, with the hash checked at the end. It shows what this computer can do; a real transfer is never faster than the slowest line here, and the internet is on top of that. Nothing is sent to anyone, and the files made for the test are deleted. A second run of the same file reads from the system's cache, so the first run is the honest disk speed.</Help>
</div>
<h4>Live links</h4>
{#if links.length}
  <table>
    <thead><tr><th>Person</th><th>Route</th><th>Round trip</th><th>Window / in flight</th><th>Lost and resent</th><th>In now</th><th>Out now</th></tr></thead>
    <tbody>{#each links as l (l.id)}<tr>
      <td>{l.name}<br /><span class="dim">{l.group}</span></td>
      <td>{privateHost(l.host) ? 'same network' : 'internet'}<br /><span class="dim">{l.host}:{l.port}, MTU {l.mtu}</span></td>
      <td>{l.rtt} ms</td><td>{l.cwnd} / {l.inflight}<br /><span class="dim">{formatBytes(l.queued)} waiting to go</span></td>
      <td>{l.retransmits}<br /><span class="dim">{l.recoveries} recoveries, {l.timeouts} timeouts</span></td>
      <td>{formatBytes(l.rxs)}/s</td><td>{formatBytes(l.txs)}/s{#if l.sending}<br /><span class="dim">{l.sending} file{l.sending === 1 ? '' : 's'} going</span>{/if}</td>
    </tr>{/each}</tbody>
  </table>
  <p class="dim">Open this while a file goes over a real link. A speed that stays well under what the link can do with a small window and few resends means the line is the limit; a big resend count means the wifi is losing packets; the same-network route shows when both are on one router.</p>
{:else}
  <p class="dim">No group member is linked right now. Open a group with someone online, then send a file while this is open.</p>
{/if}
{#if bench}
  {#if bench.error}<p class="bad">{bench.error}</p>{/if}
  {#if bench.phases.length}
  <dl class="kv">
    <dt>File</dt><dd>{bench.file}, {formatBytes(bench.fileBytes)}, tested {formatBytes(bench.testedBytes)} in {formatBytes(bench.chunk)} pieces</dd>
    <dt>Result</dt><dd><span class={bench.verified ? 'ok' : 'bad'}>{bench.verified ? 'received file matched its hash' : 'not verified'}</span>, peak memory {bench.peakRssMB} MB, {bench.cores} cores</dd>
  </dl>
  <table>
    <thead><tr><th>Step</th><th>Speed</th><th>Time</th><th>CPU</th><th>Loop lag (p99 / worst)</th></tr></thead>
    <tbody>{#each bench.phases as p (p.name)}<tr><td>{p.name}{#if p.note}<br /><span class="dim">{p.note}</span>{/if}</td><td>{mbps(p.mbps)}</td><td>{p.ms >= 1000 ? `${(p.ms / 1000).toFixed(1)} s` : `${p.ms} ms`}</td><td>{p.cpuPct}%</td><td>{p.lagP99Ms} / {p.lagMaxMs} ms</td></tr>{/each}</tbody>
  </table>
  {/if}
{/if}
{/if}

<h3>Performance</h3>
<dl class="kv">
  <dt>Frame rate</dt><dd>{meters.fps} fps</dd>
  <dt>Long tasks</dt><dd>{meters.longTasks} ({Math.round(meters.longTaskMs)} ms in total)</dd>
  <dt>Event-loop lag</dt><dd>{meters.lagMs} ms now, {meters.lagMax} ms worst</dd>
  <dt>Heap</dt><dd>{formatBytes(heapNow)}, {heapGrowth >= 0 ? '+' : '-'}{formatBytes(Math.abs(heapGrowth))} over {dur(meters.heap.length * 2)}
    {#if spark}<svg class="spark" viewBox="0 0 240 38" aria-hidden="true"><polyline points={spark} fill="none" stroke="currentColor" stroke-width="1.5" /></svg>{/if}</dd>
  <dt>Page</dt><dd>{counts.dom} DOM nodes, about {counts.listeners} listeners, {counts.images} images ({counts.gifs} GIFs), {activity?.windows ?? 0} pop-out windows</dd>
  <dt>Throttling</dt><dd>{counts.hidden ? 'hidden now' : 'visible'}, hidden for {dur(counts.hiddenSeconds)} in total{report?.system.throttleWhenHidden === false ? ' (throttling is off)' : ''}</dd>
</dl>
<div class="row buttons">
{#if desktop}
  <button class="btn" onclick={() => act(() => dev.test('gc'), 'Garbage collected.')}>Force garbage collection</button>
{/if}
  <button class="btn" onclick={resetMeters}>Reset counters</button>
</div>

<h3>Storage</h3>
{#if storage}
  <dl class="kv">
    {#each Object.entries(storage.buckets) as [k, v] (k)}<dt>{k}</dt><dd>{formatBytes(v)}</dd>{/each}
    <dt>Data folder</dt><dd>{formatBytes(storage.total)} in {storage.dir}</dd>
    <dt>Free disk space</dt><dd>{storage.disk ? `${formatBytes(storage.free)} of ${formatBytes(storage.disk)}` : 'unknown'}</dd>
    <dt>localStorage</dt><dd>{formatBytes(ls.bytes)} in {ls.keys.length} keys</dd>
  </dl>
{:else}<p class="help">Reading...</p>{/if}
<div class="row buttons">
  <button class="btn" onclick={() => (viewJson = !viewJson)}>{viewJson ? 'Hide' : 'View'} settings JSON</button>
  <button class="btn" disabled={!report} onclick={exportSystem}>Export system.json...</button>
</div>
{#if viewJson}<pre class="json">{(() => { try { return JSON.stringify(JSON.parse(localStorage.getItem('libertad.settings') ?? '{}'), null, 2); } catch { return 'Could not be read.'; } })()}</pre>{/if}

<h3>App health</h3>
<dl class="kv">
  <dt>Uncaught errors</dt><dd>{(activity?.uncaught ?? 0) + counts.errors} ({activity?.uncaught ?? 0} in the main process, {counts.errors} in the page)</dd>
{#if desktop}
  <dt>GPU process restarts</dt><dd>{crashes?.gpuRestarts ?? 0}</dd>
{/if}
</dl>
{#if crashes?.list.length}
  <h4>Crashes and helper processes gone</h4>
  <pre class="json">{crashes.list.map(c => c.line).join('\n')}</pre>
{:else}<p class="help">No crash or process-gone entries in the log.</p>{/if}

<h4>Log, live</h4>
<div class="row buttons">
  <select bind:value={level} aria-label="Level"><option value="all">All</option><option value="warn">Warnings and errors</option><option value="error">Errors</option></select>
  <input type="search" placeholder="Search the log" bind:value={search} />
  <span class="help inline">{shownLogs.length} of {logLines.length} lines</span>
</div>
<div class="log" role="log">{#each shownLogs.slice(-300) as l, i (i)}<div class={levelOf(l)}>{l}</div>{:else}<div class="help">Nothing to show.</div>{/each}</div>

<h3>Test tools</h3>
<div class="row buttons">
  <button class="btn" onclick={() => act(() => dev.test('notification'))}>Test notification</button>
{#if desktop}
  <button class="btn" onclick={() => act(() => trayTest(), 'Tray icon states shown.')}>Test tray icon states</button>
{/if}
  <select bind:value={soundId} aria-label="Sound">{#each SOUND_EVENTS as s (s.id)}<option value={s.id}>{s.name}</option>{/each}</select>
  <button class="btn" onclick={() => act(() => sounds.play(soundId, true))}>Play sound</button>
</div>
<div class="row buttons">
  <button class="btn" onclick={fakeUpdateFailure}>Fake update failure</button>
{#if desktop}
  <button class="btn" onclick={() => act(() => dev.test('errorDialog'))}>Fake error dialog</button>
{/if}
  <button class="btn" onclick={toggleVerbose}>Verbose logging: {activity?.verbose ? 'on' : 'off'}</button>
{#if desktop}
  <button class="btn" onclick={appImageStatus}>AppImage extraction status</button>
{/if}
</div>
<div class="row buttons">
{#if desktop}
  <button class="btn" onclick={() => ask('gpu', () => void act(() => dev.test('gpuFailure')))}>{confirm === 'gpu' ? 'Restart the app and simulate a GPU failure?' : 'Simulate GPU failure'}</button>
{/if}
  <button class="btn" onclick={() => ask('reset', resetAll)}>{confirm === 'reset' ? 'Really reset settings?' : 'Reset settings'}</button>
  <button class="btn" onclick={() => ask('clear', clearAll)}>{confirm === 'clear' ? 'Really clear localStorage?' : 'Clear localStorage'}</button>
  {#if confirm}<button class="btn" onclick={() => (confirm = '')}>Cancel</button>{/if}
  <Help>{#if desktop}The GPU test restarts the app with a graphics choice that never showed a picture; the next start takes it back to automatic, as after a black window. Reset and clear reload the app and cannot be undone.{:else}Reset and clear reload the app and cannot be undone.{/if}</Help>
</div>

<h3>Environment</h3>
{#if env}
  <dl class="kv">
    {#each Object.entries(env.permissions) as [k, v] (k)}<dt>{k} permission</dt><dd class={v === 'granted' ? 'ok' : v === 'denied' || v === 'restricted' ? 'bad' : ''}>{v}</dd>{/each}
{#if desktop}
    <dt>Autostart</dt><dd>{env.autostart.enabled ? 'on' : 'off'}, {env.autostart.path}</dd>
{/if}
{#if desktop}
    <dt>Session</dt><dd>{env.session.type || 'unknown'}{env.session.waylandDisplay ? `, Wayland ${env.session.waylandDisplay}` : ''}{env.session.display ? `, X11 ${env.session.display}` : ''}{env.session.ozone ? `, Ozone ${env.session.ozone}` : ''}</dd>
{/if}
{#if desktop}
    {#if env.session.type}<dt>Portals</dt><dd>{env.session.portalRunning ? 'service running' : 'service not found'}; {env.session.portals.join(', ') || 'no portal files found'}</dd>{/if}
{/if}
{#if desktop}
    <dt>LIBVA_DRIVER_NAME</dt><dd>{env.env.libva || 'not set'}</dd>
{/if}
{#if desktop}
    {#each env.env.xdg as [k, v] (k)}<dt>{k}</dt><dd class="path">{v}</dd>{/each}
{/if}
{#if desktop}
    {#each env.env.proxy as [k, v] (k)}<dt>{k}</dt><dd class="path">{v}</dd>{/each}
{/if}
{#if desktop}
    <dt>Proxy for https</dt><dd class="path">{env.env.resolvedProxy}</dd>
{/if}
  </dl>
{:else}<p class="help">Reading...</p>{/if}

<style>
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  h4 { margin: 18px 0 0; font-size: 13px; font-weight: 650; color: var(--text-dim); }
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .help.inline { margin: 0; }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .row.buttons { margin-top: 10px; }
  .ytlink { flex: 1; min-width: 220px; }
  .row.top { margin-top: 18px; }
  .check { display: flex; align-items: center; gap: 8px; font-size: 14px; margin-right: auto; }
  .kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 10px 0 0; font-size: 13px; }
  .kv dt { color: var(--text-dim); }
  .kv dd { margin: 0; overflow-wrap: anywhere; }
  .kv dd.path { font-family: ui-monospace, monospace; font-size: 12px; user-select: text; }
  table { width: 100%; margin-top: 8px; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-weight: 600; color: var(--text-dim); }
  th, td { padding: 3px 12px 3px 0; border-bottom: 1px solid var(--line); }
  h4 { margin: 14px 0 0; font-size: 13px; }
  .dim { color: var(--text-dim); font-size: 12px; }
  .ok { color: var(--success); }
  .bad { color: var(--danger); }
  .bar { display: inline-block; width: 120px; height: 8px; border-radius: 4px; background: var(--line); vertical-align: middle; overflow: hidden; margin-right: 8px; }
  .bar i { display: block; height: 100%; background: var(--success); }
  .spark { display: block; width: 240px; height: 38px; margin-top: 4px; color: var(--text-dim); }
  .json, .log { margin: 8px 0 0; padding: 8px 10px; max-height: 260px; overflow: auto; border: 1px solid var(--line); border-radius: 6px; font: 12px/1.45 ui-monospace, monospace; user-select: text; white-space: pre-wrap; overflow-wrap: anywhere; }
  .log div.warn { color: var(--warning, #c90); }
  .log div.error { color: var(--danger); }
  select, input[type='search'] { max-width: 100%; }
  .ports td { vertical-align: top; padding-top: 6px; padding-bottom: 6px; }
  .portbox { display: inline-flex; align-items: center; gap: 6px; }
  input.port { width: 84px; font-variant-numeric: tabular-nums; }
  .btn.icon { padding: 4px 6px; display: inline-flex; align-items: center; }
</style>
