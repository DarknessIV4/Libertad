<script lang="ts">
  import { limitFrom, cleanLimit, formatSize } from '../core/file-size.ts';
  import { onMount } from 'svelte';
  import { store, THEMES, type ThemeId } from '../lib/settings.svelte.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { sessions } from '../lib/session.svelte.ts';
  import { sounds } from '../lib/audio/sounds.svelte.ts';
  import { MAIN, CONNECTION, DISCONNECTION, ADVANCED } from '../lib/audio/sound-rows.ts';
  import { devices } from '../lib/devices.svelte.ts';
  import { youtubeAccount as yt } from '../lib/youtube-account.svelte.ts';
  import { native, desktop } from '../lib/native.ts';
  import { isAndroid } from '../lib/platform.ts';
  import { previewMode } from '../lib/preview.ts';
  import { PUBLIC_STUN } from '../core/ice-diagnose.ts';
  import { parseBootstrap } from '../core/bootstrap.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { pushUpdateSource } from '../lib/addons-sync.ts';
  import { DEFAULT_UPDATE_URL, cleanUpdateUrl, resolveUpdateSource } from '../core/addons.ts';
  import Icon from './Icon.svelte';
  import Dropdown from './Dropdown.svelte';

  // Opens the page where a setting lives (for the ones that need more than a switch)
  let { goto }: { goto: (tab: string) => void } = $props();

  const s = store.settings;
  const vs = voice.settings;
  const save = () => store.saveSettings();

  type Opt = { value: string; label: string };
  // A slider that belongs to a switch: drawn inside the switch's card, only while it is on
  type Slider = { id: string; label: string; min: number; max: number; step: number; value: () => number; set: (n: number) => void; fmt: (n: number) => string };
  type Item = {
    id: string; label: string; section: string; note?: string; keywords?: string;
    kind: 'toggle' | 'select' | 'text' | 'link';
    checked?: () => boolean; toggle?: (on: boolean) => void;
    value?: () => string; options?: () => Opt[]; choose?: (v: string) => void;
    disabled?: () => boolean; show?: () => boolean; tab?: string;
    // text: what the box holds, and what to do with what was typed (it returns what is wrong with it, if anything)
    text?: () => string; commit?: (v: string) => string | void | Promise<string | void>;
    multiline?: boolean; number?: boolean; placeholder?: string;
    sliders?: () => Slider[];
  };

  // ─── Desktop system settings: read when the page opens, same calls as the System tab ───
  let hw = $state(true), hwStarted = $state(true), gpu = $state('auto'), gpuStarted = $state('auto');
  let gpus = $state<{ id: string; label: string; kind: string }[]>([]);
  let autoUpdate = $state(true), throttle = $state(true), startup = $state(false);
  let displayChoice = $state(false), display = $state<'x11' | 'wayland'>('x11'), displayStarted = $state<'x11' | 'wayland'>('x11');
  let sysError = $state('');
  onMount(() => {
    if (!desktop) return;
    desktop.system.get().then(i => {
      hw = hwStarted = i.hardwareAcceleration; gpu = gpuStarted = i.gpu ?? 'auto'; gpus = i.gpus ?? [];
      autoUpdate = i.autoUpdate; throttle = i.throttleWhenHidden; startup = i.launchOnStartup;
      displayChoice = !!i.displayServer;
      if (i.displayServer) { display = i.displayServer.choice; displayStarted = i.displayServer.running; }
    }).catch(() => {});
  });
  async function sys(call: () => Promise<unknown>, undo: () => void) {
    sysError = '';
    try { await call(); } catch (e) { undo(); sysError = `Could not save: ${(e as Error).message}`; }
  }
  const needsRestart = $derived(hw !== hwStarted || gpu !== gpuStarted || display !== displayStarted);

  function setForceTcp(on: boolean) {
    voice.update({ forceTcp: on });
    for (const x of sessions.list) if (x.client) x.client.forceTcp = on;
  }

  // Relaying is one switch for both kinds (as in Networking)
  const relayOn = () => s.relayForOthers || s.groupRelayHelp;
  const stunValue = () => (PUBLIC_STUN.some(p => p.url === s.stunServer) || !s.stunServer.trim() ? s.stunServer : 'custom');

  // A number typed into a box: whole, and kept between its limits
  const whole = (v: string, max: number) => Math.min(max, Math.max(0, Math.round(Number(v)) || 0));
  const relaySynced = () => relayOn() && s.relaySync !== false;
  let problems = $state<Record<string, string>>({});
  async function commitText(i: Item, el: HTMLInputElement | HTMLTextAreaElement) {
    problems[i.id] = (await i.commit!(el.value)) || '';
    el.value = i.text!();
  }

  const vsl = (id: string, label: string, min: number, max: number, step: number, key: keyof typeof vs, fmt: (n: number) => string): Slider =>
    ({ id, label, min, max, step, value: () => Number(vs[key]), set: n => voice.update({ [key]: n } as never), fmt });
  const noiseSliders = (): Slider[] =>
    vs.noiseEngine === 'rnnoise' ? [vsl('ns', 'Strength', 0, 100, 5, 'rnnoiseStrength', n => `${n}%`)]
    : vs.noiseEngine === 'speex' ? [vsl('ns', 'Noise reduction', -60, -5, 1, 'speexLevel', n => `${-n} dB`)]
    : [vsl('ns', 'Noise reduction, up to', 6, 100, 1, 'dfLevel', n => `${n} dB`)];
  const enhanceSliders = (): Slider[] => [
    vsl('lo', 'Low cut', 60, 200, 5, 'enhLowCut', n => `${n} Hz`),
    vsl('mud', 'Less muddiness', 0, 6, 0.5, 'enhMud', n => `${n} dB`),
    vsl('clar', 'Clarity', 0, 8, 0.5, 'enhClarity', n => `+${n} dB`),
    vsl('comp', 'Evening out', 0, 100, 5, 'enhComp', n => `${n}%`),
    vsl('tgt', 'Target level', -35, -12, 1, 'enhTarget', n => `${n} dB`),
    vsl('boost', 'Most it may raise', 0, 30, 1, 'enhBoost', n => `${n} dB`)
  ];

  const V = 'Voice & Sounds';
  const items: Item[] = [
    // Voice
    { id: 'v-in', label: 'Microphone', section: V, kind: 'select', value: () => vs.inputDevice, options: () => voice.inputDevices.length ? voice.inputDevices.map(d => ({ value: d.id, label: d.label })) : [{ value: 'default', label: 'System default' }], choose: v => voice.update({ inputDevice: v }) },
    { id: 'v-out', label: 'Speakers / headphones', section: V, kind: 'select', value: () => vs.outputDevice, options: () => voice.outputDevices.length ? voice.outputDevices.map(d => ({ value: d.id, label: d.label })) : [{ value: 'default', label: 'System default' }], choose: v => voice.update({ outputDevice: v }) },
    { id: 'v-mode', label: 'Transmit mode', section: V, kind: 'select', keywords: 'push to talk voice activity always on', value: () => vs.mode, options: () => [{ value: 'vad', label: 'Voice activity' }, { value: 'ptt', label: 'Push to talk' }, { value: 'continuous', label: 'Always on' }], choose: v => voice.update({ mode: v as typeof vs.mode }) },
    { id: 'v-det', label: 'Voice detection', section: V, kind: 'select', value: () => vs.detector, show: () => vs.mode === 'vad', options: () => [{ value: 'standard', label: 'Standard' }, { value: 'gate', label: 'Noise gate' }, { value: 'rnnoise', label: 'RNNoise probability' }, { value: 'silero', label: 'Silero VAD' }], choose: v => voice.update({ detector: v as typeof vs.detector }) },
    { id: 'v-rel', label: 'Give the microphone back while muted', section: V, kind: 'toggle', checked: () => vs.releaseMicMuted, toggle: on => voice.update({ releaseMicMuted: on }) },
    { id: 'v-ns', label: 'Noise suppression', section: V, kind: 'toggle', checked: () => vs.noiseSuppression, toggle: on => voice.update({ noiseSuppression: on }), sliders: noiseSliders },
    { id: 'v-nse', label: 'Noise suppression engine', section: V, kind: 'select', disabled: () => !vs.noiseSuppression, value: () => vs.noiseEngine, options: () => [{ value: 'speex', label: 'Speex: Lightest' }, { value: 'rnnoise', label: 'RNNoise: Medium' }, { value: 'deepfilter', label: 'DeepFilterNet3: Heaviest' }], choose: v => voice.update({ noiseEngine: v as typeof vs.noiseEngine }) },
    { id: 'v-enh', label: 'Enhance voice', section: V, kind: 'toggle', note: 'With DeepFilterNet3', show: () => vs.noiseEngine === 'deepfilter', sliders: enhanceSliders, disabled: () => !vs.noiseSuppression, checked: () => vs.enhance, toggle: on => voice.update({ enhance: on }) },
    { id: 'v-echo', label: 'Echo cancellation', section: V, kind: 'toggle', note: 'For speakers instead of headphones', checked: () => vs.echoCancellation, toggle: on => voice.update({ echoCancellation: on }) },
    { id: 'v-agc', label: 'Automatic gain control', section: V, kind: 'toggle', checked: () => vs.autoGainControl, toggle: on => voice.update({ autoGainControl: on }) },
    { id: 'v-frame', label: 'Audio per packet', section: V, kind: 'select', value: () => String(vs.frameMs), options: () => [{ value: '10', label: '10 ms (lowest latency)' }, { value: '20', label: '20 ms (recommended)' }, { value: '40', label: '40 ms' }, { value: '60', label: '60 ms (least bandwidth)' }], choose: v => voice.update({ frameMs: Number(v) as 10 | 20 | 40 | 60 }) },
    { id: 'v-tcp', label: 'Send voice over TCP only', section: V, kind: 'toggle', note: 'For networks that block or mangle UDP', checked: () => vs.forceTcp, toggle: setForceTcp },
    // Sounds
    { id: 'snd-all', label: 'Play sounds for all events', section: 'Sounds', kind: 'toggle', checked: () => sounds.settings.enabled, toggle: on => sounds.update({ enabled: on }) },
    ...([['Main', MAIN], ['Connection', CONNECTION], ['Disconnection', DISCONNECTION], ...ADVANCED.map(g => [g.title, g.rows] as const)] as const).flatMap(([group, rows]) =>
      rows.map(r => ({
        id: `snd-${r.ids[0]}`, section: 'Sounds', kind: 'toggle' as const, keywords: 'sound notification',
        label: group === 'Main' || group === 'You' || group === 'Chat' || group === 'Connection' && r.ids[0] === 'connectionLost' || group === 'Channels' ? `Sound: ${r.name}` : `Sound: ${group} ${r.name}`,
        disabled: () => !sounds.settings.enabled,
        checked: () => sounds.isOn(r.ids[0]), toggle: (on: boolean) => sounds.setGroupOn(r.ids, on)
      }))),
    // Appearance
    { id: 'ap-theme', label: 'Color scheme', section: 'Appearance', kind: 'select', keywords: 'theme dark light', value: () => s.theme, options: () => THEMES.map(t => ({ value: t.id, label: t.name })), choose: v => { s.theme = v as ThemeId; save(); } },
    { id: 'ap-if', label: 'Interface', section: 'Appearance', kind: 'select', value: () => s.interface ?? 'standard', options: () => [{ value: 'standard', label: 'Standard' }, { value: 'rooms', label: 'Rooms' }], choose: v => { s.interface = v as 'standard' | 'rooms'; save(); } },
    { id: 'ap-sync', label: 'Sync transparency sliders', section: 'Appearance', kind: 'toggle', keywords: 'glass', checked: () => s.glassSync, toggle: on => { s.glassSync = on; save(); } },
    { id: 'ap-round', label: 'Rounded edges', section: 'Appearance', kind: 'toggle', checked: () => s.rounded, toggle: on => { s.rounded = on; save(); },
      sliders: () => [{ id: 'round', label: 'Roundness', min: 0, max: 200, step: 1, value: () => s.roundness, set: n => { s.roundness = n; save(); }, fmt: n => `${n}%` }] },
    { id: 'ap-lite', label: 'Simplify the look while streaming', section: 'Appearance', kind: 'toggle', keywords: 'blur glass stream gif background performance', checked: () => s.streamLite === true, toggle: on => { s.streamLite = on; save(); } },
    // Experience
    { id: 'ex-hints', label: 'Show hints on hover', section: 'Experience', kind: 'toggle', keywords: 'tooltips', checked: () => s.hints, toggle: on => { s.hints = on; save(); } },
    { id: 'ex-gsc', label: 'Shortcuts work in the background', section: 'Experience', kind: 'toggle', keywords: 'keyboard global', checked: () => s.shortcutsGlobal, toggle: on => { s.shortcutsGlobal = on; save(); } },
    { id: 'ex-start', label: 'Connect to the last channel on startup', section: 'Experience', kind: 'toggle', checked: () => s.connectOnStart, toggle: on => { s.connectOnStart = on; save(); } },
    // Networking
    { id: 'nw-stun', label: 'STUN server', section: 'Networking', kind: 'select', keywords: 'screen sharing', value: stunValue,
      options: () => [{ value: '', label: 'None (same network only)' }, ...PUBLIC_STUN.map(p => ({ value: p.url, label: p.name })), ...(stunValue() === 'custom' ? [{ value: 'custom', label: 'Another server (set in Networking)' }] : [])],
      choose: v => { if (v !== 'custom') { s.stunServer = v; save(); } } },
    { id: 'nw-backup', label: 'Try backup STUN servers', section: 'Networking', kind: 'toggle', disabled: () => !s.stunServer.trim(), checked: () => s.stunBackup, toggle: on => { s.stunBackup = on; save(); } },
    { id: 'nw-relay', label: 'Relay for others', section: 'Networking', kind: 'toggle', keywords: 'swarm cascade', checked: relayOn, toggle: on => { s.relayForOthers = on; s.groupRelayHelp = on; save(); } },
    { id: 'nw-sync', label: 'Sync the swarm and cascade limits', section: 'Networking', kind: 'toggle', show: relayOn, checked: () => s.relaySync !== false, toggle: on => { if (!on) s.groupRelayMaxUploadKbps = s.relayMaxUploadKbps; s.relaySync = on; save(); } },
    { id: 'nw-match', label: "Follow the host's bitrate for shared streams", section: 'Networking', kind: 'toggle', show: relayOn, checked: () => s.swarmMatchHost, toggle: on => { s.swarmMatchHost = on; save(); } },
    { id: 'nw-auto', label: 'Download files by themselves', section: 'Networking', kind: 'select', keywords: 'chat files', value: () => String(s.autoDownload),
      options: () => [{ value: '0', label: 'Never, only when clicked' }, { value: '5', label: 'Up to 5 MB' }, { value: '20', label: 'Up to 20 MB' }, { value: '100', label: 'Up to 100 MB' }, { value: '500', label: 'Up to 500 MB' }], choose: v => { s.autoDownload = Number(v); save(); } },
    { id: 'nw-maxfile', label: 'Largest file to send', section: 'Networking', kind: 'text', keywords: 'chat files groups limit size', placeholder: '100 GB', text: () => formatSize(cleanLimit(s.maxFileSize)), commit: v => { const r = limitFrom(v); if (r) { s.maxFileSize = r.bytes; save(); } } },
    { id: 'nw-thumb', label: 'Send a preview picture with pictures and videos', section: 'Networking', kind: 'toggle', checked: () => s.sendThumbnails, toggle: on => { s.sendThumbnails = on; save(); } },
    { id: 'nw-lp', label: 'Link previews', section: 'Networking', kind: 'select', value: () => previewMode(), options: () => [{ value: 'direct', label: 'Fetched by this computer' }, { value: 'off', label: 'Off' }], choose: v => { s.linkPreviews = v as typeof s.linkPreviews; save(); } },
    { id: 'nw-yt', label: 'YouTube links', section: 'Networking', kind: 'select', value: () => s.youtube, options: () => [{ value: 'off', label: 'Plain links' }, { value: 'click', label: 'Player card, loads when clicked' }, { value: 'thumbnail', label: 'Player card with thumbnail' }], choose: v => { s.youtube = v as typeof s.youtube; save(); } },
    { id: 'nw-stun-custom', label: 'STUN server address', section: 'Networking', kind: 'text', show: () => stunValue() === 'custom', placeholder: 'stun.example.com:3478', text: () => s.stunServer, commit: v => { s.stunServer = v.trim(); save(); } },
    { id: 'nw-relay-server', label: 'Relay server (optional)', section: 'Networking', kind: 'text', keywords: 'turn', placeholder: 'https://voice.example.com  or  turn:user:password@host:3478', text: () => s.relayServer, commit: v => { s.relayServer = v.trim(); save(); } },
    { id: 'nw-up', label: 'Relay upload limit (kbit/s)', section: 'Networking', kind: 'text', number: true, show: relaySynced, text: () => String(s.relayMaxUploadKbps), commit: v => { s.relayMaxUploadKbps = whole(v, 1_000_000); save(); } },
    { id: 'nw-up-swarm', label: 'Swarm upload limit (kbit/s)', section: 'Networking', kind: 'text', number: true, show: () => relayOn() && s.relaySync === false, text: () => String(s.relayMaxUploadKbps), commit: v => { s.relayMaxUploadKbps = whole(v, 1_000_000); save(); } },
    { id: 'nw-up-cascade', label: 'Cascade upload limit (kbit/s)', section: 'Networking', kind: 'text', number: true, show: () => relayOn() && s.relaySync === false, text: () => String(s.groupRelayMaxUploadKbps), commit: v => { s.groupRelayMaxUploadKbps = whole(v, 1_000_000); save(); } },
    { id: 'nw-boot', label: 'DHT bootstrap nodes and tunnels (optional)', section: 'Networking', kind: 'text', multiline: true, keywords: 'hyperdht tunnel tls udp blocked', placeholder: 'bootstrap.example.com:49737  or  wss://tunnel.example.com',
      text: () => s.dhtBootstrap,
      commit: async v => {
        const { list, bad } = parseBootstrap(v);
        s.dhtBootstrap = list.join('\n');
        save();
        await p2p.setBootstrap(s.dhtBootstrap);
        if (bad.length) return `Not used, because it is not host:port or a wss:// address: ${bad.join(', ')}`;
      } },
    { id: 'nw-banner', label: 'Largest profile picture or banner to fetch (Mbit)', section: 'Networking', kind: 'text', number: true, text: () => String(s.bannerMaxMbit), commit: v => { s.bannerMaxMbit = whole(v, 1000); save(); } },
    { id: 'nw-embed', label: 'Show media inline from these hosts', section: 'Networking', kind: 'text', multiline: true, keywords: 'embeds', placeholder: 'one host per line, e.g. i.example.com', text: () => s.embedHosts.join('\n'), commit: v => { s.embedHosts = v.split(/[\s,]+/).map(h => h.trim()).filter(Boolean); save(); } },
    { id: 'ad-updates', label: 'Updates provider', section: 'Add-Ons', kind: 'text', keywords: 'update github', placeholder: DEFAULT_UPDATE_URL, text: () => s.updatesUrl,
      commit: async v => {
        const x = v.trim();
        if (x && !resolveUpdateSource(x)) return 'That is not a usable link. Use a GitHub repository link or another https link.';
        store.setUpdatesUrl(cleanUpdateUrl(x) || DEFAULT_UPDATE_URL);
        await pushUpdateSource();
      } },
    // Groups
    { id: 'gr-hist', label: 'Keep message history', section: 'Groups', kind: 'toggle', checked: () => s.groupHistory, toggle: on => { s.groupHistory = on; save(); } },
    { id: 'gr-limit', label: 'Message limit for each group', section: 'Groups', kind: 'text', number: true, show: () => s.groupHistory, text: () => String(s.groupHistoryLimit), commit: v => { s.groupHistoryLimit = whole(v, 10_000_000); save(); } },
    { id: 'gr-show', label: 'Max messages to show in chat', section: 'Groups', kind: 'toggle', checked: () => s.groupShowLimit, toggle: on => { s.groupShowLimit = on; save(); } },
    { id: 'gr-shown', label: 'Messages to show', section: 'Groups', kind: 'text', number: true, show: () => s.groupShowLimit, text: () => String(s.groupShowCount), commit: v => { s.groupShowCount = Math.max(1, whole(v, 10_000)); save(); } },
    { id: 'gr-typing', label: 'Show others when I am writing', section: 'Groups', kind: 'toggle', keywords: 'typing indicator', checked: () => s.groupTyping !== false, toggle: on => { s.groupTyping = on; save(); } },
    { id: 'gr-share', label: 'Share history with others', section: 'Groups', kind: 'toggle', checked: () => s.groupShare, toggle: on => { s.groupShare = on; save(); } },
    { id: 'gr-msg', label: 'Share messages', section: 'Groups', kind: 'toggle', show: () => s.groupShare, checked: () => s.groupShareMessages, toggle: on => { s.groupShareMessages = on; save(); } },
    { id: 'gr-img', label: 'Share images', section: 'Groups', kind: 'toggle', show: () => s.groupShare, checked: () => s.groupShareImages, toggle: on => { s.groupShareImages = on; save(); } },
    // System (desktop)
    ...(desktop ? [
      { id: 'sy-upd', label: 'Auto update', section: 'System', kind: 'toggle', checked: () => autoUpdate, toggle: on => { autoUpdate = on; sys(() => desktop!.system.setAutoUpdate(on), () => (autoUpdate = !on)); } },
      { id: 'sy-hw', label: 'Use hardware acceleration', section: 'System', kind: 'toggle', note: 'Applies after a restart', checked: () => hw, toggle: on => { hw = on; sys(() => desktop!.system.setHardwareAcceleration(on), () => (hw = !on)); } },
      { id: 'sy-gpu', label: 'Video encoding and decoding', section: 'System', kind: 'select', keywords: 'graphics gpu', show: () => hw && gpus.length > 1, value: () => gpu,
        options: () => [{ value: 'auto', label: 'Automatic' }, { value: 'software', label: 'Software (processor only)' }, ...gpus.map(g => ({ value: g.id, label: g.label }))],
        choose: v => { gpu = v; sys(() => desktop!.system.setGpu(v), () => (gpu = gpuStarted)); } },
      { id: 'sy-thr', label: 'Throttle when hidden', section: 'System', kind: 'toggle', checked: () => throttle, toggle: on => { throttle = on; sys(() => desktop!.system.setThrottleWhenHidden(on), () => (throttle = !on)); } },
      { id: 'sy-disp', label: 'Window system', section: 'System', kind: 'select', keywords: 'x11 wayland', show: () => displayChoice, value: () => display,
        options: () => [{ value: 'x11', label: 'X11 (recommended)' }, { value: 'wayland', label: 'Wayland' }],
        choose: v => { display = v as 'x11' | 'wayland'; sys(() => desktop!.system.setDisplayServer(display), () => (display = displayStarted)); } },
      { id: 'sy-boot', label: 'Run on system startup', section: 'System', kind: 'toggle', checked: () => startup, toggle: on => { startup = on; sys(() => desktop!.system.setLaunchOnStartup(on), () => (startup = !on)); } },
      { id: 'sy-dev', label: 'Developer Menu', section: 'System', kind: 'toggle', checked: () => s.developerMenu, toggle: on => { s.developerMenu = on; save(); } }
    ] as Item[] : []),
    // Phone: these ask Android for permissions, so their own page does it
    ...(isAndroid() ? ['Auto update', 'Play through the loudspeaker', 'Keep the app online in the background', 'Show a notification while online in the background', 'Developer Menu'].map((label, i) =>
      ({ id: `an-${i}`, label, section: 'System', kind: 'link', tab: 'system' }) as Item) : []),
    // Profile
    ...(desktop ? [{ id: 'pr-yt', label: "Don't sync history with YouTube", section: 'Profile', kind: 'toggle', checked: () => yt.noHistory, toggle: on => yt.setNoHistory(on) } as Item] : []),
    ...(native?.devices ? ([
      ['enabled', 'Sync with my linked devices'], ['profile', 'Sync profile'], ['friends', 'Sync friends'], ['friendCards', "Sync friends' profiles"], ['addons', 'Sync Add-Ons'], ['servers', 'Sync servers and groups']
    ] as const).map(([k, label]) => ({
      id: `dv-${k}`, label, section: 'Profile', kind: 'toggle', keywords: 'devices',
      show: () => devices.list.length > 0, disabled: () => k !== 'enabled' && !devices.options.enabled,
      checked: () => !!devices.options[k], toggle: (on: boolean) => devices.setOption(k, on)
    }) as Item) : [])
  ];

  let query = $state('');
  const visible = $derived.by(() => {
    const q = query.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    return items.filter(i => (!i.show || i.show()) && words.every(w => `${i.label} ${i.section} ${i.note ?? ''} ${i.keywords ?? ''}`.toLowerCase().includes(w)));
  });
  const sections = $derived.by(() => {
    const m = new Map<string, Item[]>();
    for (const i of visible) (m.get(i.section) ?? m.set(i.section, []).get(i.section)!).push(i);
    return [...m];
  });
</script>

<div class="search">
  <span class="mag"><Icon name="search" size={16} /></span>
  <input type="search" bind:value={query} placeholder="Search settings" aria-label="Search settings" autocomplete="off" spellcheck="false" />
</div>

{#each sections as [name, list] (name)}
  <h3>{name}</h3>
  <div class="cards">
    {#each list as i (i.id)}
      {#if i.kind === 'toggle'}
        {@const off = i.disabled?.() ?? false}
        {@const on = i.checked!()}
        <div class="card tgl" class:off>
          <label class="head">
            <span class="txt"><span class="name">{i.label}</span>{#if i.note}<span class="note">{i.note}</span>{/if}</span>
            <span class="sw">
              <input type="checkbox" role="switch" checked={on} disabled={off} onchange={e => i.toggle!(e.currentTarget.checked)} />
              <span class="track" aria-hidden="true"></span>
            </span>
          </label>
          {#if on && !off && i.sliders}
            {#each i.sliders() as sl (sl.id)}
              <div class="sl">
                <label for={`q-${i.id}-${sl.id}`}>{sl.label}</label>
                <output for={`q-${i.id}-${sl.id}`}>{sl.fmt(sl.value())}</output>
                <input id={`q-${i.id}-${sl.id}`} type="range" min={sl.min} max={sl.max} step={sl.step} value={sl.value()} oninput={e => sl.set(Number(e.currentTarget.value))} />
              </div>
            {/each}
          {/if}
        </div>
      {:else if i.kind === 'select'}
        {@const off = i.disabled?.() ?? false}
        <div class="card" class:off>
          <label class="name" for={`q-${i.id}`}>{i.label}</label>
          <Dropdown id={`q-${i.id}`} value={i.value!()} options={i.options!()} disabled={off} onchange={i.choose!} />
        </div>
      {:else if i.kind === 'text'}
        {@const off = i.disabled?.() ?? false}
        <div class="card" class:off class:wide={i.multiline}>
          <label class="name" for={`q-${i.id}`}>{i.label}</label>
          {#if i.multiline}
            <textarea id={`q-${i.id}`} rows="3" value={i.text!()} disabled={off} placeholder={i.placeholder} autocomplete="off" spellcheck="false" onchange={e => commitText(i, e.currentTarget)}></textarea>
          {:else}
            <input id={`q-${i.id}`} type={i.number ? 'number' : 'text'} min={i.number ? 0 : undefined} value={i.text!()} disabled={off} placeholder={i.placeholder} autocomplete="off" spellcheck="false"
              onchange={e => commitText(i, e.currentTarget)} onkeydown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
          {/if}
          {#if problems[i.id]}<span class="note warn" role="alert">{problems[i.id]}</span>{/if}
        </div>
      {:else}
        <div class="card toggle">
          <span class="txt"><span class="name">{i.label}</span></span>
          <button class="btn" onclick={() => goto(i.tab!)}>Open</button>
        </div>
      {/if}
    {/each}
  </div>
{:else}
  <p class="help empty">No setting matches "{query}".</p>
{/each}

{#if sysError}<p class="help warn">{sysError}</p>{/if}
{#if desktop && needsRestart}
  <div class="restart">
    <span>Restart Libertad to apply the change.</span>
    <button class="btn primary" onclick={() => desktop!.system.relaunch()}>Restart now</button>
  </div>
{/if}

<style>
  /* The field is the app's own input, so it follows Rounded edges and the theme by itself; the magnifier sits inside it */
  /* The bar is the dialog's own colour (--bg-1; there is no plain --bg) and runs to both edges and to the top of the scrolling part, so no card
     shows above, beside or under the field while the page scrolls behind it */
  .search { position: sticky; top: -8px; z-index: 5; margin: -8px -24px 0; padding: 12px 24px 10px; background: var(--bg-1); border-bottom: 1px solid var(--line); }
  .search input { width: 100%; padding-left: 36px; }
  .mag { position: absolute; left: 36px; top: 50%; transform: translateY(-50%); margin-top: 0; z-index: 1; color: var(--text-dim); display: flex; pointer-events: none; }
  h3 { margin: 22px 0 8px; font-size: 12px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-dim); }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 10px; }
  .card { display: flex; flex-direction: column; gap: 8px; padding: 12px; background: var(--bg-raised, var(--bg-hover)); border: 1px solid var(--line); min-width: 0; margin: 0; text-transform: none; letter-spacing: 0; font-weight: 400; color: var(--text); }
  :global(:root[data-rounded]) .card { border-radius: var(--r-menu) !important; }
  .card.tgl { gap: 10px; }
  .card.tgl:hover { background: var(--bg-hover); }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; margin: 0; text-transform: none; letter-spacing: 0; font-weight: 400; color: var(--text); }
  .card.off .head { cursor: default; }
  .sl { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; align-items: baseline; }
  .sl label { margin: 0; font-size: 12px; color: var(--text-dim); text-transform: none; letter-spacing: 0; font-weight: 400; }
  .sl output { font-size: 12px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
  .sl input { grid-column: 1 / -1; width: 100%; }
  .card.toggle { flex-direction: row; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; }
  .card.toggle:hover { background: var(--bg-hover); }
  .card.off { opacity: 0.5; }
  .txt { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .name { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
  .note { font-size: 12px; color: var(--text-dim); }
  .note.warn { color: var(--danger); }
  .card.wide { grid-column: 1 / -1; }
  .card input, .card textarea { width: 100%; box-sizing: border-box; }
  .card textarea { resize: vertical; }
  /* The app squares every corner with !important (app.css), so the radii here carry !important too.
     A switch instead of a box. The real checkbox lies invisible over it (the app draws its own checkboxes, so it is not styled here at all);
     the track and the knob are drawn beside it and take their corners from the Rounded edges setting, up to a full pill. */
  .sw { --tr: 0px; --kr: 0px; position: relative; flex: none; width: 36px; height: 20px; }
  :global(:root[data-rounded]) .sw { --tr: calc(var(--round, 0) * 10px); --kr: max(1px, calc(var(--round, 0) * 10px - 2px)); }
  .sw input { position: absolute !important; inset: 0; width: 100% !important; height: 100% !important; margin: 0 !important; opacity: 0; cursor: pointer; z-index: 1; }
  .track { position: absolute; inset: 0; background: var(--line-strong, var(--line)); border-radius: var(--tr) !important; transition: background 120ms var(--ease); pointer-events: none; }
  .track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; background: #fff; border-radius: var(--kr) !important; transition: transform 120ms var(--ease); }
  .sw input:checked + .track { background: var(--accent); }
  .sw input:checked + .track::after { transform: translateX(16px); }
  .sw input:disabled { cursor: default; }
  .sw input:disabled + .track { opacity: 0.45; }
  .sw input:focus-visible + .track { outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); outline-offset: 2px; }
  .help { font-size: 13px; color: var(--text-dim); }
  .empty { margin-top: 24px; }
  .warn { color: var(--danger); }
  .restart { position: sticky; bottom: 0; display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 16px; padding: 10px 12px; background: var(--bg-raised, var(--bg-hover)); border: 1px solid var(--accent); font-size: 13px; }
</style>
