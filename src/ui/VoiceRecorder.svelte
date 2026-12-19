<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { setWebmDuration } from '../lib/audio/webm-duration.ts';

  // The group box while a voice message is being recorded: trash on the left, then play (to hear it while paused), the time, pause and
  // resume on the right, and send. Enter sends, Escape throws it away. The recording is a file that goes out like any other.
  let { onsend, oncancel, onerror }: { onsend: (f: File) => void; oncancel: () => void; onerror: (why: string) => void } = $props();

  let paused = $state(false);
  let ready = $state(false);
  let ms = $state(0);
  let playing = $state(false);
  // The level bar is drawn on a canvas: a bar every STEP ms, each the true loudness (RMS) of the sound since the last one, and the whole row
  // slides left continuously between bars, so the movement is smooth and not a jump of one bar every tick.
  const PITCH = 5, BAR = 3, STEP = 50, MAXH = 26;
  let waveW = $state(0);
  let cv: HTMLCanvasElement | undefined = $state();
  let history: number[] = [];   // newest last, each 0..1
  let phase = 0;                // ms since the last bar was made, only counted while recording
  let sumSq = 0, n = 0;
  let last = 0, frame = 0;
  let samples: Float32Array<ArrayBuffer> | null = null;

  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let chunks: Blob[] = [];
  let type = '';
  let base = 0;            // time recorded before the last resume
  let since = 0;           // when the last resume was
  let listen: HTMLAudioElement | null = null;
  let listenUrl = '';
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let closed = false;

  const TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
  const EXT: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg' };
  const clock = (t: number) => { const s = Math.floor(t / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  async function start() {
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('This device can not record sound.');
      const chosen = voice.settings.inputDevice && voice.settings.inputDevice !== 'default' ? voice.settings.inputDevice : undefined;
      const ask = (deviceId?: string) => navigator.mediaDevices.getUserMedia({ audio: { deviceId: deviceId ? { exact: deviceId } : undefined, channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      try { stream = await ask(chosen); } catch (e) {
        // The saved microphone is gone: the system's default one will do
        if (!chosen || !['OverconstrainedError', 'NotFoundError'].includes((e as Error).name)) throw e;
        stream = await ask();
      }
      if (closed) { stream.getTracks().forEach(t => t.stop()); return; }
      type = TYPES.find(t => MediaRecorder.isTypeSupported(t)) ?? '';
      recorder = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 48_000 } : { audioBitsPerSecond: 48_000 });
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.start(500);
      since = Date.now();
      ready = true;
      try {
        ctx = new AudioContext();
        analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        samples = new Float32Array(analyser.fftSize);
        ctx.createMediaStreamSource(stream).connect(analyser);
      } catch { /* the bars are only decoration */ }
    } catch (e) {
      const n = (e as Error).name;
      onerror(n === 'NotAllowedError' || n === 'SecurityError' ? 'The app is not allowed to use the microphone.' : n === 'NotFoundError' ? 'No microphone found.' : (e as Error).message || 'Could not start recording.');
      oncancel();
    }
  }

  // The time on screen
  const tick = setInterval(() => { if (ready) ms = base + (paused ? 0 : Date.now() - since); }, 100);

  // Loudness as a share of the bar: speech sits between about -55 and -8 dB, so that range fills the height
  const heightOf = (rms: number) => rms <= 0 ? 0 : Math.max(0, Math.min(1, (20 * Math.log10(rms) + 55) / 47)) ** 1.15;

  function draw() {
    frame = requestAnimationFrame(draw);
    const now = performance.now();
    const dt = last ? Math.min(100, now - last) : 0;
    last = now;
    if (ready && !paused && analyser && samples) {
      analyser.getFloatTimeDomainData(samples);
      // Only the samples that came in since the last frame count, so no part of the sound is counted twice or missed
      const take = Math.min(samples.length, Math.max(1, Math.round((ctx?.sampleRate ?? 48000) * dt / 1000)));
      for (let i = samples.length - take; i < samples.length; i++) sumSq += samples[i] * samples[i];
      n += take;
      phase += dt;
      while (phase >= STEP) {
        phase -= STEP;
        // A rise follows the voice at once, a fall is a little slower (it is not a flicker between two words)
        const v = heightOf(n ? Math.sqrt(sumSq / n) : 0);
        const prev = history.at(-1) ?? 0;
        history.push(v >= prev ? v : prev * 0.55 + v * 0.45);
        if (history.length > 800) history.splice(0, history.length - 600);
        sumSq = 0; n = 0;
      }
    }
    if (!cv || !waveW) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(waveW * dpr), h = Math.round(28 * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, w, h);
    g.fillStyle = getComputedStyle(cv).color;
    g.globalAlpha = paused ? 0.5 : 1;
    const pos = phase / STEP;
    const total = Math.ceil(waveW / PITCH) + 2;
    for (let k = 0; k < total; k++) {
      // Bar k (0 = the newest) slides in from the right edge: its right edge is at W + (1 - pos) * PITCH - k * PITCH
      const right = waveW + (1 - pos) * PITCH - k * PITCH;
      const left = right - BAR;
      if (right < 0 || left > waveW) continue;
      const v = history[history.length - 1 - k] ?? 0;
      const bh = Math.max(3, v * MAXH) * dpr;
      g.fillRect(left * dpr, (h - bh) / 2, BAR * dpr, bh);
    }
  }

  function stopListening() {
    listen?.pause();
    listen = null;
    if (listenUrl) URL.revokeObjectURL(listenUrl);
    listenUrl = '';
    playing = false;
  }

  function pause() {
    if (!recorder || recorder.state !== 'recording') return;
    base += Date.now() - since;
    ms = base;
    recorder.pause();
    recorder.requestData();   // what is recorded so far, to listen to
    paused = true;
  }
  function resume() {
    if (!recorder || recorder.state !== 'paused') return;
    stopListening();
    since = Date.now();
    recorder.resume();
    paused = false;
  }

  function hear() {
    if (playing) { stopListening(); return; }
    if (!chunks.length) return;
    listenUrl = URL.createObjectURL(new Blob(chunks, { type: type.split(';')[0] || 'audio/webm' }));
    listen = new Audio(listenUrl);
    listen.onended = () => stopListening();
    listen.onerror = () => stopListening();
    playing = true;
    void listen.play().catch(() => stopListening());
  }

  function release() {
    closed = true;
    clearInterval(tick);
    cancelAnimationFrame(frame);
    stopListening();
    try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch { /* already stopped */ }
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    void ctx?.close().catch(() => {});
    ctx = null;
  }

  async function send() {
    if (!recorder || !ready) return;
    stopListening();
    if (recorder.state === 'recording') base += Date.now() - since;
    const done = new Promise<void>(r => { recorder!.onstop = () => r(); });
    if (recorder.state !== 'inactive') recorder.stop();
    await done;
    const mime = type.split(';')[0] || 'audio/webm';
    let blob = new Blob(chunks, { type: mime });
    // The length goes into the file, so whoever gets it sees the true length and bar at once (a recording has none of its own)
    if (mime === 'audio/webm' && blob.size > 600 && base >= 400) {
      try {
        const fixed = setWebmDuration(new Uint8Array(await blob.arrayBuffer()), base);
        if (fixed) blob = new Blob([fixed as BlobPart], { type: mime });
      } catch { /* sent as it is */ }
    }
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    // The type has no parameters: the group only takes a plain "audio/webm" as the kind of a file
    const file = new File([blob], `voice-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${EXT[mime] ?? 'webm'}`, { type: mime });
    release();
    if (file.size < 600 || base < 400) { onerror('That recording is too short.'); oncancel(); return; }
    onsend(file);
  }
  function discard() { release(); oncancel(); }

  function key(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
    else if (e.key === 'Escape') { e.preventDefault(); discard(); }
  }

  onMount(() => {
    frame = requestAnimationFrame(draw);
    void start();
    return () => release();
  });
</script>

<svelte:window onkeydown={key} />

<div class="rec" role="group" aria-label="Voice message">
  <button class="icon-btn trash" type="button" onclick={discard} aria-label="Delete the recording" title="Delete (Esc)"><Icon name="trash" size={20} /></button>
  {#if paused}
    <button class="play" type="button" onclick={hear} aria-label={playing ? 'Stop listening' : 'Listen to the recording'} title={playing ? 'Stop' : 'Listen'}><Icon name={playing ? 'pause' : 'play'} size={16} /></button>
  {:else}
    <span class="dot" class:live={ready} aria-hidden="true"></span>
  {/if}
  <span class="time" aria-live="off">{clock(ms)}</span>
  <span class="wave" aria-hidden="true" bind:clientWidth={waveW}><canvas bind:this={cv}></canvas></span>
  {#if paused}
    <button class="icon-btn mic" type="button" onclick={resume} aria-label="Resume recording" title="Resume recording"><Icon name="mic" size={20} /></button>
  {:else}
    <button class="icon-btn pause" type="button" onclick={pause} disabled={!ready} aria-label="Pause recording" title="Pause recording"><Icon name="pause" size={18} /></button>
  {/if}
  <button class="icon-btn send" type="button" onclick={() => void send()} disabled={!ready} aria-label="Send the voice message" title="Send (Enter)"><Icon name="send" size={18} /></button>
</div>

<style>
  .rec { flex: 1; min-width: 0; min-height: 46px; display: flex; align-items: center; gap: 8px; }
  .trash { color: var(--danger); }
  .play { flex: none; width: 32px; height: 32px; display: grid; place-items: center; border-radius: 50%; background: transparent; color: var(--accent-hover); border: 2px solid var(--accent); padding: 0; cursor: pointer; }
  .dot { flex: none; width: 10px; height: 10px; margin: 0 4px; border-radius: 50%; background: var(--danger); opacity: 0.4; }
  .dot.live { opacity: 1; animation: blink 1.2s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: 0.25; } }
  .time { flex: none; font-variant-numeric: tabular-nums; min-width: 42px; }
  .wave { position: relative; flex: 1; min-width: 0; height: 28px; color: var(--text-dim); }
  .wave canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  .mic { color: var(--danger); }
  .send:not(:disabled) { color: var(--accent-hover); }
  @media (prefers-reduced-motion: reduce) { .dot.live { animation: none; } }
</style>
