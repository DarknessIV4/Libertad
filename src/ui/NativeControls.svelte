<script lang="ts">
  // The controls of the in-app video on Android, drawn ON the picture like YouTube's. The picture is a native view under the page
  // (lib/native-hole.ts cuts a hole for it), so this is moved to <body> and laid over the hole: `rect` says where.
  //  - a tap shows the controls; a tap while they are shown plays or pauses (for everybody); they hide again after 3 seconds of
  //    playing, but stay while it is paused or a menu is open
  //  - a double tap on the left or right side goes back or forward 10 seconds (more taps in a row keep going)
  //  - the icons are the desktop player's: subtitles, voice, speed, save the frame, full screen
  import { onDestroy, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { store } from '../lib/settings.svelte.ts';
  import { watchTogether } from '../lib/watch-together.svelte.ts';
  import { langLabel } from '../core/subtitles.ts';
  import { TapGestures, type TapAction } from '../lib/tap-gestures.ts';
  import type { ExternalTorrent } from '../lib/torrent-external.svelte.ts';
  import type { VlcRect } from '../lib/android-vlc.ts';

  let { ext, rect, loaded, buffering, ended, playing, pos, dur, full, hasNext, onfull, onnext }: {
    ext: ExternalTorrent; rect: VlcRect; loaded: boolean; buffering: boolean; ended: boolean; playing: boolean;
    pos: number; dur: number; full: boolean; hasNext: boolean; onfull: () => void; onnext: () => void;
  } = $props();

  const HIDE_MS = 3000;
  const JUMP_MS = 10000;
  const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

  // Moves the element to <body>: the page (#app) has the hole cut out of it, so anything inside it would be cut too
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return { destroy() { node.remove(); } };
  }

  let revealed = $state(false);
  let menu = $state<'' | 'subs' | 'voice' | 'speed'>('');
  let dragTo = $state<number | null>(null);
  let rate = $state(1);

  // The online subtitle's lines on screen now, drawn here like the desktop's (size, opacity, background and place from the settings)
  let at = $state(0);
  $effect(() => {
    const t = setInterval(() => { at = (ext.native?.currentTime ?? 0) * 1000; }, 120);
    return () => clearInterval(t);
  });
  const cueHtml = (text: string) => text
    .replace(/&/g, '&amp;').replace(/<(\/?)(i|b|u)\s*>/gi, '\u0001$1$2\u0002').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\u0001(\/?)(i|b|u)\u0002/g, '<$1$2>').replace(/\n/g, '<br>');
  const lines = $derived(ext.cues.length ? ext.cues.filter(c => at >= c.start && at < c.end).map(c => cueHtml(c.text)).join('<br>') : '');
  // A phone's picture is small: the desktop's share of the height would be 10 px here, so the floor is a readable size
  const subPx = $derived(Math.max(15, Math.round(rect.h * 0.06 * Math.max(50, Math.min(300, store.settings.subtitleSize || 100)) / 100)));
  // What the page knows about the online subtitle, to read off the screen: lines loaded, when the first one is, and the time now
  const subInfo = $derived.by(() => {
    if (ext.subChoice === 'off' || ext.subError) return '';
    if (!ext.cues.length) return 'Loading the subtitle...';
    const next = ext.cues.find(c => c.end > at);
    return `${ext.cues.length} lines loaded. Now ${clock(at)}${next ? `, next line at ${clock(next.start)}` : ', no more lines'}.`;
  });
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  // Shown after a tap, and all the time while paused or in a menu
  const shown = $derived(loaded && (revealed || !playing || menu !== '' || dragTo !== null));

  function reveal() {
    revealed = true;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { revealed = false; }, HIDE_MS);
  }
  // The hide timer restarts while a slider is dragged
  $effect(() => { if (dragTo !== null) untrack(reveal); });
  onDestroy(() => { clearTimeout(hideTimer); clearTimeout(flashTimer); clearTimeout(toastTimer); taps.dispose(); });

  // Somebody else's rate change reaches the icon too
  $effect(() => { void pos; untrack(() => { rate = watchTogether.sharedRate(); }); });

  const seekBy = (ms: number) => {
    const to = Math.max(0, Math.min(dur || Infinity, watchTogether.sharedPosition() + ms));
    watchTogether.seek(to);
  };
  const toggle = () => { if (playing) watchTogether.pause(); else watchTogether.play(); };

  // How far a run of double taps has gone: the number shows on the side that is jumping
  let flash = $state<{ dir: -1 | 1; secs: number } | null>(null);
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const taps = new TapGestures((a: TapAction) => {
    if (a.kind === 'reveal') reveal();
    else if (a.kind === 'toggle') { toggle(); reveal(); }
    else if (a.kind === 'seek') {
      seekBy(a.dir * JUMP_MS);
      flash = { dir: a.dir, secs: a.taps * JUMP_MS / 1000 };
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => { flash = null; }, 700);
      reveal();
    }
  }, () => shown);

  function onTap(e: MouseEvent) {
    if (menu) { menu = ''; return; }
    if (!loaded) return;
    if (ended) return;
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    taps.tap(box.width ? (e.clientX - box.left) / box.width : 0.5);
  }

  const clock = (ms: number) => {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  };
  const speed = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.round(n / 1024)} kB/s`;
  const mb = (n: number) => n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1048576))} MB`;

  // What is being waited for, in words (the picture is black until the first frame)
  const waitText = $derived.by(() => {
    if (ext.nativeError || ended) return '';
    if (!loaded) {
      const s = ext.stats;
      if (!s || s.peers === 0) return 'Looking for people who share this torrent...';
      if (s.down === 0 && s.downloaded === 0) return 'Connected. Waiting for the first data...';
      return 'Downloading the start of the video...';
    }
    return buffering ? 'Buffering...' : '';
  });

  function openMenu(m: 'subs' | 'voice' | 'speed') {
    menu = menu === m ? '' : m;
    if (menu && ext.native) void ext.native.tracks().then(t => { ext.tracks = t; }, () => {});
    reveal();
  }
  const refreshTracks = () => ext.native?.tracks().then(x => { ext.tracks = x; }, () => {});
  const pickAudio = (id: number) => { void ext.native?.setAudioTrack(id).then(refreshTracks, () => {}); };
  const pickEmbedded = (id: number) => { void ext.useEmbedded(id).then(refreshTracks, () => {}); };
  const pickRate = (r: number) => { watchTogether.setRate(r); rate = r; menu = ''; };
  let subQuery = $state('');

  let saving = $state(false);
  let toast = $state('');
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const say = (t: string) => { toast = t; clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast = ''; }, 2500); };
  async function saveFrame() {
    if (saving || !ext.native) return;
    saving = true;
    try { const r = await ext.native.saveFrame(); say(`Saved to ${r.name}`); }
    catch (e) { say(e instanceof Error ? e.message : 'The picture could not be saved'); }
    finally { saving = false; }
    reveal();
  }
</script>

<div class="nc" class:black={!loaded} class:full use:portal role="presentation"
  style:left="{rect.x}px" style:top="{rect.y}px" style:width="{rect.w}px" style:height="{rect.h}px">
  <!-- The whole picture is the tap area; the controls sit above it -->
  <div class="tap" role="presentation" onclick={onTap}></div>

  {#if lines}
    <div class="cues" class:nobg={!store.settings.subtitleBg} aria-live="off"
      style="left: {store.settings.subtitleX * 100}%; top: {store.settings.subtitleY * 100}%; font-size: {subPx}px; opacity: {Math.max(20, Math.min(100, store.settings.subtitleOpacity ?? 100)) / 100};{store.settings.subtitleBg ? ` background: rgba(0, 0, 0, ${Math.max(0, Math.min(100, store.settings.subtitleBgOpacity ?? 65)) / 100});` : ''}">{@html lines}</div>
  {/if}

  {#if flash}
    <div class="jump" class:left={flash.dir < 0} class:right={flash.dir > 0} aria-live="polite">
      {flash.dir < 0 ? '−' : '+'}{flash.secs} s
    </div>
  {/if}

  {#if ext.nativeError}
    <div class="msg"><p class="bad">{ext.nativeError}</p></div>
  {:else if waitText}
    <div class="msg" role="status" aria-live="polite">
      <div class="spinner"></div>
      <p>{waitText}</p>
      {#if ext.stats && !loaded}
        <p class="sub">{ext.stats.peers} {ext.stats.peers === 1 ? 'peer' : 'peers'}{ext.stats.down > 0 ? `, ${speed(ext.stats.down)}` : ''}{ext.stats.downloaded > 0 ? ` · ${mb(ext.stats.downloaded)} downloaded` : ''}</p>
        {#if ext.stats.down === 0 && ext.stats.peers > 0}<p class="sub">Nothing is arriving yet. Slow peers can take a minute; try another link if it stays like this.</p>{/if}
      {/if}
    </div>
  {:else if ended && hasNext}
    <button class="next-big" onclick={onnext} aria-label="Next link">
      <svg width="44" height="44" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5l10 7-10 7V5zM18 5h2v14h-2V5z" /></svg>
      <span>Next</span>
    </button>
  {/if}

  {#if watchTogether.notice}
    {#key watchTogether.notice.id}
      <div class="notice" role="status" aria-live="polite">{watchTogether.notice.text}</div>
    {/key}
  {/if}
  {#if toast}<div class="toast" role="status" aria-live="polite">{toast}</div>{/if}

  {#if loaded && !playing && pos < 1000 && !ended}
    <p class="hint">{watchTogether.isHost ? 'Tap the video to play when everybody has joined' : 'Waiting for the host to press play'}</p>
  {/if}

  <div class="top" class:on={shown} aria-hidden={!shown}>
    <span class="name" title={ext.fileName}>{ext.fileName}</span>
    {#if ext.stats}<span class="chip">{speed(ext.stats.down)} · {ext.stats.peers} {ext.stats.peers === 1 ? 'peer' : 'peers'} · {Math.floor(ext.stats.progress * 100)}%</span>{/if}
  </div>

  {#if menu === 'subs'}
    <div class="menu" role="dialog" aria-label="Subtitles">
      <button class="opt" class:sel={ext.subChoice === 'off' && ext.tracks?.subtitleId === -1} onclick={() => pickEmbedded(-1)}>Off</button>
      {#each (ext.tracks?.subtitles ?? []).filter(t => t.id !== -1) as t (t.id)}
        <button class="opt" class:sel={ext.tracks?.subtitleId === t.id} onclick={() => pickEmbedded(t.id)}>{t.name}<span class="src">(Embedded)</span></button>
      {/each}
      {#each ext.subs as s, i (s.id)}
        {@const n = ext.subs.slice(0, i).filter(o => o.lang === s.lang).length + 1}
        <button class="opt" class:sel={ext.subChoice === s.id} onclick={() => ext.chooseSubtitle(s.id)}>
          {langLabel(s.lang)}{n > 1 ? ` #${n}` : ''}{#if s.source}<span class="src">({s.source})</span>{/if}
        </button>
      {/each}
      {#if ext.subError}<p class="note err" role="alert">{ext.subError}</p>{:else if subInfo}<p class="note">{subInfo}</p>{/if}
      {#if ext.subsState === 'searching'}<p class="note">Looking for subtitles...</p>
      {:else if !ext.subs.length && !(ext.tracks?.subtitles ?? []).some(t => t.id !== -1)}<p class="note">No subtitles were found. Try the English title or IMDb id below.</p>{/if}
      <form class="find" onsubmit={e => { e.preventDefault(); void ext.search(subQuery); }}>
        <input bind:value={subQuery} placeholder="Title or IMDb id (tt...)" aria-label="Search subtitles by title or IMDb id" maxlength="200" />
        <button class="opt" type="submit" disabled={!subQuery.trim() || ext.subsState === 'searching'}>Search</button>
      </form>
    </div>
  {:else if menu === 'voice'}
    <div class="menu" role="dialog" aria-label="Voice">
      {#each ext.tracks?.audio ?? [] as t (t.id)}
        <button class="opt" class:sel={ext.tracks?.audioId === t.id} aria-pressed={ext.tracks?.audioId === t.id} onclick={() => pickAudio(t.id)}>{t.name}</button>
      {/each}
      {#if (ext.tracks?.audio ?? []).length < 2}<p class="note">This video has only one voice.</p>{/if}
    </div>
  {:else if menu === 'speed'}
    <div class="menu speeds" role="dialog" aria-label="Playback speed">
      {#each RATES as r (r)}
        <button class="opt" class:sel={rate === r} aria-pressed={rate === r} onclick={() => pickRate(r)}>{r === 1 ? 'Normal' : `${r}x`}</button>
      {/each}
      <p class="note">Changes the speed for everybody watching.</p>
    </div>
  {/if}

  <div class="bar" class:on={shown} aria-hidden={!shown}>
    <div class="line">
      <span class="time">{clock(dragTo ?? pos)}</span>
      <input class="seek" type="range" min="0" max={Math.max(1, Math.round(dur))} step="1000" disabled={!dur || !loaded}
        value={Math.round(Math.min(dragTo ?? pos, dur || 1))} aria-label="Position"
        oninput={e => { dragTo = Number(e.currentTarget.value); }}
        onchange={e => { watchTogether.seek(Number(e.currentTarget.value)); dragTo = null; e.currentTarget.blur(); }} />
      <span class="time">{dur ? clock(dur) : '--:--'}</span>
    </div>
    <div class="icons">
      {#if hasNext}
        <button class="ctl" onclick={onnext} aria-label="Next link"><Icon name="skip-next" size={22} /></button>
      {/if}
      <span class="grow"></span>
      <button class="ctl" class:on={ext.subChoice !== 'off' || (ext.tracks?.subtitleId ?? -1) !== -1} onclick={() => openMenu('subs')} aria-label="Subtitles" aria-expanded={menu === 'subs'}><Icon name="captions" size={22} /></button>
      <button class="ctl" onclick={() => openMenu('voice')} aria-label="Voice" aria-expanded={menu === 'voice'}><Icon name="voiceover" size={22} /></button>
      <button class="ctl speed" class:on={rate !== 1} onclick={() => openMenu('speed')} aria-label="Playback speed" aria-expanded={menu === 'speed'}>
        <Icon name="speed" size={22} />{#if rate !== 1}<span class="pct">{rate}x</span>{/if}
      </button>
      <button class="ctl" onclick={saveFrame} disabled={saving} aria-label="Save this frame"><Icon name="download" size={22} /></button>
      <button class="ctl" class:on={full} onclick={onfull} aria-label={full ? 'Exit full screen' : 'Full screen'} aria-pressed={full}><Icon name="expand" size={22} /></button>
    </div>
  </div>
</div>

<style>
  .nc {
    position: fixed; z-index: 30; overflow: hidden; color: #fff; touch-action: manipulation; user-select: none; -webkit-user-select: none;
    -webkit-tap-highlight-color: transparent;
  }
  /* Until the first picture the native view is empty: cover it */
  .nc.black { background: #000; }
  .tap { position: absolute; inset: 0; }
  /* The subtitle lines: over the picture, under the controls; a tap goes through them to the picture */
  .cues {
    position: absolute; transform: translate(-50%, -100%); width: max-content; max-width: 90%; padding: 0.1em 0.4em; text-align: center;
    line-height: 1.3; white-space: normal; background: rgba(0, 0, 0, 0.65); color: #fff; text-shadow: 0 1px 2px #000; pointer-events: none;
  }
  .cues.nobg { background: transparent; text-shadow: 0 0 3px #000, 0 0 3px #000, 0 1px 4px #000, 1px 1px 2px #000, -1px -1px 2px #000; }
  .msg {
    position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
    padding: 16px; text-align: center; pointer-events: none;
  }
  .msg p { margin: 0; font-size: 14px; text-shadow: 0 1px 3px #000; }
  .msg .sub { font-size: 12px; opacity: 0.8; font-variant-numeric: tabular-nums; }
  .msg .bad { color: var(--danger); }
  .spinner { width: 40px; height: 40px; border: 3px solid rgba(255, 255, 255, 0.25); border-top-color: var(--accent); border-radius: 50%; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .top, .bar { position: absolute; left: 0; right: 0; opacity: 0; pointer-events: none; transition: opacity 0.15s; }
  .top.on, .bar.on { opacity: 1; }
  /* Full screen reaches under the notch: keep the controls clear of the camera hole on the long sides */
  .nc.full .top, .nc.full .bar { padding-left: max(32px, env(safe-area-inset-left)); padding-right: max(32px, env(safe-area-inset-right)); }
  .nc.full .bar { padding-bottom: max(10px, env(safe-area-inset-bottom)); }
  .bar.on { pointer-events: auto; }
  .top {
    top: 0; display: flex; align-items: baseline; gap: 10px; padding: 8px 12px 18px;
    background: linear-gradient(rgba(0, 0, 0, 0.7), transparent);
  }
  .name { flex: 1; min-width: 0; font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .chip { flex: none; font-size: 11px; font-variant-numeric: tabular-nums; opacity: 0.85; }
  .bar { bottom: 0; padding: 22px 8px 4px; background: linear-gradient(transparent, rgba(0, 0, 0, 0.8)); }
  .line { display: flex; align-items: center; gap: 10px; padding: 0 6px; }
  .time { font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .seek { flex: 1; min-width: 0; height: 28px; accent-color: var(--accent); }
  .icons { display: flex; align-items: center; gap: 2px; }
  .grow { flex: 1; }
  .ctl {
    display: flex; align-items: center; justify-content: center; gap: 4px; min-width: 44px; height: 44px; padding: 0 8px;
    background: transparent; border: none; color: inherit; cursor: pointer;
  }
  .ctl:active { background: rgba(255, 255, 255, 0.2); }
  .ctl.on { color: var(--accent); }
  .pct { font-size: 12px; font-variant-numeric: tabular-nums; }

  .jump {
    position: absolute; top: 50%; transform: translateY(-50%); min-width: 84px; padding: 14px 10px; text-align: center;
    font-size: 16px; font-weight: 700; background: rgba(255, 255, 255, 0.22); pointer-events: none; animation: fade 0.7s linear forwards;
  }
  .jump.left { left: 6%; }
  .jump.right { right: 6%; }
  @keyframes fade { 0%, 60% { opacity: 1; } 100% { opacity: 0; } }
  .hint { position: absolute; left: 0; right: 0; bottom: 96px; margin: 0; text-align: center; font-size: 13px; text-shadow: 0 1px 3px #000; pointer-events: none; }
  .notice, .toast {
    position: absolute; left: 50%; transform: translateX(-50%); max-width: 86%; padding: 8px 16px; border-radius: 999px !important;
    background: rgba(0, 0, 0, 0.72); font-size: 14px; font-weight: 600; text-align: center; pointer-events: none;
  }
  .notice { top: 42%; animation: fade 1.5s linear forwards; }
  .toast { bottom: 110px; }
  .next-big {
    position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); display: flex; flex-direction: column; align-items: center;
    gap: 6px; padding: 18px 28px; color: #fff; background: rgba(0, 0, 0, 0.7); border: 1px solid rgba(255, 255, 255, 0.35); font-weight: 600;
  }
  .menu {
    position: absolute; right: 8px; bottom: 100px; z-index: 2; width: min(260px, calc(100% - 16px)); max-height: calc(100% - 130px); overflow-y: auto;
    display: flex; flex-direction: column; padding: 6px; background: rgba(20, 20, 24, 0.96); border: 1px solid var(--line);
  }
  .menu.speeds { width: 160px; }
  .opt { text-align: left; padding: 10px 10px; border: none; background: transparent; color: inherit; font-size: 14px; cursor: pointer; }
  .opt:active { background: rgba(255, 255, 255, 0.18); }
  .opt.sel { color: var(--accent); font-weight: 600; }
  .src { display: block; font-size: 11px; font-weight: 400; opacity: 0.65; }
  .note { margin: 4px 8px; font-size: 12px; opacity: 0.8; }
  .note.err { opacity: 1; color: var(--danger, #ff6b6b); }
  .find { display: flex; gap: 4px; padding: 4px 2px; }
  .find input { flex: 1; min-width: 0; padding: 8px; border: 1px solid var(--line); background: rgba(255, 255, 255, 0.08); color: inherit; font-size: 13px; }
</style>
