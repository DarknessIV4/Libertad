<script lang="ts">
  import Help from './Help.svelte';
  import Dropdown from './Dropdown.svelte';
  import { onDestroy } from 'svelte';
  import { voice, type TransmitMode, type Detector } from '../lib/audio/voice.svelte.ts';
  import { session, sessions } from '../lib/session.svelte.ts';
  import type { NoiseEngine } from '../lib/audio/noise.ts';

  function setForceTcp(on: boolean) {
    voice.update({ forceTcp: on });
    for (const s of sessions.list) if (s.client) s.client.forceTcp = on;
  }

  // 'devices': microphone, speakers, volumes and the test (Voice). 'engine': how it is sent and cleaned (Input Engine)
  let { part = 'devices' }: { part?: 'devices' | 'engine' } = $props();

  const s = voice.settings;
  let capturing = $state(false);

  // Opening the settings starts audio so the meter and device names work before connecting
  // The level meter below needs the microphone even when it is muted
  voice.holdMeter(true);
  voice.start();
  onDestroy(() => { voice.holdMeter(false); if (voice.testing) voice.setTesting(false); if (session.status !== 'connected' && !voice.hasCall) voice.stop(); });

  const METER_MIN = -80;
  const pct = (db: number) => Math.max(0, Math.min(100, ((db - METER_MIN) / -METER_MIN) * 100));
  const open = $derived(voice.speech);
  // RNNoise and Silero rate speech as a probability; the others go by loudness
  const byProb = $derived(s.detector === 'rnnoise' || s.detector === 'silero');

  const keyName = (code: string) => code
    .replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ')
    .replace('Backquote', 'Backtick (`)').replace(/([a-z])([A-Z])/g, '$1 $2');

  function captureKey(e: KeyboardEvent) {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.code !== 'Escape') voice.update({ pttKey: e.code });
    capturing = false;
  }

  const modes: { id: TransmitMode; label: string; help: string }[] = [
    { id: 'vad', label: 'Voice activity', help: 'Sends when you speak louder than the threshold' },
    { id: 'ptt', label: 'Push to talk', help: 'Sends while you hold the key' },
    { id: 'continuous', label: 'Always on', help: 'Sends all the time' }
  ];
</script>

<svelte:window onkeydowncapture={captureKey} />

<div class="voice">
  {#if voice.error}<p class="error">{voice.error}</p>{/if}
  {#if voice.notice}<p class="help">{voice.notice}</p>{/if}

  {#if part === 'devices'}
  <h3>Devices</h3>
  <div class="grid">
    <div>
      <label for="v-in">Microphone</label>
      <Dropdown id="v-in" value={s.inputDevice} options={voice.inputDevices.length ? voice.inputDevices.map(d => ({ value: d.id, label: d.label })) : [{ value: 'default', label: 'System default' }]} onchange={v => voice.update({ inputDevice: v })} />
    </div>
    <div>
      <label for="v-out">Speakers / headphones</label>
      <Dropdown id="v-out" value={s.outputDevice} options={voice.outputDevices.length ? voice.outputDevices.map(d => ({ value: d.id, label: d.label })) : [{ value: 'default', label: 'System default' }]} onchange={v => voice.update({ outputDevice: v })} />
    </div>
  </div>

  <div class="grid">
    <div>
      <label for="v-gain">Microphone volume: {Math.round(s.inputGain * 100)}%</label>
      <input id="v-gain" type="range" min="0" max="3" step="0.05" value={s.inputGain}
        oninput={e => voice.update({ inputGain: Number(e.currentTarget.value) })} />
    </div>
    <div>
      <label for="v-vol">Output volume: {Math.round(s.outputVolume * 100)}%</label>
      <input id="v-vol" type="range" min="0" max="2" step="0.05" value={s.outputVolume}
        oninput={e => voice.update({ outputVolume: Number(e.currentTarget.value) })} />
    </div>
  </div>

  <div class="row test">
    <button class="btn" class:primary={voice.testing} onclick={() => voice.setTesting(!voice.testing)}>
      {voice.testing ? 'Stop test' : 'Test microphone'}
    </button>
    <Help>{voice.testing ? 'You should hear yourself. Use headphones to avoid feedback.' : 'Plays your microphone back to you'}</Help>
  </div>

  {:else}
  <h3>Transmit</h3>
  <div class="modes" role="radiogroup" aria-label="Transmit mode">
    {#each modes as m (m.id)}
      <button role="radio" aria-checked={s.mode === m.id} class:active={s.mode === m.id} onclick={() => voice.update({ mode: m.id })}>
        <strong>{m.label}</strong><small>{m.help}</small>
      </button>
    {/each}
  </div>

  {#if s.mode === 'ptt'}
    <label for="v-ptt">Push-to-talk key</label>
    <div class="row">
      <button id="v-ptt" class="btn key" class:capturing onclick={() => (capturing = true)}>
        {capturing ? 'Press a key... (Esc cancels)' : keyName(s.pttKey)}
      </button>
      <span class="hint" class:on={voice.pttDown}>{voice.pttDown ? 'Talking' : 'Hold the key to talk'}</span>
      <Help>Works while Libertad is focused. System-wide push to talk is planned.</Help>
    </div>
  {/if}

  {#if s.mode === 'vad'}
    <label for="v-det">Voice detection</label>
    <div class="hfield">
      <Dropdown id="v-det" value={s.detector} options={[{ value: 'standard', label: 'Standard: Normal' }, { value: 'gate', label: 'Noise gate: Good' }, { value: 'rnnoise', label: 'RNNoise probability: Good' }, { value: 'silero', label: 'Silero VAD: Best' }]} onchange={v => voice.update({ detector: v as Detector })} />
      <Help>{s.detector === 'standard' ? 'Sends when the sound is louder than the threshold.'
      : s.detector === 'gate' ? 'Like Standard, but it closes lower than it opens and fades the sound in and out, so there are fewer cut-offs and clicks.'
      : s.detector === 'rnnoise' ? 'Sends when RNNoise judges that it is speech, not just loud. Light on the processor.'
      : 'Sends when Silero judges that it is speech, not just loud. The most accurate; the model loads the first time it is used.'}</Help>
    </div>
  {/if}

  <label for="v-level">Input level{s.mode === 'vad' ? (byProb ? ' and speech' : ' and threshold') : ''}</label>
  <div class="meter" class:open={s.mode !== 'vad' || open} aria-hidden="true">
    <div class="level-bar" style:width="{pct(voice.level)}%"></div>
    {#if s.mode === 'vad' && !byProb}<div class="mark" style:left="{pct(s.vadThreshold)}%"></div>{/if}
  </div>
  {#if voice.level <= -99}<p class="help">{voice.diag || 'Audio engine not running'}</p>{/if}
  {#if s.mode === 'vad'}
    {#if byProb}
      <div class="hfield">
        <input id="v-level" type="range" min="5" max="95" step="1" value={s.speechThreshold}
        oninput={e => voice.update({ speechThreshold: Number(e.currentTarget.value) })} aria-label="Speech threshold" />
        <Help>Speak normally; the bar turns green when it hears speech. Needs {s.speechThreshold}% certainty: lower catches quieter speech, higher lets less noise through.</Help>
      </div>
    {:else}
      <div class="hfield">
        <input id="v-level" type="range" min={METER_MIN} max="0" step="1" value={s.vadThreshold}
        oninput={e => voice.update({ vadThreshold: Number(e.currentTarget.value) })} aria-label="Voice activity threshold" />
        <Help>Speak normally and put the marker just below your voice; the bar turns green when you would be sending. Threshold {s.vadThreshold} dB.</Help>
      </div>
    {/if}
    <label for="v-hold">Keep sending after speech: {s.vadHoldMs} ms</label>
    <input id="v-hold" type="range" min="100" max="1500" step="50" value={s.vadHoldMs}
      oninput={e => voice.update({ vadHoldMs: Number(e.currentTarget.value) })} />
  {/if}

  <h3>Processing</h3>
  <div class="hrow">
    <label class="check"><input type="checkbox" checked={s.releaseMicMuted} onchange={e => voice.update({ releaseMicMuted: e.currentTarget.checked })} /> Give the microphone back while muted</label>
    <Help>For Bluetooth headsets: with the microphone open, a headset switches to its telephone mode and everything sounds like a phone call. Muted, you then hear in full quality. To talk in full quality too, choose the phone's own microphone above instead of the headset's. No reminder when you speak while muted.{#if s.releaseMicMuted && voice.running} <strong>{voice.micOpen ? 'The microphone is open now.' : 'The microphone is given back now.'}</strong>{/if}</Help>
  </div>
  <div class="ns-row">
    <label class="check"><input type="checkbox" checked={s.noiseSuppression} onchange={e => voice.update({ noiseSuppression: e.currentTarget.checked })} /> Noise suppression</label>
    <!-- A loaded engine cannot be unloaded, only dropped by loading the page again (settings are saved already) -->
    <button class="btn" type="button" onclick={() => location.reload()}>Reload</button>
    <span class="ns-note">(Disconnects from servers, Clears old module)</span>
  </div>
  <label for="v-ns">Noise suppression engine</label>
  <Dropdown id="v-ns" value={s.noiseEngine} disabled={!s.noiseSuppression} options={[{ value: 'speex', label: 'Speex: Lightest' }, { value: 'rnnoise', label: 'RNNoise: Medium' }, { value: 'deepfilter', label: 'DeepFilterNet3: Heaviest' }]} onchange={v => voice.update({ noiseEngine: v as NoiseEngine })} />
  {#if s.noiseEngine === 'rnnoise'}
    <label for="v-ns-set">Strength: {s.rnnoiseStrength}%</label>
    <div class="hfield">
      <input id="v-ns-set" type="range" min="0" max="100" step="5" value={s.rnnoiseStrength} disabled={!s.noiseSuppression}
      oninput={e => voice.update({ rnnoiseStrength: Number(e.currentTarget.value) })} />
      <Help>How much of the cleaned voice is mixed in. 100% removes the most noise; lower keeps more of the original sound.</Help>
    </div>
  {:else if s.noiseEngine === 'speex'}
    <label for="v-ns-set">Noise reduction: {-s.speexLevel} dB</label>
    <div class="hfield">
      <input id="v-ns-set" type="range" min="-60" max="-5" step="1" value={s.speexLevel} disabled={!s.noiseSuppression}
      oninput={e => voice.update({ speexLevel: Number(e.currentTarget.value) })} />
      <Help>Higher removes more noise but can make the voice sound thin or watery.</Help>
    </div>
  {:else}
    <label for="v-ns-set">Noise reduction: up to {s.dfLevel} dB</label>
    <div class="hfield">
      <input id="v-ns-set" type="range" min="6" max="100" step="1" value={s.dfLevel} disabled={!s.noiseSuppression}
      oninput={e => voice.update({ dfLevel: Number(e.currentTarget.value) })} />
      <Help>The most noise the model may remove. Higher is cleaner; around 100 can sound choppy. Needs the most processing.</Help>
    </div>
    <div class="hrow">
      <label class="check"><input type="checkbox" checked={s.enhance} disabled={!s.noiseSuppression} onchange={e => voice.update({ enhance: e.currentTarget.checked })} /> Enhance voice</label>
      <Help>
        <p>For poor microphones: trims rumble and mud, adds clarity, evens out loud and quiet speech and raises a quiet voice to a steady level. Works best with automatic gain control off.</p>
        <p>Low cut and less muddiness remove boom; clarity adds presence. Evening out compresses loud peaks (0% is off). Target level and most it may raise set how loud a quiet voice is brought up to; raise the target if you still sound quiet, lower the maximum if background noise comes up between words.</p>
      </Help>
    </div>
    {#if s.enhance}
      <div class="grid">
        <div>
          <label for="v-enh-low">Low cut: {s.enhLowCut} Hz</label>
          <input id="v-enh-low" type="range" min="60" max="200" step="5" value={s.enhLowCut} disabled={!s.noiseSuppression}
            oninput={e => voice.update({ enhLowCut: Number(e.currentTarget.value) })} />
        </div>
        <div>
          <label for="v-enh-mud">Less muddiness: {s.enhMud} dB</label>
          <input id="v-enh-mud" type="range" min="0" max="6" step="0.5" value={s.enhMud} disabled={!s.noiseSuppression}
            oninput={e => voice.update({ enhMud: Number(e.currentTarget.value) })} />
        </div>
        <div>
          <label for="v-enh-clar">Clarity: +{s.enhClarity} dB</label>
          <input id="v-enh-clar" type="range" min="0" max="8" step="0.5" value={s.enhClarity} disabled={!s.noiseSuppression}
            oninput={e => voice.update({ enhClarity: Number(e.currentTarget.value) })} />
        </div>
        <div>
          <label for="v-enh-comp">Evening out: {s.enhComp}%</label>
          <input id="v-enh-comp" type="range" min="0" max="100" step="5" value={s.enhComp} disabled={!s.noiseSuppression}
            oninput={e => voice.update({ enhComp: Number(e.currentTarget.value) })} />
        </div>
        <div>
          <label for="v-enh-target">Target level: {s.enhTarget} dB</label>
          <input id="v-enh-target" type="range" min="-35" max="-12" step="1" value={s.enhTarget} disabled={!s.noiseSuppression}
            oninput={e => voice.update({ enhTarget: Number(e.currentTarget.value) })} />
        </div>
        <div>
          <label for="v-enh-boost">Most it may raise: {s.enhBoost} dB</label>
          <input id="v-enh-boost" type="range" min="0" max="30" step="1" value={s.enhBoost} disabled={!s.noiseSuppression}
            oninput={e => voice.update({ enhBoost: Number(e.currentTarget.value) })} />
        </div>
      </div>
    {/if}
  {/if}
  <label class="check"><input type="checkbox" checked={s.echoCancellation} onchange={e => voice.update({ echoCancellation: e.currentTarget.checked })} /> Echo cancellation (for speakers instead of headphones)</label>
  <label class="check"><input type="checkbox" checked={s.autoGainControl} onchange={e => voice.update({ autoGainControl: e.currentTarget.checked })} /> Automatic gain control</label>

  <h3>Quality</h3>
  <div class="grid">
    <div>
      <label for="v-br">Bitrate: {Math.round(s.bitrate / 1000)} kbit/s</label>
      <input id="v-br" type="range" min="8000" max="128000" step="4000" value={s.bitrate}
        oninput={e => voice.update({ bitrate: Number(e.currentTarget.value) })} />
      {#if voice.effectiveBitrate && voice.effectiveBitrate < s.bitrate && session.status === 'connected'}
        <p class="help warn">Limited to {Math.round(voice.effectiveBitrate / 1000)} kbit/s by this server</p>
      {/if}
    </div>
    <div>
      <label for="v-frame">Audio per packet</label>
      <Dropdown id="v-frame" value={String(s.frameMs)} options={[{ value: '10', label: '10 ms (lowest latency)' }, { value: '20', label: '20 ms (recommended)' }, { value: '40', label: '40 ms' }, { value: '60', label: '60 ms (least bandwidth)' }]} onchange={v => voice.update({ frameMs: Number(v) as 10 | 20 | 40 | 60 })} />
    </div>
  </div>
  <label class="check"><input type="checkbox" checked={s.forceTcp} onchange={e => setForceTcp(e.currentTarget.checked)} /> Send voice over TCP only (for networks that block or mangle UDP)</label>
  <label for="v-jit">Jitter buffer: {s.jitterMs} ms</label>
  <div class="hfield">
    <input id="v-jit" type="range" min="20" max="300" step="10" value={s.jitterMs}
    oninput={e => voice.update({ jitterMs: Number(e.currentTarget.value) })} />
    <Help>Higher values smooth out bad connections at the cost of delay.</Help>
  </div>

  {#if session.status === 'connected'}
    <h3>Statistics</h3>
    {@const t = session.voiceTransport}
    <p class="help stats">Sent {voice.stats.sent} packets, received {voice.stats.received}, decoded {voice.stats.decoded}, gaps {voice.stats.lost}. Transport: {t.udp ? `UDP, ${Math.round(t.rtt)} ms ping` : 'TCP tunnel'}.</p>
  {/if}
  {/if}
</div>

<style>
  h3 { margin: 24px 0 0; font-size: 15px; font-weight: 650; }
  h3:first-of-type { margin-top: 8px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 12px; }
  @media (max-width: 560px) { .grid { grid-template-columns: 1fr; } }
  .modes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-top: 8px; }
  @media (max-width: 560px) { .modes { grid-template-columns: 1fr; } }
  .modes button { display: flex; flex-direction: column; gap: 2px; padding: 10px; text-align: left; background: var(--bg-0); border: 1px solid var(--line); }
  .modes button.active { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
  .modes small { color: var(--text-dim); font-size: 12px; }
  .row { display: flex; align-items: center; gap: 12px; }
  .key { min-width: 160px; }
  .key.capturing { border-color: var(--accent); color: var(--accent-hover); }
  .hint { font-size: 13px; color: var(--text-dim); }
  .hint.on { color: var(--speaking); font-weight: 600; }
  .meter { position: relative; height: 12px; background: var(--bg-0); border: 1px solid var(--line); overflow: hidden; }
  .level-bar { height: 100%; position: static; z-index: auto; background: var(--text-faint); transition: width 50ms linear; }
  .meter.open .level-bar { background: var(--speaking); }
  .mark { position: absolute; top: -1px; bottom: -1px; width: 2px; background: var(--warn); }
  input[type=range] { padding: 0; border: 0; background: transparent; accent-color: var(--accent); }
  .test { margin-top: 14px; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 10px; }
  .ns-row { display: flex; align-items: center; gap: 10px; margin-top: 10px; flex-wrap: wrap; }
  .ns-row .check { margin-top: 0; }
  .ns-row .btn { margin-left: auto; }
  .ns-note { font-size: 12px; color: var(--text-dim); }
  .help { margin: 6px 0 0; font-size: 13px; color: var(--text-dim); }
  .warn { color: var(--warn); }
  .error { color: var(--danger); margin: 8px 0 0; }
</style>
