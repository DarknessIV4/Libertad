<script lang="ts">
  // Torrent Together on Android: what the party's player area shows instead of the desktop app's <video>.
  // By default the video plays IN the app (libVLC, see android-vlc.ts): its picture is a native view laid over `.stage`,
  // and the controls below are the page's, so play, pause, seeking and speed are shared with the party like on the desktop.
  // The other way, like Stremio, opens the video in the phone's own player (VLC, MX Player ...); it can not be shared
  // beyond the party's clock, so it is the fallback.
  import { onDestroy, untrack } from 'svelte';
  import { watchTogether } from '../lib/watch-together.svelte.ts';
  import { watchMemo } from '../lib/watch-memo.svelte.ts';
  import { ExternalTorrent } from '../lib/torrent-external.svelte.ts';
  import NativeControls from './NativeControls.svelte';
  import { openPlayerStore, PLAYER_SUGGESTIONS } from '../lib/android-player.ts';
  import { langLabel } from '../core/subtitles.ts';
  import { torrentError } from '../lib/native.ts';
  import { isAndroid } from '../lib/platform.ts';
  import { setAndroidImmersive, immersiveProblem } from '../lib/android-service.ts';
  import { share } from '../lib/share.svelte.ts';

  const ext = new ExternalTorrent();
  // The others see whether this phone's download can play yet
  const pct = $derived(Math.floor((ext.stats?.progress ?? 0) * 100));
  $effect(() => {
    const ok = ext.status === 'ready';
    const p = pct;
    untrack(() => watchTogether.setTorrentReady(ok, p));
  });
  onDestroy(() => {
    if (full && isAndroid()) void setAndroidImmersive(false).catch(() => {});
    if (ext.native && watchTogether.localVideo === (ext.native as unknown as HTMLVideoElement)) watchTogether.setVideoElement(null);
    ext.stop();
  });
  void ext.probeNative();

  let slot = $state<HTMLElement | null>(null);
  let full = $state(false);
  // Full screen: the whole screen, status and navigation bars and the notch area included, the phone turned to landscape
  // (the same as the other pictures, see VoiceStage). It is the page's `.full` layout plus the phone's own full screen.
  async function setFull(on: boolean) {
    if (full === on) return;
    full = on;
    if (!isAndroid()) return;
    // A failure is shown, not swallowed: full screen that leaves the bars on is hard to tell from a bug in the page
    const r = await setAndroidImmersive(on, on)
      .catch(e => { if (on) share.error = `Full screen could not hide the bars: ${e instanceof Error ? e.message : String(e)}`; return null; });
    if (on && immersiveProblem(r)) share.error = immersiveProblem(r);
  }
  // Android's back button leaves full screen instead of the app: full screen takes one step of the page's history
  let fsStep = false;
  $effect(() => {
    if (!isAndroid()) return;
    if (full && !fsStep) { fsStep = true; try { history.pushState({ libertadFs: 1 }, ''); } catch { fsStep = false; } }
    else if (!full && fsStep) { fsStep = false; if (history.state?.libertadFs) history.back(); }
  });
  function fsBack() {
    if (!fsStep || !full) return;
    fsStep = false;
    void setFull(false);
  }
  // The in-app player starts when its slot is on screen and the file is ready; it is let go when either stops being so
  $effect(() => {
    const el = slot;
    if (!el || ext.status !== 'ready' || ext.mode !== 'app' || !ext.nativeAvailable) return;
    untrack(() => {
      void ext.attach(el, v => {
        watchTogether.setVideoElement(v as unknown as HTMLVideoElement);
        watchTogether.syncPlayer();
      });
    });
    return () => {
      const v = ext.native;
      if (v && watchTogether.localVideo === (v as unknown as HTMLVideoElement)) watchTogether.setVideoElement(null);
      ext.detach();
    };
  });
  // A subtitle picked after the video started goes into the player
  $effect(() => { void ext.subChoice; void ext.subs; untrack(() => { if (ext.native) void ext.applySubtitle(); }); });

  const key = $derived(watchTogether.torrent
    ? `${watchTogether.torrent.infoHash}:${watchTogether.torrent.fileIdx}:${watchTogether.party?.currentIndex ?? 0}` : '');
  // A new link (the host went on to the next) starts it again
  $effect(() => {
    if (!key) return;
    const meta = untrack(() => watchTogether.torrent);
    if (!meta) return;
    untrack(() => { watchMemo.record(meta.fileName || meta.name); void ext.start(meta); });
    return () => ext.stop();
  });

  let pos = $state(0);
  let playing = $state(false);
  let dur = $state(0);
  let ended = $state(false);
  let buffering = $state(false);
  // The player has the start of the video (the first picture is up): until then nothing can be played or sought
  let loaded = $state(false);
  $effect(() => {
    const tick = () => {
      pos = watchTogether.sharedPosition(); playing = watchTogether.sharedPlaying();
      const v = ext.native;
      dur = v && v.duration > 0 ? v.duration * 1000 : 0;
      ended = !!v && v.ended;
      buffering = !!v && v.readyState > 0 && v.readyState < 3 && !v.paused;
      loaded = !!v && v.readyState >= 1;
    };
    tick();
    const t = setInterval(tick, 300);
    return () => clearInterval(t);
  });
  const nativeMode = $derived(ext.mode === 'app' && ext.nativeAvailable === true);
  // The picture is gone (another player was picked, the link failed): the phone must not stay in full screen with nothing to see
  $effect(() => { if (full && (!nativeMode || ext.status !== 'ready')) untrack(() => { void setFull(false); }); });

  const clock = (ms: number) => {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  };
  const speed = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.round(n / 1024)} kB/s`;

  let chooser = $state(false);
  let always = $state(false);
  let none = $state(false);
  let subQuery = $state('');
  let subsOpen = $state(false);

  async function openIn(pkg?: string) {
    none = false;
    const outcome = await ext.open(pos, pkg, always);
    chooser = outcome === 'choose';
    none = outcome === 'none';
  }
  const toggle = () => { if (playing) watchTogether.pause(); else watchTogether.play(); };
  const next = () => { void watchTogether.nextTorrent(); };
  const getPlayer = (pkg: string) => { void openPlayerStore(pkg).catch(e => { ext.launchError = torrentError(e); }); };
</script>

<svelte:window onpopstate={fsBack} />

<div class="ext" class:full>
  {#if ext.status === 'failed'}
    <p class="bad">{ext.error}</p>
    <button class="btn" onclick={() => { const m = watchTogether.torrent; if (m) void ext.start(m); }}>Try again</button>
  {:else if ext.status !== 'ready'}
    <div class="spinner"></div>
    <p class="dim">Finding people who share this torrent...</p>
    {#if ext.stats}<p class="sub">{ext.stats.peers} {ext.stats.peers === 1 ? 'peer' : 'peers'}{ext.stats.ready ? `, ${speed(ext.stats.down)}` : ''}</p>{/if}
  {:else}
    {#if !nativeMode}
      <p class="name" title={ext.fileName}>{ext.fileName}</p>
      {#if ext.stats}
        <p class="sub">{speed(ext.stats.down)} · {ext.stats.peers} {ext.stats.peers === 1 ? 'peer' : 'peers'} · {Math.floor(ext.stats.progress * 100)}%</p>
      {/if}
    {/if}

    {#if nativeMode}
      <!-- The picture is a native view under the page, which has a hole here (lib/native-hole.ts); the controls are over it -->
      <div class="stage" bind:this={slot}>
        {#if !ext.native}
          {#if ext.nativeError}<p class="bad">{ext.nativeError}</p>
          {:else}<div class="spinner"></div><p class="dim">Opening the player...</p>{/if}
        {/if}
      </div>
      {#if ext.native && ext.rect}
        <NativeControls {ext} rect={ext.rect} {loaded} {buffering} {ended} {playing} {pos} {dur} {full} hasNext={watchTogether.hasNextTorrent}
          onfull={() => { void setFull(!full); }} onnext={next} />
      {/if}
      {#if !full}
        <div class="row">
          <button class="opt" onclick={() => ext.setMode('external')}>Use another player</button>
        </div>
      {/if}
    {:else}
    {#if ext.nativeAvailable}
      <button class="opt" onclick={() => ext.setMode('app')}>Play inside the app instead</button>
    {/if}

    <button class="btn primary big" onclick={() => openIn()} disabled={ext.inPlayer}>
      {ext.inPlayer ? 'Playing in your player...' : pos > 1000 ? `Open in player at ${clock(pos)}` : 'Open in player'}
    </button>

    <div class="party">
      <button class="btn" onclick={toggle} aria-label={playing ? 'Pause for everybody' : 'Play for everybody'}>{playing ? 'Pause' : 'Play'}</button>
      <span class="time">Party: {clock(pos)} {playing ? '▶' : '❚❚'}</span>
      {#if watchTogether.hasNextTorrent}<button class="btn" onclick={next}>Next</button>{/if}
    </div>
    <p class="note">{watchTogether.isHost && !playing && pos < 1000 ? 'Press Play when everybody has joined. ' : ''}The party's clock is shared. Pausing or seeking inside the player is not: open it again here to join the party's position.</p>

    {#if chooser && ext.players.length > 1}
      <div class="pick" role="dialog" aria-label="Choose a video player">
        <p class="note">Play with:</p>
        {#each ext.players as p (p.pkg)}
          <button class="opt" onclick={() => { chooser = false; void openIn(p.pkg); }}>{p.label}</button>
        {/each}
        <label class="always"><input type="checkbox" bind:checked={always} /> Always use the one I pick</label>
        <button class="opt" onclick={() => { chooser = false; }}>Cancel</button>
      </div>
    {/if}

    {#if none}
      <div class="pick" role="dialog" aria-label="No video player">
        <p class="note">No video player was found on this phone. Install one that plays any video, then press the button again:</p>
        {#each PLAYER_SUGGESTIONS as p (p.pkg)}
          <button class="opt" onclick={() => getPlayer(p.pkg)}>Get {p.label}</button>
        {/each}
      </div>
    {/if}

    {#if ext.launchError}<p class="bad">{ext.launchError}</p>{/if}
    {#if ext.last && !ext.inPlayer}
      <p class="note">{ext.ended ? 'The video ended.' : ext.last.positionMs > 0 ? `You left the player at ${clock(ext.last.positionMs)}.` : ''}</p>
      {#if ext.ended && watchTogether.hasNextTorrent}<button class="btn primary" onclick={next}>Play the next one</button>{/if}
    {/if}

    <div class="row">
      <button class="opt" aria-expanded={subsOpen} onclick={() => { subsOpen = !subsOpen; }}>
        Subtitles: {ext.subChoice === 'off' ? 'from the video or off' : langLabel(ext.subs.find(s => s.id === ext.subChoice)?.lang ?? '')}
      </button>
      {#if ext.players.length > 1}
        <label class="who">Player
          <select value={ext.playerPkg} onchange={e => ext.setPlayer(e.currentTarget.value)}>
            <option value="">Ask each time</option>
            {#each ext.players as p (p.pkg)}<option value={p.pkg}>{p.label}</option>{/each}
          </select>
        </label>
      {/if}
    </div>
    {#if subsOpen}
      <div class="pick" role="dialog" aria-label="Subtitles">
        <p class="note">The subtitles inside the video file are in the player's own menu. These are found online and sent to the player when it opens.</p>
        <button class="opt" class:sel={ext.subChoice === 'off'} onclick={() => ext.chooseSubtitle('off')}>None</button>
        {#each ext.subs as s, i (s.id)}
          {@const n = ext.subs.slice(0, i).filter(o => o.lang === s.lang).length + 1}
          <button class="opt" class:sel={ext.subChoice === s.id} onclick={() => ext.chooseSubtitle(s.id)}>
            {langLabel(s.lang)}{n > 1 ? ` #${n}` : ''}{#if s.source} <span class="src">({s.source})</span>{/if}
          </button>
        {/each}
        {#if ext.subsState === 'searching'}<p class="note">Looking for subtitles...</p>
        {:else if !ext.subs.length}<p class="note">None were found. Try the English title or IMDb id.</p>{/if}
        <form class="find" onsubmit={e => { e.preventDefault(); void ext.search(subQuery); }}>
          <input bind:value={subQuery} placeholder="Title or IMDb id (tt...)" aria-label="Search subtitles by title or IMDb id" maxlength="200" />
          <button class="opt" type="submit" disabled={!subQuery.trim() || ext.subsState === 'searching'}>Search</button>
        </form>
      </div>
    {/if}
    {/if}
  {/if}
</div>

<style>
  .ext {
    position: absolute; inset: 0; overflow-y: auto; display: flex; flex-direction: column; align-items: center;
    justify-content: center; gap: 12px; padding: 16px; color: var(--text); text-align: center;
  }
  /* Full screen: nothing around the picture, which fills the whole screen (the notch area too) */
  .ext.full { position: fixed; inset: 0; z-index: 50; background: #000; justify-content: stretch; align-items: stretch; padding: 0; gap: 0; overflow: hidden; }
  .ext.full .stage { flex: 1; width: 100%; max-width: none; height: 100%; aspect-ratio: auto; max-height: none; }
  .stage {
    width: 100%; max-width: 900px; aspect-ratio: 16 / 9; max-height: 60vh; background: #000; border-radius: 8px;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center; width: 100%; max-width: 900px; }
  .seek { flex: 1 1 140px; min-width: 120px; accent-color: var(--accent); }
  .name { margin: 0; max-width: 100%; font-weight: 600; overflow-wrap: anywhere; }
  .sub { margin: 0; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--text-dim); }
  .dim { margin: 0; font-size: 14px; color: var(--text-dim); }
  .bad { margin: 0; font-size: 14px; color: var(--danger); }
  .note { margin: 0; font-size: 12px; color: var(--text-dim); max-width: 34em; }
  .spinner { width: 40px; height: 40px; border: 3px solid var(--line); border-top-color: var(--accent); border-radius: 50%; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .big { padding: 12px 22px; font-size: 16px; }
  .party { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center; }
  .time { font-size: 13px; font-variant-numeric: tabular-nums; }
  .row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center; }
  .who { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-dim); }
  .pick {
    display: flex; flex-direction: column; gap: 4px; width: min(320px, 100%); padding: 8px; border-radius: 8px;
    background: rgba(20, 20, 24, 0.96); border: 1px solid var(--line); color: #fff; text-align: left;
  }
  .pick .note { color: inherit; opacity: 0.8; }
  .opt { text-align: left; padding: 8px 10px; border: none; border-radius: 6px; background: rgba(255, 255, 255, 0.08); color: inherit; cursor: pointer; font-size: 14px; }
  .row > .opt { background: transparent; border: 1px solid var(--line); }
  .opt:hover, .opt:focus-visible { background: rgba(255, 255, 255, 0.18); }
  .opt.sel { color: var(--accent); font-weight: 600; }
  .src { font-size: 11px; opacity: 0.65; }
  .always { display: flex; align-items: center; gap: 6px; font-size: 12px; padding: 4px 2px; }
  .find { display: flex; gap: 4px; padding-top: 4px; }
  .find input { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--line); background: rgba(255, 255, 255, 0.08); color: inherit; font-size: 13px; }
</style>
