<script lang="ts">
  import Icon from './Icon.svelte';
  import { ui } from '../lib/ui.svelte.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { soundboardLibrary as lib, type SoundboardSection, type SoundboardSong } from '../lib/soundboard-library.svelte.ts';
  import { effects as fxLib, type EffectSection } from '../lib/effects-library.svelte.ts';
  import { youtubeAudio, youtubeSearch, youtubeTrack, isSavedVideo } from '../lib/youtube-audio.ts';
  import type { YoutubeResult } from '../core/youtube-search.ts';
  import { soundboard as sb } from '../lib/soundboard.svelte.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { memberLabel, myCallIn } from '../lib/group-helpers.ts';

  // The soundboard's menu, a popup over the app above the Soundboard button. The Playlist tab holds the music added from this device
  // (a section for each folder, and Local for single files); the Effects tab holds sounds added the same way (shown as cards, each played once when clicked).
  const q = $derived(ui.soundboardMenu!);
  const W = 320;
  const left = $derived(Math.max(8, Math.min(q.x - W / 2, window.innerWidth - W - 8)));
  const bottom = $derived(Math.max(8, window.innerHeight - q.y + 8));

  // The tab lives in `ui`, so it is the same again when a window that opened over the menu is closed
  const tab = $derived(ui.soundboardTab);
  const setTab = (t: 'playlist' | 'effects') => { adding = null; ui.soundboardTab = t; };
  // The + dropdown is a popup of its own beside the menu (not inside it: a blur inside a blurred surface shows nothing), placed under the + button
  let adding = $state<{ right: number; top: number } | null>(null);

  // YouTube: the button beside + opens a search for videos (as in Watch Together); a video chosen plays as a sound of the playlist, in the same
  // player and the same stream to the call, so its name shows under my card and the controls and volume are the music's
  const canYoutube = !!youtubeAudio && !!youtubeSearch;
  let ytOpen = $state(false);
  let yQuery = $state('');
  let yResults = $state<YoutubeResult[] | null>(null);
  let yBusy = $state(false);
  let yError = $state('');
  let yRun = 0;
  async function searchYoutube() {
    const q = yQuery.trim();
    if (!q || !youtubeSearch) return;
    const run = ++yRun;
    yBusy = true; yError = ''; yResults = null;
    try {
      const r = await youtubeSearch(q);
      if (run === yRun) { yResults = r; if (!r.length) yError = `Nothing found for "${q}".`; }
    } catch (e) {
      if (run === yRun) yError = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : 'Search failed';
    } finally { if (run === yRun) yBusy = false; }
  }
  // A downloaded song: right-click offers to delete it, which deletes its file from the app's data
  const deleteMenu = (e: MouseEvent, s: SoundboardSong) => menu.show(e, [{ label: 'Delete', danger: true, action: () => void lib.deleteYoutube(s) }]);
  const playYoutube = (r: YoutubeResult) => { if (r.duration !== 'LIVE') void sb.play(youtubeTrack(r)); };

  // Who is in my call now: what I hear of the effects each of them plays has a volume and a mute of its own (kept between runs, and used for every effect
  // that person plays); my own row is only what I hear of my own effects, it does not change what the others hear. Me first. Outside a call there is only me.
  const group = $derived(groups.active);
  const call = $derived(group ? myCallIn(group) : null);
  const listeners = $derived.by(() => {
    const out: { id: number; key: string; name: string; self: boolean }[] = [];
    for (const m of call?.members ?? []) {
      const self = m.id === call!.me;
      const g = group?.members.find(x => x.key === m.key);
      out.push({ id: m.id, key: m.key, name: self ? 'You' : g ? memberLabel(g) : m.friend ? p2p.nameOf(m.friend) : m.name || 'Member', self });
    }
    if (!out.some(x => x.self)) out.unshift({ id: -1, key: '', name: 'You', self: true });
    return out.sort((a, b) => Number(b.self) - Number(a.self));
  });

  // While the Playlist is shown, look at the disk now and every moment after: music put into a folder shows up, a moved folder shows as missing
  $effect(() => {
    if (tab !== 'playlist' || !lib.supported) return;
    void lib.refresh();
    const timer = setInterval(() => void lib.refresh(), 1500);
    const onFocus = () => void lib.refresh();
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(timer); window.removeEventListener('focus', onFocus); };
  });
  // The effects are kept inside the app: they are read when the tab is shown, and again after each add or remove (nothing on the disk to watch)
  $effect(() => { if (tab === 'effects' && fxLib.supported) void fxLib.refresh(); });

  // The search under the title: every song of every section (the ones inside folders too) whose name, artist or album has all the words typed,
  // each with the artist and album (or the section it is in). A song picked here is played as the song of its own section, so when it ends the playlist goes on to the next one of
  // that section (the order is the playlist's; see soundboard.svelte.ts).
  let query = $state('');
  const found = $derived.by(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return null;
    const out: { song: SoundboardSong; where: string }[] = [];
    const seen = new Set<string>();
    const walk = (sec: SoundboardSection): void => {
      if (!sec.found) return;
      for (const s of sec.songs) {
        if (seen.has(s.path)) continue;
        const t = lib.tags[s.path];
        const hay = [s.name, t?.title, t?.artist, t?.album, t?.albumArtist].filter(Boolean).join(' ').toLowerCase();
        if (words.every(w => hay.includes(w))) { seen.add(s.path); out.push({ song: s, where: [t?.artist, t?.album || sec.name].filter(Boolean).join(' · ') }); }
      }
      for (const sub of sec.sections) walk(sub);
    };
    for (const sec of lib.sections) walk(sec);
    return out;
  });

  // A search needs the tags of every song: read them (once) when something is typed
  $effect(() => {
    if (!query.trim() && !lib.needsTags) return;
    void lib.loadTags(lib.allPaths);
  });

  async function add(kind: 'folder' | 'file') {
    adding = null;
    if (tab === 'effects') await fxLib.add(kind);
    else if (kind === 'folder') await lib.addFolder(); else await lib.addFiles();
  }
  const close = () => (ui.soundboardMenu = null);
</script>

<svelte:window onkeydown={e => { if (e.key === 'Escape') { if (adding) adding = null; else close(); } }} onresize={close} />

<!-- A section: its arrow, name and count, and (open) the music in it and the sections of the folders under it -->
{#snippet block(sec: SoundboardSection, depth: number)}
  {@const shut = lib.isCollapsed(sec.id)}
  <section class:missing={!sec.found} style:--depth={depth}>
    <h4 title={sec.kind === 'folder' ? sec.id.slice(7) : undefined} oncontextmenu={sec.kind === 'group' || sec.kind === 'youtube' ? undefined : e => menu.show(e, [{ label: 'Remove', danger: true, action: () => lib.remove(sec) }])}>
      <button class="arrow" aria-expanded={!shut} aria-label={shut ? `Open ${sec.name}` : `Close ${sec.name}`} disabled={!sec.found} onclick={() => lib.toggle(sec.id)}>
        <span class="chev" class:shut><Icon name="chevron-down" size={14} /></span>
      </button>
      <Icon name={sec.kind === 'local' ? 'volume' : sec.kind === 'group' ? 'list' : sec.kind === 'youtube' ? 'watch' : 'folder'} size={14} />
      <span class="label">{sec.name}</span>
      {#if !sec.found}<span class="flag">Not found</span>{:else}<span class="count">{sec.total}</span>{/if}
    </h4>
    {#if sec.found && !shut}
      {#if sec.songs.length}
        <ul>
          {#each sec.songs as s (s.path)}
            {@const now = sb.current?.path === s.path}
            <li class:missing={s.missing} class:current={now} title={s.path} oncontextmenu={s.youtube ? e => deleteMenu(e, s) : undefined}>
              <button class="song" disabled={s.missing || !lib.supported} aria-current={now} onclick={() => sb.play(s)}>
                <span class="label">{s.name}</span>
                {#if s.missing}<span class="flag">Not found</span>{:else if now}<span class="eq" class:paused={!sb.playing} aria-label={sb.playing ? 'Playing' : 'Paused'}><Icon name="volume" size={13} /></span>{/if}
              </button>
            </li>
          {/each}
        </ul>
      {:else if !sec.sections.length}
        <ul><li class="empty">No music in this folder</li></ul>
      {/if}
      {#each sec.sections as sub (sub.id)}{@render block(sub, depth + 1)}{/each}
    {/if}
  </section>
{/snippet}

<!-- A section of the Effects: like the playlist's, but its sounds are cards, three to a row; a click plays the sound once -->
{#snippet fxBlock(sec: EffectSection, depth: number)}
  {@const shut = fxLib.isCollapsed(sec.id)}
  <section style:--depth={depth}>
    <h4 title={sec.kind === 'folder' ? sec.name : undefined} oncontextmenu={e => menu.show(e, [{ label: 'Remove', danger: true, action: () => fxLib.removeSection(sec) }])}>
      <button class="arrow" aria-expanded={!shut} aria-label={shut ? `Open ${sec.name}` : `Close ${sec.name}`} onclick={() => fxLib.toggle(sec.id)}>
        <span class="chev" class:shut><Icon name="chevron-down" size={14} /></span>
      </button>
      <Icon name={sec.kind === 'local' ? 'volume' : 'folder'} size={14} />
      <span class="label">{sec.name}</span>
      <span class="count">{sec.total}</span>
    </h4>
    {#if !shut}
      {#if sec.sounds.length}
        <ul class="cards">
          {#each sec.sounds as s (s.path)}
            {@const now = sb.fxPlaying === s.path}
            <li class:current={now} title={s.name} oncontextmenu={e => menu.show(e, [{ label: 'Remove', danger: true, action: () => fxLib.removeSound(s) }])}>
              <button class="card" aria-label={`Play ${s.name}`} onclick={() => sb.playEffect(s)}>
                <span class="card-icon"><Icon name="volume" size={16} /></span>
                <span class="card-name">{s.name}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      {#each sec.sections as sub (sub.id)}{@render fxBlock(sub, depth + 1)}{/each}
    {/if}
  </section>
{/snippet}

<div class="catcher" role="presentation" onmousedown={close} oncontextmenu={e => { e.preventDefault(); close(); }}></div>
<div class="pop sbm" role="dialog" aria-label="Soundboard" style:left="{left}px" style:bottom="{bottom}px" style:width="{W}px">
  <div class="body">
    {#if tab === 'playlist'}
      <div class="head">
        <h3>Playlist</h3>
        <span class="tools">
        {#if canYoutube}<button class="sbm-add icon-btn" class:on={ytOpen} title="Play a YouTube video" aria-label="Play a YouTube video" aria-pressed={ytOpen} onclick={() => { adding = null; ytOpen = !ytOpen; }}><Icon name="watch" size={18} /></button>{/if}
        <button class="sbm-add icon-btn" title="Add music" aria-label="Add music" aria-expanded={!!adding} disabled={!lib.supported} onclick={e => { if (!lib.folders) { void add('file'); return; } const r = e.currentTarget.getBoundingClientRect(); adding = adding ? null : { right: window.innerWidth - r.right, top: r.bottom + 4 }; }}><Icon name="plus" size={18} /></button>
        <button class="sbm-add icon-btn" title="Soundboard settings" aria-label="Soundboard settings" disabled={!lib.supported} onclick={() => (ui.soundboardSettings = true)}><Icon name="settings" size={17} /></button>
        </span>
      </div>
      {#if ytOpen}
        <div class="searchbar">
          <input class="sbm-search" type="search" bind:value={yQuery} placeholder="Search YouTube" aria-label="Search YouTube" autocomplete="off" spellcheck="false" maxlength="200"
            onkeydown={e => { if (e.key === 'Enter') void searchYoutube(); }} />
        </div>
        <div class="list">
          {#if sb.fetching}
            <p class="note">Loading {sb.current?.name ?? 'the video'}…{#if sb.fetchPct !== null} {sb.fetchPct}%{/if}</p>
            <div class="load" class:waiting={sb.fetchPct === null} role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={sb.fetchPct ?? undefined}>
              <span style:width={sb.fetchPct === null ? null : `${sb.fetchPct}%`}></span>
            </div>
          {:else if sb.error && sb.current?.path.startsWith('yt:')}<p class="note err">{sb.error}</p>{/if}
          {#if yBusy}<p class="note">Searching…</p>{:else if yError}<p class="note err">{yError}</p>{:else if !yResults}<p class="note">Search for a video to play its sound for everyone in the call.</p>{/if}
          {#if yResults?.length}
            <ul>
              {#each yResults as r (r.id)}
                {@const now = sb.current?.path === `yt:${r.id}` || (!!sb.current && isSavedVideo(sb.current.path, r.id))}
                <li class="yt" class:current={now} title={r.title}>
                  <button class="song yt-hit" disabled={r.duration === 'LIVE'} aria-current={now} onclick={() => playYoutube(r)}>
                    <span class="yt-thumb">
                      <img src="https://i.ytimg.com/vi/{r.id}/mqdefault.jpg" alt="" loading="lazy" />
                      {#if r.duration}<span class="yt-len" class:live={r.duration === 'LIVE'}>{r.duration}</span>{/if}
                    </span>
                    <span class="yt-text">
                      <span class="yt-title">{r.title}</span>
                      <span class="where">{[r.channel, r.views].filter(Boolean).join(' · ')}</span>
                    </span>
                    {#if now}<span class="eq" class:paused={!sb.playing} aria-label={sb.playing ? 'Playing' : 'Paused'}><Icon name="volume" size={13} /></span>{/if}
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      {:else}
      <div class="searchbar">
        <input class="sbm-search" type="search" bind:value={query} placeholder="Search songs, artists, albums" aria-label="Search songs, artists, albums" autocomplete="off" spellcheck="false" disabled={!lib.supported} />
      </div>
      <div class="list">
        {#if found}
          {#if !found.length}<p class="note">Nothing found.</p>{/if}
          <ul>
            {#each found as f (f.song.path)}
              {@const now = sb.current?.path === f.song.path}
              <li class:current={now} title={f.song.path} oncontextmenu={f.song.youtube ? e => deleteMenu(e, f.song) : undefined}>
                <button class="song hit" aria-current={now} onclick={() => sb.play(f.song)}>
                  <span class="label">{f.song.name}</span>
                  <span class="where">{f.where}</span>
                  {#if now}<span class="eq" class:paused={!sb.playing} aria-label={sb.playing ? 'Playing' : 'Paused'}><Icon name="volume" size={13} /></span>{/if}
                </button>
              </li>
            {/each}
          </ul>
        {:else if !lib.supported}
          <p class="note">Adding music works in the desktop and Android apps.</p>
        {:else if !lib.sections.length}
          <p class="note">{!lib.folders ? 'No music yet. Use + to add music files from your phone.' : lib.loaded ? 'No music yet. Use + to add a folder or music files.' : 'Looking for your music…'}</p>
        {/if}
        {#if !found}{#each lib.sections as sec (sec.id)}{@render block(sec, 0)}{/each}{/if}
      </div>
      {/if}
    {:else}
      <div class="head">
        <h3>Effects</h3>
        <span class="tools">
          <input class="prange hrange" type="range" min="0" max="1" step="0.01" value={sb.fxMuteAll || sb.fxMuted ? 0 : sb.fxVolume} style:--pct="{(sb.fxMuteAll || sb.fxMuted ? 0 : sb.fxVolume) * 100}%"
            aria-label="My effects volume" title="My effects volume" oninput={e => { sb.setFxVolume(Number(e.currentTarget.value)); if (sb.fxMuteAll) sb.toggleFxMuteAll(); }} />
          <button class="sbm-add icon-btn" class:off={sb.fxMuteAll} title={sb.fxMuteAll ? 'Unmute effects' : 'Mute effects'} aria-label={sb.fxMuteAll ? 'Unmute effects' : 'Mute effects'} aria-pressed={sb.fxMuteAll} onclick={() => sb.toggleFxMuteAll()}><Icon name={sb.fxMuteAll ? 'volume-off' : 'volume'} size={17} /></button>
          <button class="sbm-add icon-btn" title="Add effects" aria-label="Add effects" aria-expanded={!!adding} disabled={!fxLib.supported} onclick={e => { if (!fxLib.folders) { void add('file'); return; } const r = e.currentTarget.getBoundingClientRect(); adding = adding ? null : { right: window.innerWidth - r.right, top: r.bottom + 4 }; }}><Icon name="plus" size={18} /></button>
        </span>
      </div>
      <div class="list">
        {#if listeners.some(u => !u.self)}
          <div class="levels" class:dim={sb.fxMuteAll}>
            {#each listeners.filter(u => !u.self) as u (u.id)}
              {@const vol = voice.memberFxMuted(u.key) ? 0 : voice.memberFxVolume(u.key)}
              <div class="prow">
                <span class="pname" title={u.name}>{u.name}</span>
                <input class="prange" type="range" min="0" max="1" step="0.01" value={vol} style:--pct="{vol * 100}%" aria-label={`Effects volume of ${u.name}`} title={`Effects volume of ${u.name}`}
                  oninput={e => voice.setMemberFxVolume(u.id, u.key, Number(e.currentTarget.value))} />
              </div>
            {/each}
          </div>
        {/if}
        {#if sb.fxError}<p class="note err">{sb.fxError}</p>{/if}
        {#if !fxLib.supported}
          <p class="note">Adding effects works in the desktop and Android apps.</p>
        {:else if !fxLib.sections.length}
          <p class="note">{!fxLib.folders ? 'No effects yet. Use + to add sound files from your phone.' : fxLib.loaded ? 'No effects yet. Use + to add a folder or sound files.' : 'Looking for your effects…'}</p>
        {/if}
        {#each fxLib.sections as sec (sec.id)}{@render fxBlock(sec, 0)}{/each}
      </div>
    {/if}
  </div>
  <div class="tabs" role="tablist">
    <button class="sbm-tab" role="tab" aria-selected={tab === 'playlist'} class:on={tab === 'playlist'} onclick={() => setTab('playlist')}>Playlist</button>
    <button class="sbm-tab" role="tab" aria-selected={tab === 'effects'} class:on={tab === 'effects'} onclick={() => setTab('effects')}>Effects</button>
  </div>
</div>
{#if adding}
  <div class="catcher inner" role="presentation" onmousedown={() => (adding = null)}></div>
  <div class="pop choose" role="menu" style:right="{adding.right}px" style:top="{adding.top}px">
    <button class="sbm-item" role="menuitem" onclick={() => add('folder')}>Add a folder</button>
    <button class="sbm-item" role="menuitem" onclick={() => add('file')}>{tab === 'effects' ? 'Add sound files' : 'Add music files'}</button>
  </div>
{/if}

<style>
  .catcher { position: fixed; inset: 0; z-index: 200; }
  .sbm { position: fixed; z-index: 201; height: min(420px, calc(100vh - 16px)); max-width: calc(100vw - 16px); display: flex; flex-direction: column; background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); overflow: hidden; }
  .body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .tools { display: inline-flex; align-items: center; gap: 2px; }
  .head { position: relative; flex: none; display: flex; align-items: center; justify-content: space-between; padding: 8px 8px 4px 14px; }
  h3 { margin: 0; font-size: 15px; font-weight: 650; }
  .catcher.inner { z-index: 202; }
  .choose { position: fixed; z-index: 203; min-width: 170px; display: flex; flex-direction: column; padding: 4px; background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); }
  .sbm-item { padding: 7px 10px; text-align: left; font-size: 13px; color: var(--text); transition: background 100ms var(--ease); }
  .sbm-item:hover { background: var(--bg-hover); }
  .searchbar { flex: none; padding: 0 8px 4px; }
  .sbm-search { box-sizing: border-box; height: 30px; padding: 0 10px; font-size: 13px; background: var(--bg-3); border: 0; }
  .song.hit { padding-left: 10px; }
  .sbm-add.on { color: var(--accent); }
  .song.yt-hit { align-items: flex-start; gap: 8px; height: auto; padding: 4px 6px; }
  .yt-thumb { position: relative; flex: none; width: 80px; height: 45px; overflow: hidden; background: var(--bg-3); }
  .yt-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .yt-len { position: absolute; right: 2px; bottom: 2px; padding: 0 3px; font-size: 10px; font-weight: 600; color: #fff; background: rgb(0 0 0 / 0.8); font-variant-numeric: tabular-nums; }
  .yt-len.live { background: #d62d20; }
  .yt-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; text-align: left; }
  .yt-title { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 13px; line-height: 1.25; }
  li.current .yt-title { color: var(--accent); font-weight: 600; }
  .yt-text .where { max-width: 100%; }
  :global(:root[data-rounded]) .yt-thumb { border-radius: var(--r-tile); }
  .where { flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--text-dim); }
  .list { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 8px 8px; }
  .note { margin: 14px 6px; font-size: 13px; color: var(--text-dim); }
  section { margin-bottom: 4px; }
  /* A section inside a section is moved in by one step */
  section :global(section) { margin-left: 14px; }
  .arrow { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; color: var(--text-dim); }
  .arrow:hover:not(:disabled) { color: var(--text); }
  .arrow:disabled { opacity: 0.35; }
  .chev { display: inline-flex; transition: transform 120ms var(--ease); }
  .chev.shut { transform: rotate(-90deg); }
  h4 { display: flex; align-items: center; gap: 6px; margin: 6px 0 2px; padding: 0 6px 0 2px; font-size: 12px; font-weight: 650; letter-spacing: 0.02em; color: var(--text-dim); }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; min-height: 28px; font-size: 13px; color: var(--text); }
  li:hover { background: var(--bg-hover); }
  li.current { background: var(--bg-active); }
  li.current .label { color: var(--accent); font-weight: 600; }
  li.empty { padding: 2px 8px 2px 44px; color: var(--text-dim); }
  li.empty:hover { background: none; }
  /* The whole row is the button that plays the song */
  .song { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; min-height: 28px; padding: 2px 8px 2px 44px; text-align: left; color: inherit; font: inherit; }
  .song:disabled { cursor: default; }
  .eq { flex: none; display: inline-flex; color: var(--accent); }
  .eq.paused { opacity: 0.45; }
  .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { flex: none; font-weight: 400; }
  .flag { flex: none; font-size: 11px; font-weight: 600; color: var(--danger); }
  section.missing h4, li.missing { color: var(--text-dim); }
  li.missing .label { text-decoration: line-through; }
  .note.err { color: var(--danger); }
  /* The download of a video's audio, under its "Loading" line */
  .load { height: 4px; margin: -8px 6px 14px; overflow: hidden; background: var(--bg-3); }
  .load span { display: block; height: 100%; background: var(--accent); transition: width 150ms linear; }
  /* How far is not known yet: a piece runs along the track */
  .load.waiting span { width: 30%; animation: load-run 1.1s ease-in-out infinite; }
  @keyframes load-run { from { transform: translateX(-100%); } to { transform: translateX(340%); } }
  :global(:root[data-rounded]) .load, :global(:root[data-rounded]) .load span { border-radius: var(--r-pill); }
  /* The effects: cards, three to a row */
  ul.cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; padding: 4px 0 6px 20px; }
  ul.cards li { display: block; min-height: 0; background: none; }
  ul.cards li:hover { background: none; }
  .card { width: 100%; min-height: 58px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 6px 4px; text-align: center; color: var(--text); background: var(--bg-3); transition: background 120ms var(--ease); }
  .card:hover:not(:disabled) { background: var(--bg-hover); }
  .card:active:not(:disabled) { background: var(--bg-active); }
  .card:disabled { cursor: default; opacity: 0.6; }
  .card-icon { display: inline-flex; color: var(--text-dim); }
  ul.cards li.current .card { background: var(--bg-active); }
  ul.cards li.current .card-icon { color: var(--accent); }
  .card-name { max-width: 100%; font-size: 12px; line-height: 1.2; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; word-break: break-word; }
  /* The sound of each person's effects, on the panel itself */
  .levels { display: flex; flex-direction: column; gap: 2px; padding: 2px 6px 6px; margin-bottom: 4px; border-bottom: 1px solid var(--line); }
  .levels.dim { opacity: 0.5; }
  .sbm-add.off { color: var(--danger); }
  .prow { display: flex; align-items: center; gap: 8px; min-height: 30px; }
  .pname { flex: none; width: 70px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
  .prange { -webkit-appearance: none; appearance: none; flex: 1; min-width: 0; height: 14px; margin: 0; cursor: pointer; background: none; }
  .prange::-webkit-slider-runnable-track { height: 4px; background: linear-gradient(to right, var(--accent) var(--pct, 0%), var(--bg-3) var(--pct, 0%)); }
  .prange::-moz-range-track { height: 4px; background: var(--bg-3); }
  .prange::-moz-range-progress { height: 4px; background: var(--accent); }
  .prange::-webkit-slider-thumb { -webkit-appearance: none; width: 10px; height: 10px; margin-top: -3px; background: var(--text); border: 0; }
  .prange::-moz-range-thumb { width: 10px; height: 10px; background: var(--text); border: 0; border-radius: 0; }
  .hrange { flex: none; width: 84px; margin-right: 4px; }
  :global(:root[data-rounded]) .card { border-radius: var(--r-item) !important; }
  /* Roundness (Settings > Appearance): the track and the thumb are rounded when the buttons are, as the seek bar's are */
  :global(:root[data-rounded]) .prange::-webkit-slider-runnable-track { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .prange::-moz-range-track, :global(:root[data-rounded]) .prange::-moz-range-progress { border-radius: var(--r-pill); }
  :global(:root[data-rounded]) .prange::-webkit-slider-thumb { border-radius: var(--r-tile); }
  :global(:root[data-rounded]) .prange::-moz-range-thumb { border-radius: var(--r-tile); }
  .tabs { flex: none; display: flex; gap: 4px; padding: 6px; border-top: 1px solid var(--line); }
  .sbm-tab { flex: 1; padding: 7px 0; font-size: 13px; color: var(--text-dim); background: var(--bg-3); transition: background 120ms var(--ease), color 120ms var(--ease); }
  .sbm-tab:hover { background: var(--bg-hover); color: var(--text); }
  .sbm-tab.on { background: var(--accent); color: var(--accent-text); }
  :global(:root[data-rounded]) .sbm-search { border-radius: var(--r-pill) !important; }
  :global(:root[data-rounded]) .sbm-tab, :global(:root[data-rounded]) .sbm-add { border-radius: var(--r-pill) !important; }
  :global(:root[data-rounded]) .sbm-item { border-radius: var(--r-item) !important; }
  :global(:root[data-rounded]) .sbm li { border-radius: var(--r-item); }
</style>
