<script lang="ts">
  import { onDestroy } from 'svelte';
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { FULL_SIZE, noteSize } from '../lib/share-screen.ts';
  import { isAndroid } from '../lib/platform.ts';
  import { share, cameraConstraints, shareSettings, SHARE_BITRATES, SHARE_HEIGHTS, SHARE_FPS, SHARE_MODES, type ShareMode, type ShareKind } from '../lib/share.svelte.ts';
  import { watchTogether, type WatchMode } from '../lib/watch-together.svelte.ts';
  import { desktop, torrentApi, torrentError, type ScreenSource } from '../lib/native.ts';
  import type { TitleResult, FoundTorrent } from '../core/search.ts';
  import type { YoutubeResult } from '../core/youtube-search.ts';
  import { parseEpisode, episodesFrom, isVideoName, MAX_LINKS, MAX_QUEUE, type TorrentInfo, type TorrentMeta } from '../core/torrent-meta.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { suggestedBitrate } from '../core/share-bitrate.ts';
  import { encodeSupport } from '../lib/encode-support.ts';
  import { PREF_MIME, PREF_NAME, swarmCarries, type ChosenCodec, type CodecPref } from '../core/codec-pref.ts';
  import { watchMemo, memoText } from '../lib/watch-memo.svelte.ts';
  let memoOpen = $state(false);
  let memoEl = $state<HTMLElement>();
  // The memo's menu grows with its records, up to half the height of this window; longer lists scroll
  let memoMax = $state(240);
  function toggleMemo() {
    memoOpen = !memoOpen;
    if (memoOpen) memoMax = Math.floor((memoEl?.closest('[aria-modal="true"]')?.clientHeight ?? 480) / 2);
  }
  import { drawRoom } from '../lib/draw-room.svelte.ts';
  import { voiceGroup } from '../lib/draw-host.ts';
  import Dropdown from './Dropdown.svelte';
  import { DRAW_PRESETS, DRAW_MIN, DRAW_MAX, clampSide, presetFor, screenSize, sizeOf } from '../lib/draw-size.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { sessions } from '../lib/session.svelte.ts';
  import { native } from '../lib/native.ts';
  import { captureSound } from '../lib/share-sound.ts';

  // Everything is chosen here, with a preview, before anything is sent: what to show, which
  // sound goes with it and the quality. In a browser, and on Wayland, the system's own dialog
  // picks the screen or window.
  // `test`: the Developer tab's test torrent. Only the Torrent together menu shows; Start hands the chosen links to `test`, to be
  // played on this computer alone: no party, no session and nothing sent to anyone.
  let { onclose, test }: { onclose: () => void; test?: (queue: TorrentMeta[], title: string) => void } = $props();
  const target = share.dialog!; // (not used by the test, which needs no session)
  // Whether this is the test is settled when the dialog opens
  // svelte-ignore state_referenced_locally
  const isTest = !!test;

  let info = $state<{ portal: boolean; audio: 'pipewire' | 'system' | 'loopback' | 'browser' | 'none'; micLabel: string }>({ portal: true, audio: desktop ? 'none' : 'browser', micLabel: '' });
  // What to show: the screen (or a window), or a camera, or watch together
  // Phones have no screen capture in the browser; there the camera is the only choice
  const canScreen = !!navigator.mediaDevices?.getDisplayMedia;
  type DialogKind = ShareKind | 'watch';
  // Each kind has its own menu (the buttons next to the microphone open them); there are no tabs
  let kind = $state<DialogKind>(isTest ? 'watch' : share.dialogKind === 'screen' && !canScreen ? 'camera' : share.dialogKind);
  let cameras = $state<MediaDeviceInfo[]>([]);
  let camera = $state('');
  // The system (Windows privacy setting, macOS permission) blocks the camera: offer to open its settings
  let cameraBlocked = $state(false);
  let sources = $state<ScreenSource[]>([]);
  let selected = $state('');
  let preview = $state.raw<MediaStream | null>(null);
  let apps = $state<string[]>([]);
  // '' none, 'all' everything, 'app:<name>' one program
  // The Sound choice is kept (Settings) and is the same next time, for groups and servers alike
  let audio = $state(store.settings.shareSound || '');
  // The applications to pick from, with the saved one even while it is not playing sound right now
  const appList = $derived(audio.startsWith('app:') && !apps.includes(audio.slice(4)) ? [...apps, audio.slice(4)] : apps);
  const saveSound = (v: string) => { store.settings.shareSound = v; store.saveSettings(); };
  let browserAudio = $state(false);
  let busy = $state(false);
  let error = $state('');
  let handedOver = false;
  let video = $state<HTMLVideoElement>();
  $effect(() => { if (video) video.srcObject = preview; });

  const fps = () => shareSettings().fps;

  // The four stream choices, each a slider over the offered values
  const modeIds = Object.keys(SHARE_MODES) as ShareMode[];
  const set = () => store.saveSettings();

  // ─── The video codec: Automatic, or one this computer can really send ───
  // What can be sent is found out once per run of the app (a small picture is sent and decoded on this computer with only that codec
  // offered, src/lib/encode-support.ts); the list fills in as the answers come. The codec chosen is always in the list.
  const CODEC_IDS: ChosenCodec[] = ['h264', 'av1', 'vp9', 'vp8'];
  let codecProbes = $state<Partial<Record<ChosenCodec, { ok: boolean; hw: boolean | null }>>>({});
  let codecChecking = $state(false);
  async function checkCodecs() {
    codecChecking = true;
    try {
      for (const id of CODEC_IDS) { const r = await encodeSupport(PREF_MIME[id]); codecProbes[id] = { ok: r.ok, hw: r.hw }; }
    } catch { /* the list stays as it is */ } finally { codecChecking = false; }
  }
  if (desktop) void checkCodecs();
  // With the swarm on only AV1 and H.264 are offered (it carries those two), and a VP9 or VP8 choice made earlier becomes Automatic
  const codecChoices = $derived(CODEC_IDS.filter(id => (codecProbes[id]?.ok || store.settings.shareCodec === id) && (!store.settings.shareSwarm || swarmCarries(id))));
  $effect(() => {
    if (store.settings.shareSwarm && !swarmCarries(store.settings.shareCodec as CodecPref)) { store.settings.shareCodec = 'auto'; store.saveSettings(); }
  });
  const codecName = (id: ChosenCodec) => `${PREF_NAME[id]}${codecProbes[id]?.hw === true ? ' (graphics chip)' : codecProbes[id]?.hw === false ? ' (processor)' : ''}`;
  const codecHelp = $derived(`The video codec for direct streams${store.settings.shareSwarm ? ' and for the swarm' : ''}. Automatic is what the app picks: the graphics chip's encoder when this computer has one, the best the processor keeps up with otherwise. Choosing a codec puts it first for every viewer; a viewer that cannot decode it still gets another one automatically. Only codecs this computer can really send are listed.${store.settings.shareSwarm ? ' "Share between viewers" is on, so only AV1 and H.264 are offered: the swarm carries those two.' : ''}`);
  const q = $derived(shareSettings());
  // Shown faintly beside the bitrate: what the Quality and FPS sliders together usually need (a hint; the limit is still the person's choice)
  // The Android capture never goes above 60 FPS (android-capture.ts), so 120 there is suggested as 60
  const suggestedFps = $derived(isAndroid() ? Math.min(q.fps, 60) : q.fps);
  const suggested = $derived(suggestedBitrate(q.height, suggestedFps, SHARE_BITRATES));

  // Watch together state
  let watchMode = $state<WatchMode>(isTest ? 3 : 1);
  // Draw Together (Settings > Add-Ons turns it on): a tab beside the modes above, with a page to draw on. It is not a party yet: the page opens
  // for the host alone.
  let drawTab = $state(false);
  // The size of the page, in pixels. It starts as the window's own size, so the page fills the window.
  const drawStart = screenSize();
  let drawW = $state(drawStart.w), drawH = $state(drawStart.h);
  const drawPreset = $derived(presetFor(clampSide(drawW), clampSide(drawH, 1080)));
  const drawSizes = $derived([
    { value: 'screen', label: 'Screen' },
    ...DRAW_PRESETS.map(p => ({ value: p.value, label: p.label })),
    { value: 'custom', label: 'Custom', disabled: true }
  ]);
  const pickDrawSize = (v: string) => { const z = sizeOf(v); if (z) { drawW = z.w; drawH = z.h; } };
  const fixDrawSize = () => { drawW = clampSide(drawW); drawH = clampSide(drawH, 1080); };
  // Turned off in Add-Ons while the menu is open: back to the first tab
  $effect(() => { if (!store.settings.drawTogether && drawTab) { drawTab = false; } });
  let youtubeUrl = $state('');
  let youtubeVideoId = $state('');
  let watchFile = $state<File | null>(null);
  let watchFileError = $state('');
  let watchTitle = $state('');
  let watchFilePreview = $state<string | null>(null);

  // Torrent together: up to MAX_LINKS links, played one after the other. Each is what was pasted, what it
  // turned out to be, and which of its files is played.
  interface Online { episode: number; torrent: TorrentMeta }
  interface TorrentSlot {
    input: string; info: TorrentInfo | null; file: number; count: number;
    // The next episodes found online (when the torrent has no more of them inside), what was not found, and how the search went
    online: Online[]; missing: number[]; searching: boolean; searchNote: string;
    // The file a search result named inside its torrent (a season pack), used once the torrent is looked up
    hint: number | null;
  }
  const newSlot = (): TorrentSlot => ({ input: '', info: null, file: 0, count: 1, online: [], missing: [], searching: false, searchNote: '', hint: null });
  const resetOnline = (slot: TorrentSlot) => { slot.online = []; slot.missing = []; slot.searchNote = ''; };
  let slots = $state<TorrentSlot[]>([newSlot()]);
  let torrentBusy = $state(false);
  const fmtSize = (n: number) => n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : `${(n / 1048576).toFixed(1)} MB`;
  const filled = $derived(slots.filter(x => x.input.trim()));
  const canAddLink = $derived(slots.length < MAX_LINKS && !!slots[slots.length - 1].input.trim());
  const needsLookup = $derived(filled.some(x => !x.info));

  // The episodes of one link: the chosen file and the ones after it that look like later episodes of the same
  // season (a season pack), and how many of them were asked for
  const episodesOf = (slot: TorrentSlot) => (slot.info ? episodesFrom(slot.info.files, slot.file) : []);
  const queuedBy = (slot: TorrentSlot) => (!slot.info ? 1 : slot.online.length ? 1 + slot.online.length : Math.max(1, Math.min(slot.count, episodesOf(slot).length)));
  const queuedTotal = $derived(filled.reduce((n, x) => n + queuedBy(x), 0));
  const maxCount = (slot: TorrentSlot) => Math.max(1, Math.min(episodesOf(slot).length, MAX_QUEUE - (queuedTotal - queuedBy(slot))));
  // Episodes that are not inside this torrent can be looked up online, when the file name says which episode it is
  const canSearchOnline = (slot: TorrentSlot) => {
    const f = slot.info?.files.find(y => y.index === slot.file);
    return !!f && !!torrentApi?.findEpisodes && episodesOf(slot).length <= 1 && parseEpisode(f.name) !== null;
  };
  const maxOnline = (slot: TorrentSlot) => Math.max(1, MAX_QUEUE - (queuedTotal - queuedBy(slot)));
  function setOnlineCount(slot: TorrentSlot, n: number) {
    slot.count = Math.max(1, Math.min(maxOnline(slot), Math.round(n) || 1));
    resetOnline(slot);
  }
  async function searchOnline(slot: TorrentSlot) {
    const api = torrentApi;
    const f = slot.info?.files.find(y => y.index === slot.file);
    if (!api || !f || slot.searching || slot.count < 2) return;
    slot.searching = true;
    resetOnline(slot);
    try {
      const r = await api.findEpisodes(f.name, slot.count - 1, [...store.settings.torrentProviders]);
      slot.online = r.episodes;
      slot.missing = r.missing;
      if (!r.episodes.length) slot.searchNote = `No later episodes of ${r.show || 'this show'} were found online.`;
      else if (r.missing.length) slot.searchNote = `Found ${r.episodes.length} of ${slot.count - 1} (${r.show}). Episode ${Math.min(...r.missing)} could not be found, so the queue stops before it.`;
      else slot.searchNote = `Found all ${r.episodes.length} (${r.show}).`;
    } catch (e) {
      slot.searchNote = torrentError(e);
    } finally {
      slot.searching = false;
    }
  }
  const setCount = (slot: TorrentSlot, n: number) => { slot.count = Math.max(1, Math.min(maxCount(slot), Math.round(n) || 1)); };
  const baseName = (path: string) => path.split('/').pop() ?? path;

  // Search: a title is looked up (films, series, anime), then the torrents of every torrent provider added in Settings > Add-Ons. Picking one
  // fills a link, which is looked up like a pasted one.
  const canSearch = !!torrentApi?.searchTitles;
  let sQuery = $state('');
  let sTitles = $state<TitleResult[] | null>(null);
  let sTitle = $state<TitleResult | null>(null);
  let sSeason = $state(1);
  let sEpisode = $state(1);
  let sFound = $state<FoundTorrent[] | null>(null);
  let sProvider = $state('');
  let sBusy = $state(false);
  let sError = $state('');
  let sRun = 0; // an answer that arrives after a newer search was started is dropped
  const sProviders = $derived([...new Set((sFound ?? []).map(f => f.provider).filter(Boolean))].sort((a, b) => a.localeCompare(b)));
  // Sorting the list: Quality, Size or Peers. A first click sorts high to low, the next on the same button flips it.
  type SortKey = 'quality' | 'size' | 'peers';
  let sSort = $state<SortKey | null>(null);
  let sDesc = $state(true);
  function toggleSort(k: SortKey) {
    if (sSort === k) sDesc = !sDesc;
    else { sSort = k; sDesc = true; }
  }
  // "2160p", "4k HDR", "1080p" -> a number to compare; nothing said sorts as 0
  function qualityRank(q: string): number {
    const l = q.toLowerCase();
    let n = 0;
    const p = /(\d{3,4})\s*p/.exec(l);
    if (/\b8k\b/.test(l)) n = 4320;
    else if (/\b(4k|uhd)\b/.test(l)) n = 2160;
    else if (p) n = Number(p[1]);
    else if (/\b(cam|ts|telesync)\b/.test(l)) n = 1;
    if (n && /hdr|dolby|\bdv\b/.test(l)) n += 0.5;
    return n;
  }
  const sortValue = (f: FoundTorrent, k: SortKey) => k === 'quality' ? qualityRank(f.quality) : k === 'size' ? f.size : f.seeders;
  const sShown = $derived.by(() => {
    const list = (sFound ?? []).filter(f => !sProvider || f.provider === sProvider);
    const k = sSort;
    if (!k) return list;
    return [...list].sort((a, b) => (sortValue(a, k) - sortValue(b, k)) * (sDesc ? -1 : 1));
  });

  async function searchTitles() {
    const api = torrentApi;
    const q = sQuery.trim();
    if (!api || !q || sBusy) return;
    const run = ++sRun;
    sBusy = true; sError = ''; sTitle = null; sFound = null; sTitles = null;
    try {
      const r = await api.searchTitles(q);
      if (run === sRun) { sTitles = r; if (!r.length) sError = `Nothing found for "${q}".`; }
    } catch (e) {
      if (run === sRun) sError = torrentError(e);
    } finally {
      if (run === sRun) sBusy = false;
    }
  }
  async function findTorrents() {
    const api = torrentApi;
    if (!api || !sTitle || sBusy) return;
    const run = ++sRun;
    sBusy = true; sError = ''; sFound = null; sProvider = '';
    try {
      // A plain copy: the page's reactive object cannot cross the bridge to the main process
      const r = await api.searchTorrents({ source: sTitle.source, id: sTitle.id, type: sTitle.type }, Number(sSeason) || 0, Number(sEpisode) || 1, [...store.settings.torrentProviders]);
      if (run === sRun) { sFound = r; if (!r.length) sError = 'No torrents were found for this one in your providers.'; }
    } catch (e) {
      if (run === sRun) sError = torrentError(e);
    } finally {
      if (run === sRun) sBusy = false;
    }
  }
  function pickTitle(t: TitleResult) {
    sTitle = t; sFound = null; sError = ''; sSeason = 1; sEpisode = 1;
    // A film has nothing more to choose
    if (t.type === 'movie') void findTorrents();
  }
  function backToTitles() { sRun++; sBusy = false; sTitle = null; sFound = null; sError = ''; }
  // The chosen torrent goes into the first empty link (a new one when all are filled) and is looked up
  function useFound(f: FoundTorrent) {
    let slot = slots.find(x => !x.input.trim());
    if (!slot) {
      if (slots.length >= MAX_LINKS) { error = `Up to ${MAX_LINKS} links can be queued`; return; }
      slots.push(newSlot());
      slot = slots[slots.length - 1];
    }
    error = '';
    slot.input = f.torrent.magnet;
    slot.info = null;
    slot.hint = f.torrent.fileIdx;
    void lookUpTorrents();
    clearSearch();
  }
  // The search is done once a torrent is chosen: the link below carries on from here
  function clearSearch() {
    sRun++;
    sBusy = false; sQuery = ''; sTitles = null; sTitle = null; sFound = null; sProvider = ''; sError = '';
  }
  const fmtCount = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

  // Looks up every link that has not been looked up yet
  async function lookUpTorrents() {
    const api = torrentApi;
    if (!api || torrentBusy) return;
    const todo = slots.map((slot, i) => ({ slot, i })).filter(x => x.slot.input.trim() && !x.slot.info);
    if (!todo.length) return;
    torrentBusy = true;
    error = '';
    const results = await Promise.allSettled(todo.map(x => api.inspect(x.slot.input)));
    results.forEach((r, n) => {
      const { slot, i } = todo[n];
      if (r.status === 'fulfilled') { slot.info = r.value; slot.file = slot.hint !== null && r.value.files.some(f => f.index === slot.hint) ? slot.hint : r.value.defaultIndex; slot.hint = null; slot.count = 1; resetOnline(slot); }
      else if (!error) error = `${slots.length > 1 ? `Link ${i + 1}: ` : ''}${torrentError(r.reason)}`;
    });
    torrentBusy = false;
  }

  // A .torrent file from this computer goes into the first empty link (a new one when all are filled)
  async function lookUpTorrentFile() {
    const api = torrentApi;
    if (!api || torrentBusy) return;
    torrentBusy = true;
    error = '';
    try {
      const info = await api.openFile();
      if (!info) return;
      let slot = slots.find(x => !x.input.trim());
      if (!slot) {
        if (slots.length >= MAX_LINKS) throw new Error(`Up to ${MAX_LINKS} links can be queued`);
        slot = newSlot();
        slots.push(slot);
        slot = slots[slots.length - 1];
      }
      slot.input = info.magnet;
      slot.info = info;
      slot.file = info.defaultIndex;
      slot.count = 1;
    } catch (e) {
      error = torrentError(e);
    } finally {
      torrentBusy = false;
    }
  }

  // A torrent that was looked up and is not going to be played is let go (unless another link uses it too)
  function releaseTorrent(info: TorrentInfo | null, keep: TorrentSlot | null) {
    if (!info || handedOver) return;
    if (slots.some(x => x !== keep && x.info?.infoHash === info.infoHash)) return;
    void torrentApi?.stop(info.infoHash).catch(() => {});
  }
  function editLink(slot: TorrentSlot) {
    releaseTorrent(slot.info, slot);
    slot.info = null;
    slot.hint = null;
    resetOnline(slot);
  }
  function removeLink(i: number) {
    const [gone] = slots.splice(i, 1);
    releaseTorrent(gone.info, null);
  }
  onDestroy(() => {
    if (handedOver) return;
    for (const hash of new Set(slots.flatMap(x => (x.info ? [x.info.infoHash] : [])))) void torrentApi?.stop(hash).catch(() => {});
  });

  // Check if watch together is ready to start
  const watchReady = $derived(
    watchMode === 1 ? !!youtubeVideoId : watchMode === 2 ? !!watchFile : filled.length > 0 && !needsLookup
  );

  let listing = $state(false);
  async function loadSources() {
    if (!desktop) return;
    listing = true;
    try {
      sources = (await desktop.screenSources(false)).sources;
    } finally {
      listing = false;
    }
    // Pictures follow when they are ready
    const pictures = new Map((await desktop.screenSources(true)).sources.map(s => [s.id, s.thumbnail]));
    sources = sources.map(s => ({ ...s, thumbnail: pictures.get(s.id) ?? s.thumbnail }));
  }
  const loadApps = async () => { if (desktop && info.audio === 'pipewire') apps = await desktop.shareAudioApps(); };

  // Several screens, and the system will not say which one it gives (Wayland): their sizes may tell them apart
  let measure = false;
  if (!isTest) void desktop?.pointerDisplays?.().then(d => (measure = d.length > 1));

  // (the test needs no screen sources, and asking for them can bring up a permission prompt)
  if (desktop && !isTest) {
    desktop.shareInfo().then(async i => {
      info = i;
      // A saved application only exists with PipeWire; without it there is nothing to pick it from
      if (audio.startsWith('app:') && i.audio !== 'pipewire') audio = '';
      loadApps();
      if (!i.portal) await loadSources();
    });
  }

  function dropPreview() {
    preview?.getTracks().forEach(t => t.stop());
    preview = null;
  }

  // Ask for the screen with the chosen frame rate; some capture back-ends (PipeWire portals, certain
  // Chromium builds) refuse a request that carries one ("Invalid capture constraints"), so a second
  // request goes out without it and the rate is applied to the track afterwards. A refusal by the
  // person is final. The Electron handler hands out the picked source once, so it is picked again.
  async function capture(sound: boolean, pick?: () => void): Promise<MediaStream> {
    const ask = (video: MediaTrackConstraints | boolean) => { pick?.(); return navigator.mediaDevices.getDisplayMedia({ video, audio: sound }); };
    let stream: MediaStream;
    try {
      // The Android capture encodes natively at the size it is asked for (there is no system picker to take it from)
      const h = shareSettings().height;
      stream = await ask(isAndroid() ? { frameRate: { ideal: fps() }, width: { ideal: Math.round(h * 16 / 9) }, height: { ideal: h } } : { frameRate: { ideal: fps() }, ...(measure && FULL_SIZE) });
    } catch (e) {
      if (['NotAllowedError', 'AbortError', 'SecurityError'].includes((e as Error).name)) throw e;
      stream = await ask(true);
    }
    if (measure) await noteSize(stream.getVideoTracks()[0]);
    for (const t of stream.getVideoTracks()) t.applyConstraints({ frameRate: { ideal: fps() } }).catch(() => {});
    return stream;
  }

  async function show(id: string) {
    error = '';
    dropPreview();
    selected = id;
    try {
      preview = await capture(false, () => desktop!.pickScreenSource(id));
    } catch (e) {
      error = `Could not capture this: ${(e as Error).message}`;
    }
  }

  // Tries from the most wished-for to the plainest request, so a camera that cannot do the chosen
  // size or frame rate (common with Windows webcams and virtual cameras) still opens. Only a refusal
  // ends it early; "not found" and "overconstrained" can come from a stale device id or from the wishes.
  async function openCamera(deviceId: string): Promise<MediaStream> {
    const wanted: MediaTrackConstraints = cameraConstraints();
    if (deviceId) wanted.deviceId = { exact: deviceId };
    else wanted.facingMode = 'user';
    const attempts: MediaStreamConstraints[] = [
      { video: wanted },
      { video: deviceId ? { deviceId: { exact: deviceId } } : true }
    ];
    if (deviceId) attempts.push({ video: true });
    let first: Error | null = null;
    let last: Error | null = null;
    for (const constraints of attempts) {
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch (e) {
        last = e as Error;
        first ??= last;
        if (['NotAllowedError', 'SecurityError'].includes(last.name)) throw last;
      }
    }
    // The first error is the one about what was asked for; the last only says the plainest ask failed too
    throw (first && first.name === 'NotReadableError' ? first : last) as Error;
  }

  const listCameras = async () => (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput' && d.deviceId);

  async function cameraError(e: Error): Promise<string> {
    const { name, message } = e;
    // Windows (and macOS) can block cameras for all desktop programs in the system settings
    const status = desktop?.cameraAccess ? await desktop.cameraAccess().catch(() => 'granted') : 'granted';
    const blocked = status === 'denied' || status === 'restricted' || (!!desktop && (name === 'NotAllowedError' || name === 'SecurityError'));
    cameraBlocked = blocked;
    const winHelp = 'Open Windows Settings > Privacy & security > Camera and turn on "Let desktop apps access your camera".';
    if (desktop && blocked) return `The system blocks the camera for apps like this one. ${navigator.userAgent.includes('Windows') ? winHelp : 'Allow it in the system privacy settings for Libertad.'}`;
    if (name === 'NotFoundError') return desktop ? `No camera was found. Check that it is plugged in and not switched off, then press "Try the camera again".${navigator.userAgent.includes('Windows') ? ' ' + winHelp : ''}` : 'No camera was found.';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return desktop ? `The camera was refused. ${navigator.userAgent.includes('Windows') ? winHelp : 'Allow it in the system privacy settings for Libertad.'}`
        : 'The camera was refused. If no question appeared, access is blocked: allow the camera for this site (the icon next to the address), and for the browser app in the phone\'s settings, then try again.';
    }
    if (name === 'NotReadableError' || name === 'AbortError') return 'The camera could not be started. Another program (a video call, OBS, a camera app) may be using it: close it and try again.';
    return `Could not open the camera (${name}): ${message}`;
  }

  async function showCamera(deviceId = camera) {
    error = '';
    cameraBlocked = false;
    dropPreview();
    try {
      // macOS asks for the camera here, once; elsewhere this only reads the system's switch
      await desktop?.cameraAccess?.().catch(() => {});
      preview = await openCamera(deviceId);
      // Names are only given out once a camera was allowed
      cameras = await listCameras();
      camera = preview.getVideoTracks()[0]?.getSettings().deviceId ?? deviceId;
    } catch (e) {
      error = await cameraError(e as Error);
      // Still show what exists, so the person can pick another camera
      cameras = await listCameras().catch(() => []);
    }
  }

  // Windows has no pop-up for desktop programs, only a switch in its settings: open that page, and
  // try again by itself when the person comes back to this window
  async function openCameraSettings() {
    await desktop?.openCameraSettings?.();
    const retry = () => { window.removeEventListener('focus', retry); if (kind === 'camera' && !preview) showCamera(''); };
    window.addEventListener('focus', retry);
    onDestroy(() => window.removeEventListener('focus', retry));
  }

  // Cameras plugged in or switched on while the dialog is open
  const onDeviceChange = async () => {
    if (kind !== 'camera') return;
    cameras = await listCameras().catch(() => cameras);
    if (!preview && cameras.length) showCamera('');
  };
  navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
  onDestroy(() => navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange));

  if (kind === 'camera') showCamera();

  // The system's or the browser's picker
  async function chooseElsewhere() {
    error = '';
    try {
      if (desktop) {
        const { sources: picked } = await desktop.screenSources(false);
        if (!picked.length) return;
        sources = picked;
        await show(picked[0].id);
      } else {
        dropPreview();
        preview = await capture(browserAudio);
      }
    } catch (e) {
      if ((e as Error).name !== 'NotAllowedError') error = `Could not capture the screen: ${(e as Error).message}`;
    }
  }

  // YouTube search: the person types a title instead of a link; choosing a result fills the link and shows its preview
  // The desktop app searches in its main process, the Android app in its Node backend
  const youtubeFind = desktop?.youtube?.search ?? native?.youtubeSearch?.bind(native);
  // The bar is always there; where this build cannot search it says so and the link box below still works
  const canSearchYoutube = true;
  let yQuery = $state('');
  let yResults = $state<YoutubeResult[] | null>(null);
  let yBusy = $state(false);
  let yError = $state('');
  let yRun = 0;
  async function searchYoutube() {
    const q = yQuery.trim();
    if (!q || yBusy) return;
    if (!youtubeFind) { yError = 'Searching is not available in this version. Paste a link below instead.'; return; }
    const run = ++yRun;
    yBusy = true; yError = ''; yResults = null;
    try {
      const r = await youtubeFind(q);
      if (run === yRun) { yResults = r; if (!r.length) yError = `Nothing found for "${q}".`; }
    } catch (e) {
      if (run === yRun) yError = torrentError(e);
    } finally {
      if (run === yRun) yBusy = false;
    }
  }
  // The result goes where a pasted link would, and the search is done
  function useYoutube(r: YoutubeResult) {
    yRun++;
    youtubeUrl = `https://www.youtube.com/watch?v=${r.id}`;
    youtubeVideoId = r.id;
    watchTitle = r.title;
    yQuery = ''; yResults = null; yError = ''; yBusy = false;
  }

  function parseYoutubeUrl() {
    const url = youtubeUrl.trim();
    let id = '';
    // Extract video ID from various YouTube URL formats
    if (url.includes('youtube.com/watch')) {
      const u = new URL(url);
      id = u.searchParams.get('v') || '';
    } else if (url.includes('youtu.be/')) {
      id = url.split('youtu.be/')[1]?.split('?')[0]?.split('&')[0] || '';
    } else if (url.includes('youtube.com/embed/')) {
      id = url.split('youtube.com/embed/')[1]?.split('?')[0]?.split('&')[0] || '';
    } else if (/^[a-zA-Z0-9_-]{11}$/.test(url)) {
      id = url; // Direct video ID
    }
    youtubeVideoId = id;
    if (id) {
      // Fetch video title
      fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`)
        .then(r => r.json())
        .then(data => { watchTitle = data.title; })
        .catch(() => { watchTitle = 'YouTube Video'; });
    } else {
      watchTitle = '';
    }
  }

  async function handleFileSelect(e: Event) {
    const input = e.target as HTMLInputElement;
    if (!input.files?.length) return;
    const file = input.files[0];
    if (!file.type.startsWith('video/')) {
      watchFileError = 'Please select a video file';
      return;
    }
    watchFile = file;
    watchFileError = '';
    watchTitle = file.name;
    await extractFirstFrame(file);
  }

  async function extractFirstFrame(file: File) {
    try {
      const videoUrl = URL.createObjectURL(file);
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;

      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => {
          video.currentTime = 0.1;
        };
        video.onseeked = () => resolve();
        video.onerror = () => reject(new Error('Failed to load video'));
        video.src = videoUrl;
      });

      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        watchFilePreview = canvas.toDataURL('image/jpeg', 0.7);
      }

      URL.revokeObjectURL(videoUrl);
    } catch (err) {
      console.error('Failed to extract first frame:', err);
      watchFilePreview = null;
    }
  }

  async function start() {
    if (kind === 'watch') {
      await startWatchTogether();
      return;
    }

    if (!preview) return;
    busy = true;
    error = '';
    let usesVirtualMic = false;
    try {
      // A camera comes without extra sound: your voice already goes through the voice chat
      if (kind === 'camera') { /* nothing to add */ }
      else if (desktop && audio && info.audio !== 'none' && info.audio !== 'browser') {
        // The same capture the screen button's menu uses to switch the sound on while sharing
        const got = await captureSound({ audio: info.audio, micLabel: info.micLabel }, audio, selected);
        usesVirtualMic = got.usesVirtualMic;
        preview.addTrack(got.track);
      }
    } catch (e) {
      error = `Could not capture the sound: ${(e as Error).message}`;
      busy = false;
      return;
    }
    // One session at a time: a Watch Together we host ends when a screen or camera starts
    // Only a file streamed from here is a picture like a share, so only that one makes way for it
    if (watchTogether.isHostWithParty && watchTogether.mode === 2) await watchTogether.end();
    handedOver = true;
    share.go(target, preview, usesVirtualMic, kind, { soundChoice: audio, sourceId: selected });
    onclose();
  }

  async function startWatchTogether() {
    console.log('[ShareDialog] startWatchTogether called, mode:', watchMode);

    if (watchMode === 1) {
      if (!youtubeVideoId) {
        error = 'Please enter a YouTube URL or video ID';
        busy = false;
        console.log('[ShareDialog] No video ID');
        return;
      }
    } else if (watchMode === 2) {
      if (!watchFile) {
        error = 'Please select a video file';
        busy = false;
        console.log('[ShareDialog] No file');
        return;
      }
    } else if (!filled.length || needsLookup) {
      error = filled.length > 1 ? 'Look up all the links first' : 'Look up a torrent first';
      busy = false;
      return;
    }

    busy = true;
    error = '';

    try {
      console.log('[ShareDialog] Preparing to start watch party');

      // Prepare file metadata for mode 2
      let fileMeta: { id: string; name: string; size: number; mimeType: string; hash: string } | undefined;
      if (watchMode === 2 && watchFile) {
        // Generate a simple hash from file name and size (in real implementation, use SHA-256)
        fileMeta = {
          id: `${watchFile.name}-${watchFile.size}-${Date.now()}`,
          name: watchFile.name,
          size: watchFile.size,
          mimeType: watchFile.type,
          hash: `${watchFile.name}-${watchFile.size}`,
        };
      }

      // Torrent together: everybody gets the magnet link and the file's number; each downloads it themselves
      // With several links they are played in the order they are listed
      let queue: TorrentMeta[] | undefined;
      if (watchMode === 3) {
        queue = filled.flatMap(x => {
          const info = x.info!;
          if (!info.files.some(y => y.index === x.file)) throw new Error('Choose a file');
          if (x.online.length) {
            const f = info.files.find(y => y.index === x.file)!;
            return [{ infoHash: info.infoHash, magnet: info.magnet, fileIdx: f.index, name: info.name, fileName: f.name, size: f.length }, ...x.online.map(o => o.torrent)];
          }
          return episodesOf(x).slice(0, queuedBy(x)).map(f => ({ infoHash: info.infoHash, magnet: info.magnet, fileIdx: f.index, name: info.name, fileName: f.name, size: f.length }));
        });
      }
      const torrent = queue?.[0];

      if (test) {
        if (!queue || !torrent) throw new Error('Look up a torrent first');
        handedOver = true;
        test(queue, torrent.fileName.split('/').pop() ?? torrent.name);
        onclose();
        return;
      }

      console.log('[ShareDialog] Calling watchTogether.start');

      // A screen or camera can go on beside a YouTube or torrent session; a file streamed from here is a picture
      // like a share, so it replaces it. Another session of our own always makes way.
      if (share.stream && watchMode === 2) share.stop();
      if (watchTogether.isHostWithParty) await watchTogether.end();

      // Start the watch party
      await watchTogether.start(watchMode, {
        videoId: watchMode === 1 ? youtubeVideoId : undefined,
        fileMeta,
        title: watchMode === 3 ? (torrent?.fileName.split('/').pop() ?? 'Torrent') : watchTitle || (watchMode === 1 ? 'YouTube Video' : watchFile?.name || 'Video'),
        torrent,
        queue,
        file: watchFile ?? undefined, // Pass the file for mode 2 streaming
      });

      console.log('[ShareDialog] Watch party started successfully');
      handedOver = true;
      onclose();
    } catch (e) {
      console.error('[ShareDialog] Error starting watch party:', e);
      error = `Failed to start watch party: ${(e as Error).message}`;
      busy = false;
    }
  }

  onDestroy(() => { if (!handedOver) dropPreview(); });
</script>

{#snippet codecPicker(id: string)}
  <label class="check" for={id} title={codecHelp}>Video codec
    <select {id} bind:value={store.settings.shareCodec} onchange={set}>
      <option value="auto">Automatic</option>
      {#each codecChoices as c (c)}<option value={c}>{codecName(c)}</option>{/each}
    </select>
    {#if codecChecking}<span class="dim">checking...</span>{/if}
  </label>
{/snippet}

<Modal title={test ? 'Torrent together (test)' : kind === 'camera' ? 'Share your camera' : kind === 'watch' ? 'Watch together' : 'Share your screen'} {onclose} width={760}>
  {#if test}<p class="help">A test: choose and look up a torrent exactly as for a party, then press Start. It plays in the preview on the Developer tab, on this computer only. Nobody is told and nothing is shared.</p>
  {:else}<p class="help">Libertad users in your channel can watch (and, with Cross-Room Watching on, other rooms too). Nothing is sent until you press Start sharing.{#if kind === 'screen'}{' '}People watching can point at your screen: they hold Shift and the right mouse button.{/if}</p>{/if}

  {#if !test}
  <div class="kinds">
    <label class="cross" title="On: people in other rooms can watch what you share and join your session. Off: only people in your own room can.">
      <input type="checkbox" bind:checked={store.settings.shareCrossRoom} onchange={() => { set(); share.applyCrossRoom(); for (const x of sessions.list) watchTogether.applyCrossRoom(x); }} />
      Enable Cross-Room Watching
    </label>
  </div>
  {/if}

  {#if !canScreen && kind === 'screen'}<p class="help">This browser cannot capture the screen (no browser on Android or iOS can). Watching other people's screens works.</p>{/if}
  {#if kind === 'camera'}
    <label for="sh-cam">Camera</label>
    <select id="sh-cam" value={camera} onchange={e => showCamera(e.currentTarget.value)} disabled={!cameras.length}>
      {#each cameras as c, i (c.deviceId)}<option value={c.deviceId}>{c.label || `Camera ${i + 1}`}</option>{:else}<option value="">{error ? 'None found' : 'Asking for the camera...'}</option>{/each}
    </select>
  {:else if kind === 'watch'}
    <!-- Watch together mode selection -->
    <div class="watch-modes" role="tablist" aria-label="Watch together mode">
      {#if !test}
        <button role="tab" aria-selected={!drawTab && watchMode === 1} class:active={!drawTab && watchMode === 1} onclick={() => { watchMode = 1; drawTab = false; error = ''; }}>YouTube together</button>
        <button role="tab" aria-selected={!drawTab && watchMode === 2} class:active={!drawTab && watchMode === 2} onclick={() => { watchMode = 2; drawTab = false; error = ''; }}>Stream from host</button>
      {/if}
      {#if torrentApi}
        <button role="tab" aria-selected={!drawTab && watchMode === 3} class:active={!drawTab && watchMode === 3} onclick={() => { watchMode = 3; drawTab = false; error = ''; }}>Torrent together</button>
      {/if}
      {#if store.settings.drawTogether && !test}
        <button role="tab" aria-selected={drawTab} class:active={drawTab} onclick={() => { drawTab = true; error = ''; }}>Draw Together</button>
      {/if}
    </div>

    {#if drawTab}
      <div class="watch-panel">
        <div class="draw-size">
          <span class="draw-size-label" id="draw-size-l">Canvas size</span>
          <div class="draw-size-row" role="group" aria-labelledby="draw-size-l">
            <input type="number" inputmode="numeric" min={DRAW_MIN} max={DRAW_MAX} step="1" bind:value={drawW} onchange={fixDrawSize} aria-label="Width in pixels" />
            <span aria-hidden="true">&times;</span>
            <input type="number" inputmode="numeric" min={DRAW_MIN} max={DRAW_MAX} step="1" bind:value={drawH} onchange={fixDrawSize} aria-label="Height in pixels" />
            <span class="draw-px">px</span>
            <div class="draw-preset"><Dropdown value={drawPreset} options={drawSizes} onchange={pickDrawSize} label="Size presets" /></div>
          </div>
        </div>
        <div class="draw-cards">
          <button class="draw-card" onclick={() => { drawRoom.start(voiceGroup(), clampSide(drawW), clampSide(drawH, 1080)); onclose(); }}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20l1-4L16 5l3 3L8 19l-4 1zM14 7l3 3" /></svg>
            <span class="draw-text"><strong>Draw On The Same Page</strong><span>One white page to draw on. Others here can join from your card.</span></span>
          </button>
        </div>
        <p class="help">For now the page opens on your computer only: nobody else sees it.</p>
      </div>
    {:else if watchMode === 1}
      <div class="watch-panel">
        {#if canSearchYoutube}
          <div class="tsearch">
            <label for="sh-ysearch">Search YouTube</label>
            <div class="torrent-row">
              <input id="sh-ysearch" type="search" bind:value={yQuery} placeholder="Search for a video" maxlength="200" disabled={busy}
                onkeydown={e => { if (e.key === 'Enter') void searchYoutube(); }} />
              <button class="btn" onclick={searchYoutube} disabled={!yQuery.trim() || yBusy || busy}>{yBusy ? 'Searching...' : 'Search'}</button>
            </div>
            {#if yError}<p class="err" role="alert">{yError}</p>{/if}
            {#if yResults?.length}
              <ul class="s-titles" aria-label="Videos found">
                {#each yResults as r (r.id)}
                  <li>
                    <button class="s-title yt-hit" onclick={() => useYoutube(r)} disabled={busy}>
                      <span class="yt-thumb">
                        <img src="https://i.ytimg.com/vi/{r.id}/mqdefault.jpg" alt="" loading="lazy" />
                        {#if r.duration}<span class="yt-len" class:live={r.duration === 'LIVE'}>{r.duration}</span>{/if}
                      </span>
                      <span class="s-text">
                        <span class="yt-title">{r.title}</span>
                        <span class="s-blurb">{[r.channel, r.views, r.published].filter(Boolean).join(' · ')}</span>
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {/if}
        <label for="sh-yt">YouTube URL or video ID</label>
        <input id="sh-yt" type="text" bind:value={youtubeUrl} placeholder="https://youtube.com/watch?v=... or video ID" oninput={parseYoutubeUrl} />
        {#if youtubeVideoId}
          <div class="yt-preview">
            <img src="https://img.youtube.com/vi/{youtubeVideoId}/mqdefault.jpg" alt="" />
            <span>{watchTitle || 'Loading title...'}</span>
          </div>
        {/if}
      </div>
    {:else if watchMode === 3}
      <div class="watch-panel">
        <div class="memo" bind:this={memoEl}>
          <button type="button" class="btn" onclick={toggleMemo} aria-expanded={memoOpen}>Memo</button>
          {#if memoOpen}
            <div class="memo-menu" role="dialog" aria-label="Memo" style:max-height="{memoMax}px">
              {#if watchMemo.records.length}
                <ul class="memo-list">
                  {#each watchMemo.records as m (m.show.toLowerCase())}
                    <li>
                      <span>{memoText(m)}</span>
                      <button type="button" class="memo-x" onclick={() => watchMemo.remove(m)} aria-label="Remove {m.show} from the memo" title="Remove"><Icon name="x" size={12} /></button>
                    </li>
                  {/each}
                </ul>
                <button type="button" class="btn" onclick={() => watchMemo.clear()}>Clear all</button>
              {:else}
                <p>Nothing saved yet.</p>
              {/if}
            </div>
          {/if}
        </div>
        {#if canSearch}
          <div class="tsearch">
            <label for="sh-search">Search for something to watch</label>
            <div class="torrent-row">
              <input id="sh-search" type="search" bind:value={sQuery} placeholder="Movie, series or anime title" maxlength="200" disabled={busy}
                onkeydown={e => { if (e.key === 'Enter') void searchTitles(); }} />
              <button class="btn" onclick={searchTitles} disabled={!sQuery.trim() || sBusy || busy}>{sBusy && !sTitle ? 'Searching...' : 'Search'}</button>
            </div>
            {#if sError}<p class="err" role="alert">{sError}</p>{/if}
            {#if sTitles?.length && !sTitle}
              <ul class="s-titles" aria-label="Titles found">
                {#each sTitles as t (t.source + t.id)}
                  <li>
                    <button class="s-title" onclick={() => pickTitle(t)} disabled={busy}>
                      {#if t.poster}<img src={t.poster} alt="" loading="lazy" />{:else}<span class="s-nopic"></span>{/if}
                      <span class="s-text">
                        <span class="s-name">{t.name}{#if t.year}<span class="s-year"> ({t.year})</span>{/if}</span>
                        <span class="s-blurb">{t.type === 'movie' ? 'Movie' : 'Series'}{t.source === 'kitsu' ? ' · Anime' : ''}{t.blurb ? ` · ${t.blurb}` : ''}</span>
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
            {#if sTitle}
              <div class="s-picked">
                <button class="btn" onclick={backToTitles} aria-label="Back to the titles found">&larr;</button>
                <strong class="s-name">{sTitle.name}{#if sTitle.year}<span class="s-year"> ({sTitle.year})</span>{/if}</strong>
              </div>
              {#if sTitle.type === 'series'}
                <div class="ep-row s-ep">
                  {#if sTitle.source === 'imdb'}
                    <label class="s-num">Season <input type="number" min="0" max="99" bind:value={sSeason} disabled={sBusy || busy} /></label>
                  {/if}
                  <label class="s-num">Episode <input type="number" min="1" max="9999" bind:value={sEpisode} disabled={sBusy || busy} /></label>
                  <button class="btn" onclick={findTorrents} disabled={sBusy || busy}>{sBusy ? 'Searching...' : 'Find torrents'}</button>
                </div>
              {/if}
              {#if sBusy}<p class="help" aria-live="polite">Searching your providers...</p>{/if}
              {#if sFound?.length}
                <div class="s-filter">
                  <label for="sh-prov">Provider</label>
                  <select id="sh-prov" bind:value={sProvider}>
                    <option value="">All providers ({sFound.length})</option>
                    {#each sProviders as p (p)}<option value={p}>{p} ({sFound.filter(f => f.provider === p).length})</option>{/each}
                  </select>
                  {#each [['quality', 'Quality'], ['size', 'Size'], ['peers', 'Peers']] as const as [k, name] (k)}
                    <button class="btn s-sort" class:on={sSort === k} onclick={() => toggleSort(k)}
                      aria-label="Sort by {name}{sSort === k ? (sDesc ? ', high to low' : ', low to high') : ''}"
                      title="Sort by {name}{sSort === k ? (sDesc ? ' (high to low)' : ' (low to high)') : ''}">{name}{#if sSort === k} {sDesc ? '\u25BC' : '\u25B2'}{/if}</button>
                  {/each}
                </div>
                <ul class="s-found" aria-label="Torrents found">
                  {#each sShown as f (f.torrent.infoHash)}
                    <li>
                      <button class="s-hit" onclick={() => useFound(f)} disabled={busy || torrentBusy}
                        title="Use this torrent">
                        <span class="s-line1">
                          {#if f.quality}<span class="s-chip">{f.quality}</span>{/if}
                          <span class="s-rel">{f.title}</span>
                        </span>
                        <span class="s-line2">
                          <span title="Seeders">&#9650; {fmtCount(f.seeders)}</span>
                          {#if f.size}<span>{fmtSize(f.size)}</span>{/if}
                          {#if f.provider}<span>{f.provider}</span>{/if}
                          {#if f.languages}<span>{f.languages}</span>{/if}
                        </span>
                      </button>
                    </li>
                  {/each}
                </ul>
                <p class="help">Pick one to put it in a link below. It is looked up like a pasted link.</p>
              {/if}
            {/if}
          </div>
        {/if}
        <label for="sh-torrent-0">Magnet link, info hash or .torrent address</label>
        {#each slots as slot, i (i)}
          <div class="torrent-row">
            <input id="sh-torrent-{i}" type="text" bind:value={slot.input} placeholder={i === 0 ? 'magnet:?xt=urn:btih:...' : `Link ${i + 1}: magnet:?xt=urn:btih:...`} disabled={torrentBusy || busy}
              aria-label={slots.length > 1 ? `Link ${i + 1}` : undefined}
              oninput={() => editLink(slot)} onkeydown={e => { if (e.key === 'Enter') void lookUpTorrents(); }} />
            {#if i === 0}
              <button class="btn" onclick={lookUpTorrents} disabled={!needsLookup || torrentBusy || busy}>{torrentBusy ? 'Looking...' : slots.length > 1 ? 'Look up all' : 'Look up'}</button>
            {:else}
              <button class="btn" onclick={() => removeLink(i)} disabled={torrentBusy || busy} aria-label="Remove link {i + 1}" title="Remove this link">&times;</button>
            {/if}
          </div>
        {/each}
        {#if canAddLink}
          <button class="btn add-link" onclick={() => slots.push(newSlot())} disabled={torrentBusy || busy} aria-label="Add another link" title="Add another link ({slots.length} of {MAX_LINKS})">+</button>
        {/if}
        <button class="btn" onclick={lookUpTorrentFile} disabled={torrentBusy || busy}>Choose a .torrent file...</button>
        <p class="help">Everybody who joins downloads the video themselves and plays it in their own player, with subtitles found for them. Joining shows their address to the other people sharing the torrent.</p>
        {#each slots as slot, i (i)}
          {#if slot.info}
            {@const eps = episodesOf(slot)}
            <span class="label">{slots.length > 1 ? `Link ${i + 1}: file to play` : 'File to play'}</span>
            <div class="torrent-files" role="radiogroup" aria-label="File to play{slots.length > 1 ? ` for link ${i + 1}` : ''}">
              {#each slot.info.files as f (f.index)}
                <label class:dim={!isVideoName(f.name)}>
                  <input type="radio" name="torrent-file-{i}" value={f.index} bind:group={slot.file} onchange={() => { slot.count = 1; resetOnline(slot); }} />
                  <span class="fname">{f.name}</span><span class="fsize">{fmtSize(f.length)}</span>
                </label>
              {/each}
            </div>
            {#if eps.length > 1}
              <div class="episodes">
                <span class="label">Episodes found in this torrent: {eps.length - 1} more after this one. How many should play?</span>
                <div class="ep-row">
                  <button class="btn" onclick={() => setCount(slot, queuedBy(slot) - 1)} disabled={queuedBy(slot) <= 1 || busy} aria-label="One episode fewer">&minus;</button>
                  <output class="ep-n" aria-live="polite">{queuedBy(slot)}</output>
                  <button class="btn" onclick={() => setCount(slot, queuedBy(slot) + 1)} disabled={queuedBy(slot) >= maxCount(slot) || busy} aria-label="One episode more">+</button>
                  <button class="btn" onclick={() => setCount(slot, maxCount(slot))} disabled={queuedBy(slot) >= maxCount(slot) || busy}>All</button>
                  <span class="ep-last">{queuedBy(slot) > 1 ? `Last: ${baseName(eps[queuedBy(slot) - 1].name)}` : 'Only the chosen file'}</span>
                </div>
              </div>
            {:else if canSearchOnline(slot)}
              <div class="episodes">
                <span class="label">This looks like one episode. How many episodes should play? The next ones are looked up online (in your torrent providers), in the same release if it has them.</span>
                <div class="ep-row">
                  <button class="btn" onclick={() => setOnlineCount(slot, slot.count - 1)} disabled={slot.count <= 1 || slot.searching || busy} aria-label="One episode fewer">&minus;</button>
                  <output class="ep-n" aria-live="polite">{slot.count}</output>
                  <button class="btn" onclick={() => setOnlineCount(slot, slot.count + 1)} disabled={slot.count >= maxOnline(slot) || slot.searching || busy} aria-label="One episode more">+</button>
                  <button class="btn" onclick={() => searchOnline(slot)} disabled={slot.count < 2 || slot.searching || busy}>{slot.searching ? 'Searching...' : 'Find episodes'}</button>
                </div>
                {#if slot.searchNote}<p class="help">{slot.searchNote}</p>{/if}
                {#if slot.online.length}
                  <ul class="ep-found">
                    {#each slot.online as o (o.episode)}<li><strong>{o.episode}</strong> {baseName(o.torrent.fileName)}</li>{/each}
                  </ul>
                {/if}
                {#if slot.count > 1 && !slot.online.length && !slot.searching && !slot.searchNote}<p class="help">Press Find episodes to look them up. Without it, only this file plays.</p>{/if}
              </div>
            {/if}
          {/if}
        {/each}
        {#if slots.length > 1}<p class="help">The links play in this order. When one has downloaded, the next starts downloading, and Next moves everybody on.</p>{/if}
      </div>
    {:else if watchMode === 2}
      <div class="watch-panel">
        <label for="sh-watch-file">Video file</label>
        <input id="sh-watch-file" type="file" accept="video/*" onchange={handleFileSelect} disabled={busy} />
        {#if watchFile}
          <div class="file-preview">
            <span class="name">{watchFile.name}</span>
            <span class="size">{(watchFile.size / 1024 / 1024).toFixed(1)} MB</span>
          </div>
        {/if}
        {#if watchFileError}<p class="err">{watchFileError}</p>{/if}
        <p class="help">Only you need the file. Your player is streamed live, so everyone can start watching right away. Lower the bitrate, quality or FPS below if viewers have a slow connection.</p>
      </div>
    {/if}
  {:else if !desktop && info.audio === 'browser'}
    <label class="check"><input type="checkbox" bind:checked={browserAudio} disabled={!!preview} /> Include sound (the browser offers what it can share, usually a tab's sound)</label>
  {/if}

  {#if kind === 'camera'}
    <!-- chosen above -->
  {:else if kind === 'watch'}
    <!-- Watch together content is shown above -->
  {:else if desktop && !info.portal}
    <div class="row head"><label for="sh-src">Screen or window</label><button class="link" onclick={loadSources}>Refresh</button></div>
    <ul class="sources" id="sh-src">
      {#each sources as s (s.id)}
        <li>
          <button class:active={selected === s.id} aria-pressed={selected === s.id} onclick={() => show(s.id)}>
            {#if s.thumbnail}<img src={s.thumbnail} alt="" />{:else}<span class="blank"></span>{/if}
            <span class="name">{s.name}</span>
          </button>
        </li>
      {:else}
        <li class="dim">{listing ? 'Looking for screens and windows...' : 'Nothing found. Try Refresh.'}</li>
      {/each}
    </ul>
  {:else}
    <div class="row"><button class="btn" onclick={chooseElsewhere}>{preview ? 'Choose another screen or window...' : 'Choose a screen or window...'}</button></div>
  {/if}

  <!-- Torrent together has nothing to preview: the torrent only starts loading after sharing starts -->
  {#if !(kind === 'watch' && (watchMode === 3 || drawTab))}
  <span class="label">Preview</span>
  <div class="preview">
    {#if kind === 'watch'}
      {#if watchMode === 1 && youtubeVideoId}
        <img src="https://img.youtube.com/vi/{youtubeVideoId}/mqdefault.jpg" alt="" />
        <div class="preview-title">{watchTitle || 'YouTube Video'}</div>
      {:else if watchMode === 2 && watchFile}
        <div class="file-preview-large">
          {#if watchFilePreview}
            <img src={watchFilePreview} alt="Video preview" class="video-preview" />
          {/if}
          <div class="file-info">
            <span class="name">{watchFile.name}</span>
            <span class="size">{(watchFile.size / 1024 / 1024).toFixed(1)} MB</span>
          </div>
        </div>
      {:else}
        <p>Nothing chosen yet</p>
      {/if}
    {:else if kind === 'camera'}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video bind:this={video} class:mirror={preview?.getVideoTracks()[0]?.getSettings().facingMode !== 'environment'} autoplay playsinline muted></video>
      {#if !preview}<p>Nothing chosen yet</p>{/if}
    {:else}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video bind:this={video} autoplay playsinline muted></video>
      {#if !preview}<p>Nothing chosen yet</p>{/if}
    {/if}
  </div>
  {/if}

  {#if desktop && kind === 'screen'}
    <div class="row">
      <div>
        <label for="sh-audio">Sound</label>
        {#if info.audio === 'pipewire'}
          <select id="sh-audio" bind:value={audio} onfocus={loadApps} onchange={e => saveSound(e.currentTarget.value)}>
            <option value="">No sound</option>
            <option value="all">Everything except Libertad</option>
            {#each appList as a (a)}<option value={`app:${a}`}>{a}</option>{/each}
          </select>
        {:else if info.audio === 'system'}
          <select id="sh-audio" bind:value={audio} onchange={e => saveSound(e.currentTarget.value)}>
            <option value="">No sound</option>
            <option value="all">Everything except Libertad</option>
          </select>
        {:else if info.audio === 'loopback'}
          <select id="sh-audio" bind:value={audio} onchange={e => saveSound(e.currentTarget.value)}>
            <option value="">No sound</option>
            <option value="all">Whole system (viewers also hear the voice chat again)</option>
          </select>
        {:else}
          <select id="sh-audio" disabled><option>Not available on this system</option></select>
        {/if}
      </div>
      <div class="toggles">
      <label class="check" title="When nothing on the screen changes for 2 seconds, only 1 frame per second is sent, which saves processor and bandwidth. The full rate is back the moment something moves.">
        <input type="checkbox" bind:checked={store.settings.shareDynamicFps} onchange={set} /> Dynamic FPS
      </label>
      <label class="check" title="Viewers pass pieces of your stream to each other, so your upload does not grow with every viewer. Each viewer is asked first, and sees the IP addresses of some other viewers. Viewers who say no, or whose app is older, get the ordinary direct stream. Experimental: not yet tested on a real network.">
        <input type="checkbox" bind:checked={store.settings.shareSwarm} onchange={set} /> Share between viewers (experimental)
      </label>
      {#if store.settings.shareSwarm}
        <label class="check" for="sh-maxv" title="The most viewers this stream takes. The sharer's upload and the added delay can lower it.">Most viewers
          <select id="sh-maxv" bind:value={store.settings.shareMaxViewers} onchange={set}>
            {#each [8, 16, 32, 64, 128, 256] as n (n)}<option value={n}>{n}</option>{/each}
          </select>
        </label>
      {/if}
      {@render codecPicker('sh-codec')}
      </div>
    </div>
  {:else if desktop && kind === 'watch' && watchMode === 2 && !drawTab}
    <!-- The same swarm and codec choices as a shared screen: they are one setting each, used by both -->
    <div class="row">
      <div class="toggles">
      <label class="check" title="Viewers pass pieces of the stream to each other, so your upload does not grow with every viewer. Each viewer is asked first, and sees the IP addresses of some other viewers. Viewers who say no, or whose app is older, get the ordinary direct stream. Experimental: not yet tested on a real network.">
        <input type="checkbox" bind:checked={store.settings.shareSwarm} onchange={set} /> Share between viewers (experimental)
      </label>
      {#if store.settings.shareSwarm}
        <label class="check" for="sh-maxv-w" title="The most viewers this stream takes. The sharer's upload and the added delay can lower it.">Most viewers
          <select id="sh-maxv-w" bind:value={store.settings.shareMaxViewers} onchange={set}>
            {#each [8, 16, 32, 64, 128, 256] as n (n)}<option value={n}>{n}</option>{/each}
          </select>
        </label>
      {/if}
      {@render codecPicker('sh-codec-w')}
      </div>
    </div>
  {:else if !desktop && kind === 'screen'}
    <div class="row">
      <label class="check" title="When nothing on the screen changes for 2 seconds, only 1 frame per second is sent. The full rate is back the moment something moves.">
        <input type="checkbox" bind:checked={store.settings.shareDynamicFps} onchange={set} /> Dynamic FPS
      </label>
    </div>
  {/if}

  <!-- A YouTube party encodes nothing; a streamed file is encoded with these -->
  {#if !(kind === 'watch' && drawTab)}
  <fieldset class="quality" disabled={kind === 'watch' && (watchMode === 1 || watchMode === 3)}>
    <div>
      <label for="sh-bitrate">Bitrate limit: {q.unlimited ? 'No limit' : `${q.bitrate} Mbit/s`}<span class="hint" title="A starting point for {q.height}p at {suggestedFps} FPS. Busy video needs more than a mostly still desktop.">suggested {suggested} Mbit/s</span></label>
      <!-- One step after the last number: No limit (stored as 0) -->
      <input id="sh-bitrate" type="range" min="0" max={SHARE_BITRATES.length} step="1" value={q.unlimited ? SHARE_BITRATES.length : SHARE_BITRATES.indexOf(q.bitrate)}
        aria-valuetext={q.unlimited ? 'No limit' : `${q.bitrate} Mbit/s`}
        oninput={e => { const i = Number(e.currentTarget.value); store.settings.shareBitrate = i >= SHARE_BITRATES.length ? 0 : SHARE_BITRATES[i]; set(); }} />
    </div>
    <div>
      <label for="sh-height">Quality: {q.height}p</label>
      <input id="sh-height" type="range" min="0" max={SHARE_HEIGHTS.length - 1} step="1" value={SHARE_HEIGHTS.indexOf(q.height)}
        oninput={e => { store.settings.shareHeight = SHARE_HEIGHTS[Number(e.currentTarget.value)]; set(); }} />
    </div>
    <div>
      <label for="sh-fps">FPS: {q.fps}</label>
      <input id="sh-fps" type="range" min="0" max={SHARE_FPS.length - 1} step="1" value={SHARE_FPS.indexOf(q.fps)}
        oninput={e => { store.settings.shareFps = SHARE_FPS[Number(e.currentTarget.value)]; set(); }} />
    </div>
    <div>
      <label for="sh-mode">Mode: {SHARE_MODES[q.mode]}</label>
      <input id="sh-mode" type="range" min="0" max={modeIds.length - 1} step="1" value={modeIds.indexOf(q.mode)}
        oninput={e => { store.settings.shareMode = modeIds[Number(e.currentTarget.value)]; set(); }} />
    </div>
    {#if kind === 'watch' && (watchMode === 1 || watchMode === 3)}<p class="help">These apply to screen, camera and file streaming, not to YouTube or torrents.</p>{/if}
  </fieldset>
  {/if}

  {#if error}<p class="err">{error}</p>{/if}
  {#if kind === 'camera' && error}<div class="row">
    {#if cameraBlocked && desktop?.openCameraSettings}<button class="btn primary" onclick={openCameraSettings}>Open camera settings</button>{/if}
    <button class="btn" onclick={() => showCamera()}>Try the camera again</button>
  </div>{/if}

  {#snippet footer()}
    <button class="btn" onclick={onclose}>{kind === 'watch' && drawTab ? 'Close' : 'Cancel'}</button>
    {#if !(kind === 'watch' && drawTab)}
      <button class="btn primary" disabled={(kind === 'watch' ? !watchReady : !preview) || busy} onclick={start}>{busy ? 'Starting...' : test ? 'Start test' : 'Start sharing'}</button>
    {/if}
  {/snippet}
</Modal>

<svelte:window onmousedown={e => { if (memoOpen && memoEl && !memoEl.contains(e.target as Node)) memoOpen = false; }} />

<style>
  .memo { position: relative; display: flex; justify-content: flex-end; margin-bottom: 10px; }
  .memo-menu { position: absolute; top: calc(100% + 4px); right: 0; z-index: 20; min-width: 220px; max-width: 320px; padding: 10px; display: flex; flex-direction: column; gap: 8px; align-items: flex-start; background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); }
  .memo-menu { max-width: 360px; overflow: hidden; }
  .memo-menu p { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
  /* Grows with its lines; the menu's own limit (half this window) makes it scroll */
  .memo-list { list-style: none; margin: 0; padding: 0; align-self: stretch; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
  .memo-list li { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; font-size: 13px; overflow-wrap: anywhere; }
  .memo-x { flex: none; display: flex; padding: 3px; border: none; background: transparent; color: inherit; opacity: 0.6; cursor: pointer; }
  .memo-x:hover, .memo-x:focus-visible { opacity: 1; }
  .yt-hit { align-items: flex-start; }
  .yt-thumb { position: relative; flex: none; width: 96px; height: 54px; border-radius: 4px; overflow: hidden; background: var(--line); }
  .s-title .yt-thumb img { width: 100%; height: 100%; border-radius: 0; object-fit: cover; display: block; }
  .yt-len { position: absolute; right: 3px; bottom: 3px; padding: 0 4px; border-radius: 3px; font-size: 11px; font-weight: 600; color: #fff; background: rgba(0, 0, 0, 0.8); font-variant-numeric: tabular-nums; }
  .yt-len.live { background: #d62d20; }
  .yt-title { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-weight: 600; line-height: 1.25; }
  .tsearch { margin-bottom: 14px; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
  .tsearch .torrent-row input { flex: 1; min-width: 0; }
  .s-titles, .s-found { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; max-height: 240px; overflow-y: auto; border: 1px solid var(--line); border-radius: 6px; }
  .s-title, .s-hit { display: flex; gap: 10px; align-items: center; width: 100%; padding: 6px 8px; text-align: left; border-radius: 0; }
  .s-title:hover:not(:disabled), .s-hit:hover:not(:disabled) { background: var(--hover, rgba(127, 127, 127, 0.14)); }
  .s-title img, .s-nopic { flex: none; width: 34px; height: 50px; border-radius: 3px; object-fit: cover; background: var(--line); }
  .s-text { display: flex; flex-direction: column; min-width: 0; flex: 1; }
  .s-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .s-year { font-weight: 400; color: var(--text-dim); }
  .s-blurb { font-size: 12px; color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .s-picked { display: flex; align-items: center; gap: 8px; margin-top: 8px; min-width: 0; }
  .s-ep { margin-top: 8px; }
  .s-num { display: flex; align-items: center; gap: 6px; font-size: 13px; }
  .s-num input { width: 64px; }
  .s-filter { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
  .s-filter select { flex: 1; min-width: 0; }
  .s-sort { flex: none; white-space: nowrap; }
  .s-sort.on { border-color: var(--accent); color: var(--accent); }
  .s-hit { flex-direction: column; align-items: stretch; gap: 2px; }
  .s-line1 { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .s-rel { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .s-chip { flex: none; font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 4px; background: var(--accent); color: var(--accent-text, #fff); }
  .s-line2 { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
  .torrent-row { display: flex; gap: 6px; margin-bottom: 6px; }
  .episodes { margin-top: 8px; }
  .ep-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .ep-found { list-style: none; margin: 6px 0 0; padding: 0; font-size: 12px; color: var(--text-dim); }
  .ep-found li { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ep-n { min-width: 28px; text-align: center; font-weight: 600; font-variant-numeric: tabular-nums; }
  .ep-last { font-size: 12px; color: var(--text-dim); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .add-link { display: flex; margin-bottom: 8px; min-width: 40px; }
  .torrent-row input { flex: 1; min-width: 0; }
  .torrent-files { display: flex; flex-direction: column; max-height: 160px; overflow-y: auto; border: 1px solid var(--line); border-radius: 6px; }
  .torrent-files label { display: flex; gap: 8px; align-items: center; padding: 4px 8px; cursor: pointer; }
  .torrent-files label.dim { opacity: 0.55; }
  .torrent-files .fname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .torrent-files .fsize { font-size: 12px; opacity: 0.7; font-variant-numeric: tabular-nums; }
  .help { margin: 8px 0 0; font-size: 13px; color: var(--text-dim); }
  .kinds { display: flex; margin-top: 8px; padding-bottom: 8px; border-bottom: 1px solid var(--line); }
  .kinds .cross {  align-self: center; display: flex; align-items: center; gap: 6px; font-size: 0.85em; color: var(--text-dim); white-space: nowrap; cursor: pointer; }
  .row { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
  .row.head { justify-content: space-between; margin-top: 0; }
  .row > div { flex: 1; min-width: 0; }
  .row > .toggles { align-self: flex-end; }
  .toggles { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding-bottom: 7px; }
  .toggles .check { margin-top: 6px; }
  .quality { border: 0; margin: 12px 0 0; padding: 0; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .quality > div { width: 100%; }
  .quality input[type=range] { width: 100%; }
  .quality:disabled { opacity: 0.5; }
  .hint { margin-left: 10px; font-size: 12px; font-weight: 400; opacity: 0.5; }
  .label { display: block; font-size: 13px; font-weight: 600; color: var(--text-dim); margin: 16px 0 6px; }
  .link { color: var(--link); font-size: 13px; margin-top: 8px; }
  .sources { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; max-height: 190px; overflow-y: auto; }
  .sources button { width: 100%; display: flex; flex-direction: column; gap: 4px; padding: 6px; text-align: left; border: 1px solid var(--line); background: var(--bg-0); }
  .sources button:hover { border-color: var(--text-faint); }
  .sources button.active { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
  img, .blank { width: 100%; aspect-ratio: 16 / 9; object-fit: contain; background: #000; display: block; }
  .name { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .preview { position: relative; background: #000; aspect-ratio: 16 / 9; max-height: 240px; margin: 0 auto; width: 100%; }
  .preview video { width: 100%; height: 100%; object-fit: contain; display: block; }
  /* Your own camera as a mirror shows you; a camera facing away is left as it is */
  .preview video.mirror { transform: scaleX(-1); }
  .preview p { position: absolute; inset: 0; margin: 0; display: flex; align-items: center; justify-content: center; color: #aaa; font-size: 13px; }
  .check { display: flex; align-items: center; gap: 8px; text-transform: none; font-weight: 400; letter-spacing: 0; font-size: 14px; color: var(--text); margin-top: 12px; }
  .dim { color: var(--text-dim); font-size: 13px; }
  .err { color: var(--danger); font-size: 13px; margin: 10px 0 0; }

  /* Watch together styles */
  .watch-modes { display: flex; gap: 2px; margin-top: 8px; border-bottom: 1px solid var(--line); }
  .watch-modes button { padding: 6px 14px; color: var(--text-dim); font-weight: 600; font-size: 13px; }
  .watch-modes button.active { color: var(--text); box-shadow: inset 0 -2px 0 var(--accent); }
  .watch-panel { margin-top: 12px; }
  .draw-size { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
  .draw-size-label { font-size: 13px; color: var(--text-dim); }
  .draw-size-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .draw-size-row input { width: 96px; font-variant-numeric: tabular-nums; }
  .draw-px { color: var(--text-dim); font-size: 12px; }
  .draw-preset { width: 140px; }
  .draw-cards { display: flex; flex-wrap: wrap; gap: 10px; }
  .draw-card { flex: 1 1 260px; display: flex; align-items: center; gap: 14px; padding: 16px; text-align: left; color: var(--text); background: var(--bg-3); border: 1px solid var(--line); cursor: pointer; transition: background 120ms var(--ease), border-color 120ms var(--ease); }
  .draw-card:hover { background: var(--bg-hover); border-color: var(--accent); }
  .draw-card svg { flex: none; color: var(--accent); }
  .draw-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .draw-text span { font-size: 12px; color: var(--text-dim); }
  .watch-panel label { display: block; font-size: 13px; font-weight: 600; color: var(--text-dim); margin-bottom: 6px; }
  .watch-panel input[type="text"] { width: 100%; padding: 8px 10px; border: 1px solid var(--line); background: var(--bg-0); color: var(--text); font-size: 13px; }
  .watch-panel input[type="text"]:focus { outline: none; border-color: var(--accent); }
  .watch-panel input[type="file"] { display: block; width: 100%; padding: 8px 0; }
  .yt-preview { display: flex; align-items: center; gap: 12px; margin-top: 12px; padding: 8px; background: var(--bg-0); border: 1px solid var(--line); }
  .yt-preview img { width: 160px; height: 90px; object-fit: cover; }
  .file-preview { display: flex; align-items: center; gap: 12px; margin-top: 8px; padding: 8px; background: var(--bg-0); border: 1px solid var(--line); }
  .file-preview .name { font-weight: 500; }
  .file-preview .size { color: var(--text-dim); font-size: 13px; }
  .preview img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .preview-title { position: absolute; bottom: 0; left: 0; right: 0; padding: 12px; background: linear-gradient(to top, rgba(0,0,0,0.8), transparent); color: #fff; font-size: 13px; font-weight: 500; }
  .file-preview-large { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0; width: 100%; height: 100%; }
  .file-preview-large .video-preview { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  .file-preview-large .file-info { position: absolute; bottom: 0; left: 0; right: 0; padding: 12px; background: linear-gradient(to top, rgba(0,0,0,0.9), rgba(0,0,0,0.6) 60%, transparent); display: flex; flex-direction: column; gap: 4px; }
  .file-preview-large .name { color: #fff; font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file-preview-large .size { color: rgba(255,255,255,0.8); font-size: 13px; }
</style>
