<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { desktop } from '../lib/native.ts';
  import { youtubeHost, youtubeSignedInHost } from '../lib/youtube-account.svelte.ts';

  // The Developer tab's test of YouTube Together: the player is loaded the way a party loads it (same address options, same
  // message handshake, same oversized frame scaled down), on this computer alone. Nobody is told and nothing is shared.
  // Next to it: what the player reports, what the video element inside it is really doing, and the stream requests that failed.
  let { id, start = 0, onclose }: { id: string; start?: number; onclose: () => void } = $props();

  const YT_ORIGINS = new Set(['https://www.youtube-nocookie.com', 'https://www.youtube.com']);
  const WIDGET_ID = 1;
  const FRAME_MIN = 1600;
  const STATES: Record<number, string> = { [-1]: 'not started', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued' };

  let iframe = $state<HTMLIFrameElement | null>(null);
  let stageW = $state(0);
  const frameW = $derived(Math.max(FRAME_MIN, Math.ceil(stageW)));
  const frameH = $derived(frameW / (16 / 9) + frameW / 8);

  // Which address the player comes from, and a number that makes a reload a new address
  let otherHost = $state(false);
  let nonce = $state(0);
  let startAt = $state(start);
  let wantPlay = $state(true);
  const src = $derived.by(() => {
    const p = new URLSearchParams({
      autoplay: wantPlay ? '1' : '0', enablejsapi: '1', playsinline: '1', rel: '0',
      controls: '0', fs: '0', disablekb: '1', iv_load_policy: '3', cc_load_policy: '0', modestbranding: '1'
    });
    if (startAt >= 1) p.set('start', String(Math.floor(startAt)));
    if (window.location.origin.startsWith('http')) p.set('origin', window.location.origin);
    if (nonce) p.set('reload', String(nonce));
    return `${otherHost ? youtubeSignedInHost() : youtubeHost()}/embed/${id}?${p}`;
  });
  const hostName = $derived(new URL(src).hostname);

  // What the player says
  let connected = $state(false);
  let state = $state(-1);
  let time = $state(0);
  let duration = $state(0);
  let loadedFraction = $state(0);
  let lastError = $state('');
  let events = $state<string[]>([]);
  const note = (text: string) => { events = [`${new Date().toLocaleTimeString()} ${text}`, ...events].slice(0, 14); };

  function send(func: string, args: unknown[] = []) {
    const w = iframe?.contentWindow;
    if (!w) return;
    let target = 'https://www.youtube-nocookie.com';
    try { target = new URL(iframe!.src).origin; } catch { /* the default */ }
    try { w.postMessage(JSON.stringify({ event: 'command', func, args, id: WIDGET_ID, channel: 'widget' }), target); } catch { /* not ready */ }
  }
  function listen() {
    const w = iframe?.contentWindow;
    if (!w) return;
    let target = 'https://www.youtube-nocookie.com';
    try { target = new URL(iframe!.src).origin; } catch { /* the default */ }
    try { w.postMessage(JSON.stringify({ event: 'listening', id: WIDGET_ID, channel: 'widget' }), target); } catch { /* not ready */ }
  }

  let handshake: number | null = null;
  function onLoad() {
    connected = false;
    note(`frame loaded from ${hostName}`);
    if (handshake !== null) clearInterval(handshake);
    const began = Date.now();
    handshake = window.setInterval(() => {
      if (connected || Date.now() - began > 15000) {
        if (!connected) note('the player never answered the handshake');
        if (handshake !== null) { clearInterval(handshake); handshake = null; }
        return;
      }
      listen();
    }, 250);
    listen();
  }

  function onMessage(event: MessageEvent) {
    if (!YT_ORIGINS.has(event.origin) || !iframe || event.source !== iframe.contentWindow) return;
    let data: any = event.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
    if (!data || typeof data !== 'object') return;
    const info = data.info;
    if (info && typeof info === 'object') {
      if (typeof info.currentTime === 'number') time = info.currentTime;
      if (typeof info.duration === 'number' && info.duration > 0) duration = info.duration;
      if (typeof info.videoLoadedFraction === 'number') loadedFraction = info.videoLoadedFraction;
      if (typeof info.playerState === 'number' && info.playerState !== state) { state = info.playerState; note(`state: ${STATES[state] ?? state}`); }
    }
    if (data.event === 'onStateChange' && typeof info === 'number' && info !== state) { state = info; note(`state: ${STATES[state] ?? state}`); }
    if (data.event === 'onError') { lastError = String(info); note(`the player reported error ${info}`); }
    if (!connected && ['initialDelivery', 'onReady', 'infoDelivery', 'onStateChange'].includes(data.event)) {
      connected = true;
      note('connected');
      send('addEventListener', ['onReady']);
      send('addEventListener', ['onStateChange']);
      send('addEventListener', ['onError']);
    }
  }

  // What is really going on inside the frame, and the failed stream requests, every second
  type Picture = NonNullable<Awaited<ReturnType<NonNullable<typeof desktop>['youtubePicture']>>>;
  let pic = $state<Picture | null>(null);
  let failures = $state<string[]>([]);
  let told = $state('');
  let still = $state(0);        // seconds the video clock has not moved while it should
  let prevClock = -1;
  let timer: number | null = null;
  async function look() {
    if (typeof desktop?.youtubePicture === 'function') {
      try { pic = await desktop.youtubePicture(); } catch { pic = null; }
    }
    if (!told && typeof desktop?.youtubeCompat === 'function') {
      try { const c = await desktop.youtubeCompat(); told = `${c.effective === 'chrome' ? 'Google Chrome' : c.effective === 'firefox' ? 'Firefox' : 'as Electron is'}, ${c.codecs === 'h264' ? 'H.264 only' : c.codecs === 'no-av1' ? 'no AV1' : "the player's codecs"}`; } catch { /* an older main process */ }
    }
    if (typeof desktop?.youtubeNet === 'function') {
      try { failures = await desktop.youtubeNet(); } catch { /* none */ }
    }
    const clock = pic?.video && typeof pic.time === 'number' ? pic.time : -1;
    const shouldRun = wantPlaying && state !== 2 && state !== 0 && clock >= 0 && !pic?.paused && !pic?.seeking;
    if (shouldRun && prevClock >= 0 && Math.abs(clock - prevClock) < 0.05) still += 1; else still = 0;
    prevClock = clock;
  }
  let wantPlaying = $state(true);
  const verdict = $derived.by(() => {
    if (!connected) return { ok: false, text: 'Waiting for the player to answer...' };
    if (!pic) return { ok: true, text: 'The picture cannot be inspected here (desktop app only); watch it with your own eyes.' };
    if (!pic.video) return { ok: false, text: 'No video element in the frame yet.' };
    if (still >= 4) return { ok: false, text: `The clock has stood still for ${still} s: picture and sound are stalled.` };
    if (pic.shown === false) return { ok: false, text: 'The page hides the video element.' };
    if (typeof pic.luma === 'number' && pic.luma >= 0 && pic.luma < 2 && state === 1) return { ok: false, text: 'The picture is black while the player says it plays.' };
    return { ok: true, text: 'The picture is running.' };
  });

  // Commands
  const play = () => { wantPlaying = true; send('playVideo'); };
  const pause = () => { wantPlaying = false; send('pauseVideo'); };
  const jump = (seconds: number) => { const to = Math.max(0, seconds); note(`seek to ${clock(to)}`); send('seekTo', [to, true]); };
  const clock = (s: number) => { const t = Math.max(0, Math.floor(s)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  let jumpText = $state('4:00');
  function jumpTyped() {
    const parts = jumpText.trim().split(':').map(Number);
    if (parts.some(n => !Number.isFinite(n) || n < 0) || parts.length > 3) return;
    jump(parts.reduce((a, n) => a * 60 + n, 0));
  }
  function reload(fromHere: boolean) {
    startAt = fromHere ? time : 0;
    wantPlay = wantPlaying;
    nonce += 1;
    told = '';
    connected = false;
    state = -1;
    still = 0; prevClock = -1;
    note(`reloading from ${hostName === 'www.youtube.com' ? 'youtube.com' : 'youtube-nocookie.com'} at ${clock(startAt)}`);
  }
  function toggleHost() { otherHost = !otherHost; reload(true); }
  const num = (n: number | undefined, d = 1) => (typeof n === 'number' && n >= 0 ? n.toFixed(d) : '-');

  onMount(() => {
    window.addEventListener('message', onMessage);
    timer = window.setInterval(look, 1000);
  });
  onDestroy(() => {
    window.removeEventListener('message', onMessage);
    if (timer !== null) clearInterval(timer);
    if (handshake !== null) clearInterval(handshake);
  });
</script>

<div class="preview">
  <div class="head">
    <b>YouTube {id}</b>
    <button class="btn" onclick={onclose}>Stop test</button>
  </div>

  <div class="stage" bind:clientWidth={stageW}>
    <iframe bind:this={iframe} {src} title="YouTube test player" frameborder="0" onload={onLoad}
      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
      style="width: {frameW}px; height: {frameH}px; transform: translate(-50%, -50%) scale({(stageW || FRAME_MIN) / frameW});"></iframe>
  </div>

  <p class="line" class:bad={!verdict.ok}>{verdict.text}</p>

  <div class="row">
    <button class="btn" onclick={play}>Play</button>
    <button class="btn" onclick={pause}>Pause</button>
    <button class="btn" onclick={() => jump(time - 10)}>-10 s</button>
    <button class="btn" onclick={() => jump(time + 10)}>+10 s</button>
    <button class="btn" onclick={() => jump(90)}>Jump to 1:30</button>
    <button class="btn" onclick={() => jump(240)}>Jump to 4:00</button>
    <input type="text" class="jump" bind:value={jumpText} aria-label="Time to jump to, like 2:30" onkeydown={e => { if (e.key === 'Enter') jumpTyped(); }} />
    <button class="btn" onclick={jumpTyped}>Go</button>
  </div>
  <div class="row">
    <button class="btn" onclick={() => reload(true)}>Reload here</button>
    <button class="btn" onclick={() => reload(false)}>Reload from the start</button>
    <button class="btn" onclick={toggleHost}>Use {hostName === 'www.youtube.com' ? 'youtube-nocookie.com' : 'youtube.com'}</button>
  </div>

  <dl class="kv">
    <dt>Player says</dt><dd>{connected ? `${STATES[state] ?? state}, at ${clock(time)} of ${duration ? clock(duration) : '?'}, ${Math.round(loadedFraction * 100)}% loaded` : 'not connected'}{lastError ? `, last error ${lastError}` : ''}</dd>
    <dt>Loaded from</dt><dd>{hostName}</dd>
    {#if told}<dt>Told it is</dt><dd>{told}</dd>{/if}
    {#if pic?.video}
      <dt>Video element</dt><dd>clock {num(pic.time)} s, buffered to {num(pic.buffered)} s, {pic.width}x{pic.height}, quality {pic.quality || '?'}, ready {pic.ready}, {pic.paused ? 'paused' : 'not paused'}{pic.seeking ? ', seeking' : ''}{pic.error ? `, element error ${pic.error}` : ''}</dd>
      <dt>Pictures</dt><dd>{pic.frames} decoded, {pic.dropped} dropped, brightness {num(pic.luma)}{pic.luma === -2 ? ' (unreadable)' : ''}, {pic.shown === false ? 'hidden by the page' : 'shown'}</dd>
    {/if}
    <dt>Failed requests</dt><dd>{#if failures.length}{#each failures as f, i (i)}<div>{f}</div>{/each}{:else}none seen from YouTube's video servers{/if}</dd>
  </dl>

  {#if events.length}<pre class="log">{events.join('\n')}</pre>{/if}
</div>

<style>
  .preview { margin-top: 12px; padding: 12px; border: 1px solid var(--line); background: var(--bg-1, var(--bg-0)); display: flex; flex-direction: column; gap: 8px; }
  .head { display: flex; align-items: center; gap: 10px; justify-content: space-between; }
  .head b { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
  /* A 16:9 window onto the oversized frame; what is drawn outside it (YouTube's own bars) is clipped, as in a party */
  .stage { position: relative; background: #000; aspect-ratio: 16 / 9; overflow: hidden; }
  iframe { position: absolute; left: 50%; top: 50%; transform-origin: center; border: none; display: block; }
  .line { margin: 0; font-size: 13px; }
  .bad { color: var(--danger); }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
  .jump { width: 70px; }
  .kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 4px 0 0; font-size: 13px; }
  .kv dt { color: var(--text-dim); }
  .kv dd { margin: 0; overflow-wrap: anywhere; }
  .log { margin: 0; padding: 8px; max-height: 160px; overflow: auto; font: 12px ui-monospace, monospace; background: var(--bg-0); color: var(--text-dim); user-select: text; }
</style>
