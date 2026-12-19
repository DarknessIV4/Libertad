<script lang="ts">
  import Help from './Help.svelte';
  import { onMount, tick } from 'svelte';
  import { desktop, developerApi, type DeveloperApi } from '../lib/native.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { SHARE_BITRATES, SHARE_HEIGHTS, SHARE_FPS } from '../lib/share.svelte.ts';
  import { encodeSupport, CODEC_NAME, type EncodableCodec } from '../lib/encode-support.ts';
  import { av1Allowed, type CodecPref } from '../core/codec-pref.ts';
  import { runBench, captureScreen, type BenchConfig, type BenchKind, type BenchReport, type BenchSystem, type CodecChoice } from '../lib/stream-bench.ts';
  import { runSwarmBench, SWARM_LINE, type SwarmLine } from '../lib/swarm-bench.ts';
  import { delayBreakdown, type PhaseLoad } from '../core/bench-report.ts';

  // Settings > Developer > Screen sharing and video: the tests (src/lib/stream-bench.ts and swarm-bench.ts say how they measure).
  const dev = developerApi as DeveloperApi;
  const clean = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  // What is tested starts as what the Share dialog is set to; change any of it here to compare (nothing is saved to the settings)
  const bitrates = [...SHARE_BITRATES, 0];
  let cfg = $state<BenchConfig>({
    codec: 'auto', height: Number(store.settings.shareHeight) || 1080, fps: Number(store.settings.shareFps) || 30,
    bitrate: store.settings.shareBitrate === 0 ? 0 : (Number(store.settings.shareBitrate) || 8), mode: store.settings.shareMode === 'fps' ? 'fps' : 'quality',
    av1: false, seconds: 20, content: 'busy', light: false, condition: ''
  });
  // The simulated line of the swarm test
  let line = $state<SwarmLine>({ ...SWARM_LINE });
  const CODECS: { id: CodecChoice; name: string }[] = [
    { id: 'auto', name: 'Automatic (as the app picks)' }, { id: 'video/H264', name: 'H.264' }, { id: 'video/VP8', name: 'VP8' },
    { id: 'video/VP9', name: 'VP9' }, { id: 'video/AV1', name: 'AV1' }
  ];

  let running = $state(false);
  let runKind = $state<BenchKind>('screen');
  let stage = $state('');
  let pct = $state(0);
  let error = $state('');
  let message = $state('');
  let compareNote = $state('');
  let checking = $state(false);
  let checkNote = $state('');
  let report = $state<BenchReport | null>(null);
  let sources = $state<{ id: string; name: string }[]>([]);
  let picking = $state(false);
  let pickId = $state('');
  let pickKind = $state<BenchKind>('screen');
  let listing = $state(false);
  let file = $state<File | null>(null);
  let abortC: AbortController | null = null;

  let pulseEl = $state<HTMLElement>();
  let sinkScreen = $state<HTMLVideoElement>();
  let sinkFile = $state<HTMLVideoElement>();
  let hostEl = $state<HTMLVideoElement>();

  // Runs are kept (in this browser's storage) so that one can be compared with an earlier one, after a change or a restart
  const KEY = 'libertad.benchRuns';
  let history = $state<BenchReport[]>([]);
  onMount(() => { try { history = JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { history = []; } });
  const keep = () => { try { localStorage.setItem(KEY, JSON.stringify(history)); } catch { /* storage full or off */ } };

  // The cover for the screen test goes on the body, so that no transform of the dialog around it shrinks it to a corner
  function toBody(node: HTMLElement) {
    document.body.appendChild(node);
    return { destroy() { node.remove(); } };
  }

  async function systemInfo(): Promise<BenchSystem | undefined> {
    try {
      const s = await desktop?.system.get();
      if (!s) return { platform: navigator.platform, gpuChoice: '', hardwareAcceleration: null, gpus: [] };
      const choice = s.gpu === 'auto' || !s.gpu ? 'automatic' : (s.gpus.find(g => g.id === s.gpu)?.label ?? s.gpu);
      return { platform: `${s.platform}${s.displayServer ? ` (${s.displayServer.running})` : ''}`, gpuChoice: choice, hardwareAcceleration: s.hardwareAcceleration, gpus: s.gpus.map(g => `${g.label} (${g.kind})`) };
    } catch { return undefined; }
  }

  // Asks, before anything starts, whether this device can encode the chosen codec; '' when it can (or when Automatic picks one that works)
  async function encodeProblem(codec: CodecChoice): Promise<string> {
    if (codec === 'auto') return '';
    const r = await encodeSupport(codec, cfg.height, cfg.fps, cfg.bitrate || 8);
    checkNote = r.ok ? `Encoder check: ${CODEC_NAME[codec as EncodableCodec]} works${r.encoder ? ` (${r.encoder}${r.hw == null ? '' : r.hw ? ', hardware' : ', software'})` : ''}${r.ms != null ? `, checked in ${(r.ms / 1000).toFixed(1)} s` : ''}.` : '';
    return r.ok ? '' : r.why;
  }

  async function start(kind: BenchKind, pick = '', name = '', codec?: CodecChoice) {
    if (running) return;
    error = ''; message = ''; report = null; picking = false;
    if (kind !== 'swarm') {
      checking = true;
      let why = '';
      try { why = await encodeProblem(codec ?? cfg.codec); } finally { checking = false; }
      if (why) { error = why; return; }
    }
    runKind = kind; running = true; stage = 'Starting'; pct = 0;
    const ctl = (abortC = new AbortController());
    let url = '';
    try {
      await tick();
      const sink = kind === 'file' ? sinkFile : sinkScreen;
      if (!sink) throw new Error('The test could not be set up.');
      let source;
      if (kind !== 'file') {
        if (!pulseEl) throw new Error('The test could not be set up.');
        source = { kind, label: name ? `Screen: ${name}` : 'Screen', pulseEl, acquire: () => captureScreen(cfg.fps, cfg.height, pick && desktop ? () => desktop!.pickScreenSource(pick) : undefined) };
      } else {
        if (!file || !hostEl) throw new Error('Choose a video file first.');
        url = URL.createObjectURL(file);
        hostEl.src = url;
        source = { kind, label: file.name, hostVideo: hostEl };
      }
      const hooks = {
        sink, sample: dev.benchSample ? () => dev.benchSample!() : undefined,
        progress: (s: string, p: number) => { stage = s; pct = p; }, signal: ctl.signal, stop: () => ctl.abort(), system: await systemInfo()
      };
      const pref = store.settings.shareCodec as CodecPref;
      const c: BenchConfig = { ...cfg, av1: av1Allowed(pref), pref, ...(codec ? { codec } : {}), condition: cfg.condition?.trim() ?? '' };
      const r = kind === 'swarm' ? await runSwarmBench(source, c, { ...line }, hooks) : await runBench(source, c, hooks);
      report = r;
      history = [r, ...history].slice(0, 12);
      keep();
    } catch (e) {
      const m = clean(e);
      if (m === 'Stopped.') message = 'Stopped.';
      else if (['NotAllowedError', 'AbortError'].includes((e as Error).name)) message = 'Nothing was chosen to share.';
      else error = m;
    } finally {
      running = false;
      if (url) URL.revokeObjectURL(url);
      if (hostEl) { hostEl.removeAttribute('src'); hostEl.load(); }
    }
  }
  const stop = () => abortC?.abort();

  // Screen test: on the desktop the screen or window is chosen first (on Wayland the system's own picker comes up when listing)
  async function screenTest(kind: BenchKind = 'screen') {
    error = ''; message = ''; checkNote = ''; pickKind = kind;
    if (kind !== 'swarm') {
      checking = true;
      try { const why = await encodeProblem(cfg.codec); if (why) { error = why; return; } } finally { checking = false; }
    }
    if (!desktop) { void start(kind); return; }
    listing = true;
    try {
      const r = await desktop.screenSources(false);
      sources = r.sources;
      if (!sources.length) { message = 'No screen or window was offered (or the system picker was cancelled).'; return; }
      if (r.chosen || sources.length === 1) { void start(kind, sources[0].id, sources[0].name); return; }
      pickId = (sources.find(s => s.id.startsWith('screen:')) ?? sources[0]).id;
      picking = true;
    } catch (e) { error = clean(e); } finally { listing = false; }
  }
  // One screen test for each codec this browser can send, one after the other on the same screen, so the rows below can be compared
  async function compare() {
    error = ''; message = ''; compareNote = ''; checkNote = '';
    // Only the codecs this device can really encode are run; the others are named and left out
    const all: EncodableCodec[] = ['video/H264', 'video/VP9', 'video/VP8', 'video/AV1'];
    checking = true;
    const codecs: CodecChoice[] = [], skipped: string[] = [];
    try {
      for (const c of all) {
        if ((await encodeSupport(c, cfg.height, cfg.fps, cfg.bitrate || 8)).ok) codecs.push(c); else skipped.push(CODEC_NAME[c]);
      }
    } finally { checking = false; }
    compareNote = skipped.length ? `Skipped, this device cannot encode: ${skipped.join(', ')}.` : '';
    if (!codecs.length) { error = 'This device cannot encode any video codec (no hardware or software encoder), so there is nothing to compare.'; return; }
    let pick = '', name = '';
    if (desktop) {
      listing = true;
      try {
        const r = await desktop.screenSources(false);
        sources = r.sources;
        const s = r.chosen ? sources[0] : (sources.find(x => x.id.startsWith('screen:')) ?? sources[0]);
        if (!s) { message = 'No screen or window was offered (or the system picker was cancelled).'; return; }
        pick = s.id; name = s.name;
      } catch (e) { error = clean(e); return; } finally { listing = false; }
    }
    for (const c of codecs) {
      await start('screen', pick, name, c);
      if (error || message) break;
      await new Promise(res => setTimeout(res, 1500));
    }
  }
  const nameOf = (id: string) => sources.find(s => s.id === id)?.name ?? '';

  // ─── Numbers for the view ───
  const fmt = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? '-' : String(Math.round(v * 10 ** d) / 10 ** d));
  const idle = (r: BenchReport) => r.phases.find(p => p.phase === 'idle');
  const live = (r: BenchReport) => r.phases.find(p => p.phase === 'stream');
  const gpuMax = (p: PhaseLoad | undefined) => { const v = (p?.gpus ?? []).map(g => g.util).filter((x): x is number => x != null); return v.length ? Math.max(...v) : null; };
  const encMax = (p: PhaseLoad | undefined) => { const v = (p?.gpus ?? []).map(g => g.enc).filter((x): x is number => x != null); return v.length ? Math.max(...v) : null; };
  const diff = (a: number | null | undefined, b: number | null | undefined) => (a == null || b == null ? null : a - b);
  // What streaming adds over the page at rest
  const added = (r: BenchReport) => {
    const i = idle(r), l = live(r);
    return {
      sys: diff(l?.sysCpu, i?.sysCpu), app: diff(l?.appCpu, i?.appCpu), gpu: diff(gpuMax(l), gpuMax(i)), enc: diff(encMax(l), encMax(i)),
      p99: l && i ? l.frameMs.p99 - i.frameMs.p99 : null, fps: l && i ? l.fps - i.fps : null
    };
  };
  const sign = (v: number | null, d = 1) => (v == null ? '-' : `${v > 0 ? '+' : ''}${fmt(v, d)}`);
  const phaseName = { idle: 'At rest', capture: 'Capture running', stream: 'Streaming' } as const;

  type Row = [string, keyof BenchReport, string, 'min' | 'max'];
  const ROWS: Row[] = [
    ['Frames captured per second', 'fps', 'fps', 'min'], ['Frames encoded per second', 'fps', 'fps', 'min'], ['Frames decoded per second', 'fps', 'fps', 'min'], ['Frames drawn per second', 'fps', 'fps', 'min'],
    ['Bitrate sent', 'kbps', 'kbit/s', 'max'], ['Target of the encoder', 'targetKbps', 'kbit/s', 'max'],
    ['Encode time per frame', 'encodeMs', 'ms', 'max'], ['Wait before a packet leaves', 'sendDelayMs', 'ms', 'max'], ['Quantiser (lower is sharper)', 'qp', '', 'max'],
    ['Viewer jitter buffer', 'jitterBufferMs', 'ms', 'max'], ['Decode time per frame', 'decodeMs', 'ms', 'max'], ['First packet to decoded frame', 'processingMs', 'ms', 'max'],
    ['First packet to frame drawn', 'rxToScreenMs', 'ms', 'max'], ['Capture to frame drawn (when Chromium says)', 'reportedMs', 'ms', 'max'], ['Round trip, local connection', 'rttMs', 'ms', 'max']
  ];
  const fpsKeys = ['source', 'encoded', 'decoded', 'shown'] as const;
  const rows = $derived.by(() => {
    const r = report;
    if (!r) return [];
    let f = 0;
    return ROWS.map(([name, key, unit, worst]) => {
      const s = key === 'fps' ? r.fps[fpsKeys[f++]] : (r[key] as BenchReport['kbps']);
      return { name, s, unit, worst };
    }).filter(x => x.s.n > 0);
  });
  const breakdown = $derived(report ? delayBreakdown(report) : null);

  // ─── Saving ───
  let saveMsg = $state('');
  async function copy(what: 'one' | 'all') {
    try { await navigator.clipboard.writeText(JSON.stringify(what === 'one' ? report : history, null, 2)); saveMsg = 'Copied.'; } catch { saveMsg = 'Could not copy.'; }
    setTimeout(() => { saveMsg = ''; }, 2500);
  }
  async function save() {
    try {
      const p = await dev.saveText(`libertad-stream-tests-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`, JSON.stringify(history, null, 2));
      saveMsg = p ? (desktop ? `Saved to ${p}` : p) : '';
    } catch (e) { saveMsg = clean(e); }
  }
  const clear = () => { history = []; keep(); };
  const when = (iso: string) => { const d = new Date(iso); return `${d.getDate()}.${d.getMonth() + 1}. ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const setup = (r: BenchReport) => [
    `${r.codec || '?'} ${r.config.height}p${r.config.fps}`, r.config.bitrate ? `${r.config.bitrate} Mbit/s` : 'no limit', r.config.mode === 'fps' ? 'FPS' : 'quality',
    r.config.content ?? '', r.config.light ? 'light' : '', r.config.condition ?? '',
    r.swarm ? `line ${r.swarm.loss}% loss, ${r.swarm.delayMs} ms${r.swarm.rateMbit ? `, ${r.swarm.rateMbit} Mbit/s` : ''}` : ''
  ].filter(Boolean).join(', ');
  const kindName = { screen: 'Screen', file: 'File', swarm: 'Swarm' } as const;
</script>

<h4>Performance tests</h4>
<div class="row">
  <label>Codec <select bind:value={cfg.codec} disabled={running}>{#each CODECS as c (c.id)}<option value={c.id}>{c.name}</option>{/each}</select></label>
  <label>Quality <select bind:value={cfg.height} disabled={running}>{#each SHARE_HEIGHTS as h (h)}<option value={h}>{h}p</option>{/each}</select></label>
  <label>FPS <select bind:value={cfg.fps} disabled={running}>{#each SHARE_FPS as f (f)}<option value={f}>{f}</option>{/each}</select></label>
  <label>Bitrate limit <select bind:value={cfg.bitrate} disabled={running}>{#each bitrates as b (b)}<option value={b}>{b ? `${b} Mbit/s` : 'No limit'}</option>{/each}</select></label>
  <label>Prefer <select bind:value={cfg.mode} disabled={running}><option value="quality">Quality</option><option value="fps">FPS</option></select></label>
  <label>Length <select bind:value={cfg.seconds} disabled={running}><option value={10}>10 s</option><option value={20}>20 s</option><option value={30}>30 s</option><option value={60}>60 s</option></select></label>
  <label>Picture <select bind:value={cfg.content} disabled={running}><option value="busy">Busy (text, motion, detail)</option><option value="plain">Plain grey</option></select></label>
  <label title="Reads no pixels while streaming, so the frame counts are not disturbed by the test. The delay is not measured."><input type="checkbox" bind:checked={cfg.light} disabled={running} /> Light run</label>
  <Help>These start as the Share dialog's settings; change them here to compare, nothing is saved to the settings. Automatic is what the app does: the hardware codec first when the computer has an encoder for it. Pick a codec to see how it does on its own. Each run is kept below so that two can be compared.
    Picture: the plain grey panel costs an encoder almost nothing, so it says little about quality; the busy picture adds scrolling text, a moving video-like area and fine moving bars. Light run: the normal run reads the viewer's picture on every frame to find the delay, which can cost frames by itself; a light run does not, so its frame counts show whether a gap between decoded and drawn frames is real.</Help>
</div>
<div class="row">
  <label>Network conditions you set <input type="text" bind:value={cfg.condition} disabled={running} placeholder="none (local connection)" size="32" /></label>
  <Help>
    This page cannot impair the real network, so a screen test is a local connection with no loss. To see how a stream behaves on a bad line, impair the computer's own loopback or network yourself before the run and write down what you set here; it is kept with the result.
    Linux: sudo tc qdisc add dev lo root netem delay 40ms 10ms loss 1% rate 20mbit (undo: sudo tc qdisc del dev lo root). If the round trip shown in the result does not change, the connection is going over your network card instead of lo: use its name instead of lo.
    Windows: a tool such as Clumsy (lag, drop, throttle) on the loopback or the network adapter. This also slows everything else on that interface, so remove it afterwards.
    The swarm test below simulates its own line and needs none of this.
  </Help>
</div>
<div class="row">
  <strong class="dim">Swarm line</strong>
  <label>Loss % <input type="number" min="0" max="30" step="0.5" bind:value={line.lossPct} disabled={running} /></label>
  <label>Delay ms <input type="number" min="0" max="500" step="5" bind:value={line.delayMs} disabled={running} /></label>
  <label>Jitter ms <input type="number" min="0" max="200" step="5" bind:value={line.jitterMs} disabled={running} /></label>
  <label>Rate Mbit/s <input type="number" min="0" max="1000" step="5" bind:value={line.rateMbit} disabled={running} /></label>
  <label>Packet bytes <input type="number" min="0" max="16000" step="100" bind:value={line.fragment} disabled={running} /></label>
  <label>Piece bytes <input type="number" min="512" max="16000" step="100" bind:value={line.piece} disabled={running} /></label>
  <Help>The line between the sharer and the viewer in the swarm test. Loss is per packet of "Packet bytes" (1200 is what a data channel sends); one lost packet loses the whole piece, as on an unreliable data channel. "Piece bytes" is what the sharer cuts a frame into: 1100 is what the app sends (one piece is one packet); 16000 is what it sent before, 14 packets a piece. Rate 0 is no limit. The simulation has no congestion control and one viewer.</Help>
</div>

<div class="row buttons">
  <button class="btn primary" disabled={running || listing || checking} onclick={() => screenTest('screen')}>{checking ? 'Checking the encoder...' : listing ? 'Looking for screens...' : 'Test screen share'}</button>
  <button class="btn primary" disabled={running || listing || checking} onclick={() => screenTest('swarm')}>Test swarm</button>
  <button class="btn" disabled={running || listing || checking} onclick={compare}>Compare codecs</button>
  <span class="sep"></span>
  <input type="file" accept="video/*,.mkv,.avi,.mov" disabled={running} onchange={e => { file = e.currentTarget.files?.[0] ?? null; }} />
  <button class="btn primary" disabled={running || checking || !file} onclick={() => start('file')}>Test stream from file</button>
  {#if running}<button class="btn" onclick={stop}>Stop</button>{/if}
  <Help>
    Test swarm: the same, but through the swarm's own encoder, nodes and decoder over a simulated line (the Swarm line settings), which is the only test that says anything about the swarm. Compare codecs: one screen test for each codec this browser can send, one after the other, with the same settings.
    Screen share: the screen or window you choose is captured, encoded, sent and decoded with the Share dialog's code and the settings above. File stream: the file is played and what the player shows is sent, as Watch Together does when the host streams a file.
    The sender and the viewer are both in this window, joined by a local connection, so the numbers are the cost of the video on this computer, without any network. First the page is measured at rest, then with the capture running, then streaming; what the streaming adds is the difference.
    For the screen test a grey panel covers this window and changes slowly; choose the screen or window that shows it (the delay is read from how the viewer's picture follows the panel). Nothing flashes. Nothing leaves this computer.
  </Help>
</div>

{#if picking}
  <div class="row buttons">
    <select bind:value={pickId} aria-label="Screen or window to capture">{#each sources as s (s.id)}<option value={s.id}>{s.name}</option>{/each}</select>
    <button class="btn primary" onclick={() => start(pickKind, pickId, nameOf(pickId))}>Start</button>
    <button class="btn" onclick={() => (picking = false)}>Cancel</button>
    <span class="dim">Pick the screen that shows Libertad, or this window.</span>
  </div>
{/if}
{#if message}<p class="help">{message}</p>{/if}
{#if compareNote}<p class="help">{compareNote}</p>{/if}
{#if checkNote && !error}<p class="help">{checkNote}</p>{/if}
{#if error}<p class="help bad">{error}</p>{/if}

{#if running}
  <div class="row buttons"><span class="bar"><i style="width:{pct}%"></i></span><span class="dim">{stage}</span></div>
{/if}
{#if running && runKind === 'file'}
  <div class="row previews">
    <figure><video bind:this={hostEl} muted playsinline loop></video><figcaption>The player (sender)</figcaption></figure>
    <figure><video bind:this={sinkFile} muted playsinline></video><figcaption>What the viewer gets</figcaption></figure>
  </div>
{/if}
{#if running && runKind !== 'file'}
  <div class="cover" use:toBody>
    <div class="pulse" bind:this={pulseEl}></div>
    <div class="card">
      <strong>Screen share test</strong>
      <span>{stage}</span>
      <span class="dim">Keep this window in front. The grey changes gently; it is the test signal.</span>
      <video bind:this={sinkScreen} muted playsinline></video>
      <button class="btn" onclick={stop}>Stop</button>
    </div>
  </div>
{/if}

{#if report}
  {@const r = report}
  {@const a = added(r)}
  <h4>Result: {r.source}</h4>
  <dl class="kv">
    <dt>Encoder</dt><dd><span class={r.encoderHw === true ? 'ok' : r.encoderHw === false ? 'bad' : ''}>{r.encoder || 'unknown'}{r.encoderHw === true ? ' (hardware)' : r.encoderHw === false ? ' (software, on the processor)' : ''}</span>, {r.codec || '?'}{r.codecWhy ? ` (${r.codecWhy})` : ''}</dd>
    <dt>Decoder</dt><dd><span class={r.decoderHw === true ? 'ok' : r.decoderHw === false ? 'bad' : ''}>{r.decoder || 'unknown'}{r.decoderHw === true ? ' (hardware)' : r.decoderHw === false ? ' (software)' : ''}</span></dd>
    <dt>Picture</dt><dd>source {r.sourceSize}, sent as {r.sentSize || '?'}{r.config.content ? `, test picture: ${r.config.content}` : ''}{r.config.light ? ', light run' : ''}</dd>
    {#if r.system}<dt>Computer</dt><dd>{r.system.platform}; graphics: {r.system.gpuChoice || 'automatic'}{r.system.hardwareAcceleration === false ? ' (hardware acceleration is off)' : ''}{r.system.gpus.length ? ` (${r.system.gpus.join(', ')})` : ''}</dd>{/if}
    {#if r.config.condition}<dt>Network</dt><dd>{r.config.condition}</dd>{/if}
    {#if r.swarm}
      {@const w = r.swarm}
      <dt>Swarm line</dt><dd>{w.loss}% loss per {w.fragmentBytes || 'whole'}-byte packet, {w.pieceBytes ?? 16000}-byte pieces, {w.delayMs} ms (+ up to {w.jitterMs}), {w.rateMbit ? `${w.rateMbit} Mbit/s` : 'no rate limit'}</dd>
      <dt>Swarm</dt><dd>{w.enc.toUpperCase()}{w.layers ? ' with temporal layers' : ', no temporal layers'}; encoder {w.hwAccepted ? 'accepts a hardware request (not proof that it used one)' : w.hwAccepted === false ? 'has no hardware path for this codec' : 'hardware unknown'}<br />
        {w.framesPublished} frames sent, {w.framesDelivered} delivered, {w.framesGivenUp} given up; {w.piecesSent} messages on the line, {w.piecesLost} lost; {w.requested} resend requests, {w.repaired} repaired; {w.keyAsks} key requests ({w.encoderKeys} made on request); {w.keys} keyframes, average {w.keyAvgKB} KB, largest {w.keyMaxKB} KB; {w.held} pieces held for a full link ({w.heldDropped} let go); decoder skipped {w.decoderSkipped}, started over {w.decoderRestarts}</dd>
    {/if}
    <dt>Delay</dt><dd>{#if r.latency}<strong>{fmt(r.latency.ms.p50, 0)} ms</strong> from what is shown to what the viewer shows (best {fmt(r.latency.ms.min, 0)}, worst {fmt(r.latency.ms.max, 0)}; {r.latency.accepted} of {r.latency.windows} windows clear, match {fmt(r.latency.r, 2)})<br /><span class="dim">Local connection only. A real viewer adds half the round trip time and the line's jitter.</span>{:else}<span class="bad">could not be read</span> (see the notes){/if}</dd>
    <dt>Counters</dt><dd>{r.keyframes} keyframes, {r.nacks} resend requests, {r.plis} picture-loss requests, {r.packetsLost} packets lost, {r.freezes} freezes ({fmt(r.freezeSeconds, 1)} s), {r.decoderDropped} frames dropped by the decoder, {r.shownDropped} not drawn{r.limited.reason ? `; held back by ${r.limited.reason} (${r.limited.cpuSeconds} s cpu, ${r.limited.bandwidthSeconds} s bandwidth)` : ''}</dd>
  </dl>

  {#if r.hints.length}
    <h4>What stands out</h4>
    <ul class="hints">{#each r.hints as h, i (i)}<li>{h}</li>{/each}</ul>
  {/if}

  <h4>Video pipeline</h4>
  <table>
    <thead><tr><th></th><th>Average</th><th>Middle</th><th>95% of frames under</th><th>Worst</th></tr></thead>
    <tbody>{#each rows as x (x.name)}<tr><td>{x.name}</td><td>{fmt(x.s.avg)} {x.unit}</td><td>{fmt(x.s.p50)}</td><td>{fmt(x.s.p95)}</td><td>{fmt(x.worst === 'min' ? x.s.min : x.s.max)}</td></tr>{/each}</tbody>
  </table>
  {#if breakdown}
    <h4>Where the delay goes (rough)</h4>
    <div class="parts">{#each breakdown as p (p.name)}<div><span class="name">{p.name}</span><span class="bar wide"><i style="width:{Math.min(100, p.ms / Math.max(1, r.latency?.ms.p50 ?? 1) * 100)}%"></i></span><span class="num">{fmt(p.ms)} ms</span></div>{/each}</div>
  {/if}

  <h4>What the computer did</h4>
  <table>
    <thead><tr><th></th><th>Page frames</th><th>Slowest 1%</th><th>Late frames</th><th>Long tasks</th><th>Timer lag (99%)</th><th>CPU, all programs</th><th>This app</th><th>GPU process</th><th>Renderer</th></tr></thead>
    <tbody>
      {#each r.phases as p (p.phase)}
        <tr><td>{phaseName[p.phase]}<br /><span class="dim">{p.seconds} s</span></td><td>{fmt(p.fps, 0)} fps</td><td>{fmt(p.frameMs.p99)} ms</td><td>{p.janks}</td><td>{p.longTasks} ({p.longTaskMs} ms)</td><td>{fmt(p.loopLagMs.p99)} ms</td>
          <td>{p.sysCpu == null ? '-' : `${fmt(p.sysCpu)}%`}</td><td>{p.appCpu == null ? '-' : `${fmt(p.appCpu)}%`}</td><td>{p.procCpu['GPU process'] == null ? '-' : `${fmt(p.procCpu['GPU process'])}%`}</td><td>{p.procCpu['Renderer'] == null ? '-' : `${fmt(p.procCpu['Renderer'])}%`}</td></tr>
      {/each}
      <tr class="sum"><td>Streaming adds</td><td>{sign(a.fps, 0)} fps</td><td>{sign(a.p99)} ms</td><td colspan="3"></td><td>{sign(a.sys)}{a.sys == null ? '' : ' points'}</td><td>{a.app == null ? '-' : `${sign(a.app)} points`}</td><td colspan="2"></td></tr>
    </tbody>
  </table>
  <p class="dim">Both CPU columns are in percent of the whole processor (all threads), so they can be compared: "CPU, all programs" is every program, "This app" is this app's processes only.</p>

  {#if r.phases.some(p => p.gpus.length)}
    <h4>Graphics chips</h4>
    <table>
      <thead><tr><th>Chip</th><th></th><th>Graphics engine</th><th>Video encoder</th><th>Video decoder</th><th>Memory</th><th>Power</th><th>Hottest</th></tr></thead>
      <tbody>
        {#each r.phases as p (p.phase)}{#each p.gpus as g (g.name)}
          <tr><td>{g.name}</td><td>{phaseName[p.phase]}</td><td>{fmt(g.util)}% (max {fmt(g.utilMax, 0)}%)</td><td>{g.enc == null ? 'not reported' : `${fmt(g.enc)}% (max ${fmt(g.encMax, 0)}%)`}</td><td>{g.dec == null ? 'not reported' : `${fmt(g.dec)}% (max ${fmt(g.decMax, 0)}%)`}</td><td>{g.vramMB == null ? '-' : `${fmt(g.vramMB, 0)} MB`}</td><td>{g.powerW == null ? '-' : `${fmt(g.powerW)} W`}</td><td>{g.tempMaxC == null ? '-' : `${fmt(g.tempMaxC, 0)} °C`}</td></tr>
        {/each}{/each}
      </tbody>
    </table>
  {:else if r.gpuNote}<p class="dim">{r.gpuNote}</p>{/if}

  {#if r.notes.length}<ul class="hints dim">{#each r.notes as n, i (i)}<li>{n}</li>{/each}</ul>{/if}
  <div class="row buttons"><button class="btn" onclick={() => copy('one')}>Copy this result as JSON</button>{#if saveMsg}<span class="dim">{saveMsg}</span>{/if}</div>
{/if}

{#if history.length}
  <h4>Earlier runs, to compare</h4>
  <table>
    <thead><tr><th>When</th><th>Test</th><th>Settings</th><th>Encoder</th><th>Encode / frame</th><th>Drawn fps</th><th>Bitrate</th><th>Delay</th><th>CPU added</th><th>App added</th><th>GPU engine added</th><th>Slowest 1% added</th></tr></thead>
    <tbody>
      {#each history as h (h.id)}
        {@const x = added(h)}
        <tr><td>{when(h.at)}</td><td>{kindName[h.kind] ?? 'Screen'}</td><td>{setup(h)}</td><td class={h.encoderHw === false ? 'bad' : h.encoderHw ? 'ok' : ''}>{h.encoder || '?'}</td><td>{fmt(h.encodeMs.avg)} ms</td><td>{fmt(h.fps.shown.avg, 0)}</td><td>{fmt(h.kbps.avg, 0)} kbit/s</td>
          <td>{h.latency ? `${fmt(h.latency.ms.p50, 0)} ms` : '-'}</td><td>{x.sys == null ? '-' : `${sign(x.sys)} pts`}</td><td>{x.app == null ? '-' : `${sign(x.app)} pts`}</td><td>{x.gpu == null ? '-' : `${sign(x.gpu, 0)}%`}</td><td>{x.p99 == null ? '-' : `${sign(x.p99)} ms`}</td></tr>
      {/each}
    </tbody>
  </table>
  <div class="row buttons">
    <button class="btn" onclick={() => copy('all')}>Copy all as JSON</button>
    <button class="btn" onclick={save}>Save all...</button>
    <button class="btn" onclick={clear}>Clear</button>
    {#if saveMsg}<span class="dim">{saveMsg}</span>{/if}
  </div>
{/if}

<style>
  h4 { margin: 18px 0 0; font-size: 13px; font-weight: 650; color: var(--text-dim); }
  .help { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .help.bad { color: var(--danger); }
  .row { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; margin-top: 10px; font-size: 13px; }
  .row.buttons { margin-top: 10px; }
  .row label { display: flex; align-items: center; gap: 6px; }
  .sep { width: 8px; }
  input[type='number'] { width: 70px; }
  select, input[type='file'] { max-width: 100%; }
  .kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 10px 0 0; font-size: 13px; }
  .kv dt { color: var(--text-dim); }
  .kv dd { margin: 0; overflow-wrap: anywhere; }
  table { width: 100%; margin-top: 8px; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-weight: 600; color: var(--text-dim); }
  th, td { padding: 3px 12px 3px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
  tr.sum td { font-weight: 600; }
  .dim { color: var(--text-dim); font-size: 12px; }
  p.dim { margin: 6px 0 0; }
  .ok { color: var(--success); }
  .bad { color: var(--danger); }
  .hints { margin: 8px 0 0; padding-left: 18px; font-size: 13px; }
  .hints li { margin: 3px 0; }
  .bar { display: inline-block; width: 160px; height: 8px; border-radius: 4px; background: var(--line); overflow: hidden; }
  .bar.wide { width: 220px; }
  .bar i { display: block; height: 100%; background: var(--success); }
  .parts { display: grid; gap: 4px; margin-top: 8px; font-size: 13px; }
  .parts > div { display: flex; align-items: center; gap: 10px; }
  .parts .name { width: 260px; }
  .parts .num { width: 70px; text-align: right; }
  .previews { align-items: flex-start; }
  figure { margin: 0; }
  figure video { display: block; width: 260px; max-width: 100%; background: #000; border-radius: 6px; }
  figcaption { font-size: 12px; color: var(--text-dim); margin-top: 2px; }
  .cover { position: fixed; inset: 0; z-index: 9000; }
  .pulse { position: absolute; inset: 0; background: rgb(128, 128, 128); }
  .card { position: absolute; left: 24px; bottom: 24px; display: flex; flex-direction: column; gap: 6px; padding: 12px 14px; border-radius: 10px; background: rgba(20, 20, 20, 0.88); color: #eee; font-size: 13px; max-width: 320px; }
  .card video { width: 100%; background: #000; border-radius: 6px; }
  .card .dim { color: #bbb; }
</style>
