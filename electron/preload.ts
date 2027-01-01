import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron';

type Listener = (connId: string, ...args: any[]) => void;
const listeners = {
  secure: new Set<Listener>(), data: new Set<Listener>(), close: new Set<Listener>(),
  udpVoice: new Set<Listener>(), udpState: new Set<Listener>(), udpResync: new Set<Listener>()
};
for (const key of Object.keys(listeners) as (keyof typeof listeners)[]) {
  ipcRenderer.on(`mumble:${key}`, (_e, connId: string, ...args: any[]) => {
    for (const fn of listeners[key]) fn(connId, ...args);
  });
}

// The only native surface the renderer gets
contextBridge.exposeInMainWorld('libertadNative', {
  profiles: {
    read: (name: string, file: string) => ipcRenderer.invoke('profiles:read', name, file),
    write: (name: string, file: string, bytes: Uint8Array | null) => ipcRenderer.invoke('profiles:write', name, file, bytes),
  },
  files: {
    begin: (id: string, name: string, size: number, hash: string, pieceBytes?: number) => ipcRenderer.invoke('files:begin', id, name, size, hash, pieceBytes),
    checkpoint: (id: string, pieces: number[], digests: Uint8Array) => ipcRenderer.invoke('files:checkpoint', id, pieces, digests),
    suspend: (id: string) => ipcRenderer.invoke('files:suspend', id),
    verify: (id: string) => ipcRenderer.invoke('files:verify', id),
    write: (id: string, offset: number, bytes: Uint8Array) => ipcRenderer.invoke('files:write', id, offset, bytes),
    finish: (id: string) => ipcRenderer.invoke('files:finish', id),
    remove: (id: string) => ipcRenderer.invoke('files:remove', id),
    where: (id: string, hash: string) => ipcRenderer.invoke('files:where', id, hash),
    reveal: (id: string) => ipcRenderer.invoke('files:reveal', id),
    export: (id: string, name: string, hash: string) => ipcRenderer.invoke('files:export', id, name, hash),
    saveFrame: (name: string, bytes: Uint8Array) => ipcRenderer.invoke('files:saveFrame', name, bytes),
  },
  // The effects: copied into the app's own data (see electron/soundboard.ts)
  effects: {
    folders: true,
    add: (kind: 'folder' | 'file') => ipcRenderer.invoke('effects:add', kind === 'folder' ? 'folder' : 'file'),
    list: () => ipcRenderer.invoke('effects:list'),
    read: (file: string) => ipcRenderer.invoke('effects:read', file),
    remove: (target: string) => ipcRenderer.invoke('effects:remove', target)
  },
  // The soundboard's playlist: music on this computer (see electron/soundboard.ts)
  soundboard: {
    pick: (kind: 'folder' | 'file') => ipcRenderer.invoke('soundboard:pick', kind === 'folder' ? 'folder' : 'file'),
    scan: (folders: string[]) => ipcRenderer.invoke('soundboard:scan', folders),
    exist: (files: string[]) => ipcRenderer.invoke('soundboard:exist', files),
    read: (file: string) => ipcRenderer.invoke('soundboard:read', file),
    meta: (files: string[]) => ipcRenderer.invoke('soundboard:meta', files),
    folders: true,
  },
  // Torrent Together: the torrent is downloaded here and played from a local address (see electron/torrent.ts)
  torrent: {
    inspect: (input: string) => ipcRenderer.invoke('torrent:inspect', String(input)),
    openFile: () => ipcRenderer.invoke('torrent:openFile'),
    play: (meta: { magnet: string; fileIdx: number; fileName?: string; size?: number }) => ipcRenderer.invoke('torrent:play', { magnet: String(meta.magnet), fileIdx: Number(meta.fileIdx), fileName: meta.fileName, size: meta.size }),
    probe: (infoHash: string, fileIdx: number) => ipcRenderer.invoke('torrent:probe', String(infoHash), Number(fileIdx)),
    stats: (infoHash: string, fileIdx: number) => ipcRenderer.invoke('torrent:stats', String(infoHash), Number(fileIdx)),
    stop: (infoHash: string) => ipcRenderer.invoke('torrent:stop', String(infoHash)),
    subtitles: (infoHash: string, fileIdx: number, query?: string) => ipcRenderer.invoke('torrent:subtitles', String(infoHash), Number(fileIdx), query ? String(query) : undefined),
    findEpisodes: (filename: string, count: number, providers: string[]) => ipcRenderer.invoke('torrent:findEpisodes', String(filename), Number(count), Array.isArray(providers) ? providers.map(String) : []),
    absoluteEpisode: (filename: string) => ipcRenderer.invoke('torrent:absoluteEpisode', String(filename)),
    searchTitles: (query: string) => ipcRenderer.invoke('torrent:searchTitles', String(query)),
    searchTorrents: (t: { source: string; id: string; type: string }, season: number, episode: number, providers: string[]) =>
      ipcRenderer.invoke('torrent:searchTorrents', { source: String(t.source), id: String(t.id), type: String(t.type) }, Number(season), Number(episode), Array.isArray(providers) ? providers.map(String) : []),
    embeddedTracks: (infoHash: string, fileIdx: number) => ipcRenderer.invoke('torrent:embeddedTracks', String(infoHash), Number(fileIdx)),
    embeddedScan: (infoHash: string, fileIdx: number, startMs: number) => ipcRenderer.invoke('torrent:embeddedScan', String(infoHash), Number(fileIdx), Number(startMs)),
    embeddedStop: (infoHash: string, fileIdx: number) => ipcRenderer.invoke('torrent:embeddedStop', String(infoHash), Number(fileIdx)),
    // Batches of cues from a scan; returns the function that stops listening
    onEmbeddedCues: (fn: (batch: unknown) => void) => {
      const on = (_e: unknown, batch: unknown) => fn(batch);
      ipcRenderer.on('torrent:embeddedCues', on);
      return () => { ipcRenderer.removeListener('torrent:embeddedCues', on); };
    },
    subtitleFile: (url: string, lang: string) => ipcRenderer.invoke('torrent:subtitleFile', String(url), String(lang))
  },
  storage: {
    flush: () => ipcRenderer.invoke('storage:flush')
  },
  system: {
    get: () => ipcRenderer.invoke('system:get'),
    setHardwareAcceleration: (on: boolean) => ipcRenderer.invoke('system:setHardwareAcceleration', !!on),
    setGpu: (id: string) => ipcRenderer.invoke('system:setGpu', String(id)),
    setLaunchOnStartup: (on: boolean) => ipcRenderer.invoke('system:setLaunchOnStartup', !!on),
    setAutoUpdate: (on: boolean) => ipcRenderer.invoke('system:setAutoUpdate', !!on),
    setDisplayServer: (which: string) => ipcRenderer.invoke('system:setDisplayServer', String(which)),
    setThrottleWhenHidden: (on: boolean) => ipcRenderer.invoke('system:setThrottleWhenHidden', !!on),
    relaunch: () => ipcRenderer.invoke('system:relaunch'),
    quit: () => ipcRenderer.invoke('system:quit')
  },
  // Settings > Developer
  developer: {
    report: () => ipcRenderer.invoke('developer:report'),
    live: () => ipcRenderer.invoke('developer:live'),
    saveLogs: () => ipcRenderer.invoke('developer:saveLogs'),
    openLogFolder: () => ipcRenderer.invoke('developer:openLogFolder'),
    openDataFolder: () => ipcRenderer.invoke('developer:openDataFolder'),
    openDevTools: () => ipcRenderer.invoke('developer:devtools'),
    reload: () => ipcRenderer.invoke('developer:reload'),
    storage: () => ipcRenderer.invoke('developer:storage'),
    environment: () => ipcRenderer.invoke('developer:environment'),
    ffmpeg: () => ipcRenderer.invoke('developer:ffmpeg'),
    activity: () => ipcRenderer.invoke('developer:activity'),
    crashes: () => ipcRenderer.invoke('developer:crashes'),
    logTail: (n: number) => ipcRenderer.invoke('developer:logTail', n),
    setVerbose: (on: boolean) => ipcRenderer.invoke('developer:setVerbose', on),
    saveText: (name: string, text: string) => ipcRenderer.invoke('developer:saveText', name, text),
    test: (kind: string) => ipcRenderer.invoke('developer:test', kind),
    // null: this File has no path on disk
    fileTest: (file: File, limit: number) => { let p = ''; try { p = webUtils.getPathForFile(file); } catch { /* none */ } return p ? ipcRenderer.invoke('developer:fileTest', p, limit) : Promise.resolve(null); },
    fileTestStage: () => ipcRenderer.invoke('developer:fileTestStage'),
    benchSample: () => ipcRenderer.invoke('developer:benchSample'),
    linkStats: () => ipcRenderer.invoke('p2p:linkStats'),
    dhtInfo: () => ipcRenderer.invoke('p2p:dhtInfo')
  },
  net: {
    firewallInfo: () => ipcRenderer.invoke('net:firewallInfo'),
    firewallFix: () => ipcRenderer.invoke('net:firewallFix'),
    // Settings > Developer > Network Ports
    ports: () => ipcRenderer.invoke('net:ports'),
    setPort: (id: string, port: string) => ipcRenderer.invoke('net:setPort', id, port),
    grantPorts: (ids: string[]) => ipcRenderer.invoke('net:grantPorts', ids),
    checkAccess: () => ipcRenderer.invoke('net:checkAccess'),
    // The network under the app changed (electron/netwatch.ts); returns the way to stop listening
    onChanged: (cb: () => void) => { const h = () => cb(); ipcRenderer.on('net:changed', h); return () => { ipcRenderer.removeListener('net:changed', h); }; }
  },
  update: {
    setSource: (link: string) => ipcRenderer.invoke('update:setSource', String(link)),
    check: () => ipcRenderer.invoke('update:check'),
    notes: () => ipcRenderer.invoke('update:notes'),
    install: () => ipcRenderer.invoke('update:install'),
    releases: () => ipcRenderer.invoke('update:releases'),
    installVersion: (tag: string) => ipcRenderer.invoke('update:installVersion', String(tag)),
    onProgress: (fn: (done: number, total: number) => void) => {
      const on = (_e: unknown, done: number, total: number) => fn(done, total);
      ipcRenderer.on('update:progress', on);
      return () => { ipcRenderer.removeListener('update:progress', on); };
    },
    // The start-up check found an update: the window asks the person
    onAvailable: (fn: (info: unknown) => void) => {
      const on = (_e: unknown, info: unknown) => fn(info);
      ipcRenderer.on('update:available', on);
      return () => { ipcRenderer.removeListener('update:available', on); };
    }
  },
  // The title bar the page draws itself on Linux and Windows (macOS keeps the system one); see src/ui/TitleBar.svelte
  titleBar: {
    custom: process.platform !== 'darwin',
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
    close: () => ipcRenderer.invoke('window:close'),
    state: () => ipcRenderer.invoke('window:state'),
    onState: (fn: (s: { maximized: boolean; fullscreen: boolean }) => void) => {
      const on = (_e: unknown, s: { maximized: boolean; fullscreen: boolean }) => fn(s);
      ipcRenderer.on('window:state', on);
      return () => { ipcRenderer.removeListener('window:state', on); };
    }
  },
  shortcuts: {
    setGlobal: (list: { id: string; accelerator: string }[]) => ipcRenderer.invoke('shortcuts:setGlobal', list)
  },
  platformInfo: () => ipcRenderer.invoke('platform:info'),
  setFullScreen: (fullscreen: boolean) => ipcRenderer.invoke('window:setFullScreen', fullscreen),
  isFullScreen: () => ipcRenderer.invoke('window:isFullScreen'),
  opensubtitles: {
    account: () => ipcRenderer.invoke('osub:account'),
    save: (c: { apiKey: string; username: string; password: string }) => ipcRenderer.invoke('osub:save', { apiKey: String(c?.apiKey ?? ''), username: String(c?.username ?? ''), password: String(c?.password ?? '') }),
    paste: (text: string) => ipcRenderer.invoke('osub:paste', String(text)),
    openSite: (which: 'login' | 'consumers') => ipcRenderer.invoke('osub:openSite', which === 'consumers' ? 'consumers' : 'login'),
    window: () => ipcRenderer.invoke('osub:window'),
    signOut: () => ipcRenderer.invoke('osub:signOut')
  },
  youtube: {
    search: (query: string) => ipcRenderer.invoke('youtube:search', String(query)),
    audio: (id: string, title?: string) => ipcRenderer.invoke('youtube:audio', String(id), String(title ?? '')),
    onAudioProgress: (fn: (id: string, pct: number) => void) => {
      const l = (_e: unknown, id: string, pct: number) => fn(id, pct);
      ipcRenderer.on('youtube:audioProgress', l);
      return () => { ipcRenderer.removeListener('youtube:audioProgress', l); };
    },
    storage: () => ipcRenderer.invoke('youtube:storage'),
    setLimit: (on: boolean, mb: number) => ipcRenderer.invoke('youtube:setLimit', !!on, Number(mb)),
    library: {
      list: () => ipcRenderer.invoke('youtube:libraryList'),
      remove: (file: string) => ipcRenderer.invoke('youtube:libraryRemove', String(file)),
      openFolder: () => ipcRenderer.invoke('youtube:libraryOpen')
    },
    ytdlp: {
      status: () => ipcRenderer.invoke('youtube:ytdlpStatus'),
      download: () => ipcRenderer.invoke('youtube:ytdlpDownload'),
      check: () => ipcRenderer.invoke('youtube:ytdlpCheck'),
      remove: () => ipcRenderer.invoke('youtube:ytdlpRemove'),
      onProgress: (fn: (pct: number) => void) => {
        const l = (_e: unknown, pct: number) => fn(pct);
        ipcRenderer.on('youtube:ytdlpProgress', l);
        return () => { ipcRenderer.removeListener('youtube:ytdlpProgress', l); };
      }
    },
    account: () => ipcRenderer.invoke('youtube:account'),
    signIn: () => ipcRenderer.invoke('youtube:signIn'),
    browserSignIn: () => ipcRenderer.invoke('youtube:browserSignIn'),
    browserCancel: () => ipcRenderer.invoke('youtube:browserCancel'),
    companionFolder: () => ipcRenderer.invoke('youtube:companionFolder'),
    openCompanionFolder: () => ipcRenderer.invoke('youtube:openCompanionFolder'),
    importCookies: (text: string) => ipcRenderer.invoke('youtube:importCookies', String(text)),
    signOut: () => ipcRenderer.invoke('youtube:signOut'),
    setNoHistory: (on: boolean) => ipcRenderer.invoke('youtube:setNoHistory', !!on)
  },
  setPopoutFullScreen: (name: string, fullscreen?: boolean) => ipcRenderer.invoke('popout:setFullScreen', name, fullscreen),
  followPopouts: (items: { name: string; dx: number; dy: number }[]) => ipcRenderer.send('popout:follow', items),
  appPointer: (x: number, y: number) => ipcRenderer.send('app:pointer', x, y),
  popoutDropCheck: (name: string) => ipcRenderer.invoke('popout:dropCheck', name),
  endPopoutFollow: () => ipcRenderer.invoke('popout:followEnd'),
  movePopout: (name: string, x: number, y: number) => ipcRenderer.send('popout:moveTo', name, x, y),
  resizePopout: (name: string, width: number, height: number, side: 'auto' | 'left' | 'right') => ipcRenderer.invoke('popout:resize', name, width, height, side),
  isPopoutFullScreen: (name: string) => ipcRenderer.invoke('popout:isFullScreen', name),
  updateTray: (state: unknown) => ipcRenderer.send('tray:update', state),
  linkPreview: (url: string) => ipcRenderer.invoke('preview:fetch', url),
  gifFetch: (url: string) => ipcRenderer.invoke('gif:fetch', url),
  gifSearch: (q: string, page: number) => ipcRenderer.invoke('gif:search', q, page),
  youtubeQuality: (level: string) => ipcRenderer.invoke('yt:quality', level),
  youtubeRate: (rate: number) => ipcRenderer.invoke('yt:rate', rate),
  youtubePicture: () => ipcRenderer.invoke('yt:picture'),
  youtubeNet: () => ipcRenderer.invoke('yt:net'),
  youtubeCompat: () => ipcRenderer.invoke('yt:compat'),
  youtubeSetCompat: (next: { identity?: string; codecs?: string }) => ipcRenderer.invoke('yt:setCompat', next),
  youtubeCompatTry: (who: string | null) => ipcRenderer.invoke('yt:compatTry', who),
  youtubeLog: (text: string) => ipcRenderer.invoke('yt:log', String(text)),
  youtubeVideoSize: () => ipcRenderer.invoke('yt:size'),
  youtubeFrame: (full?: boolean) => ipcRenderer.invoke('yt:frame', !!full),
  youtubeThumbnail: (id: string) => ipcRenderer.invoke('yt:thumbnail', id),
  publicServers: (url: string) => ipcRenderer.invoke('publist:fetch', url),
  pingServer: (host: string, port: number) => ipcRenderer.invoke('publist:ping', host, port),
  onContextMenu: (fn: (params: unknown) => void) => { ipcRenderer.on('context-menu', (_e, p) => fn(p)); },
  editAction: (action: string, arg?: unknown) => ipcRenderer.send('edit:action', action, arg),
  onTrayAction: (fn: (action: string) => void) => { ipcRenderer.on('tray:action', (_e, a: string) => fn(a)); },
  // The window was hidden (to the tray, minimized) or is back; only sent while "Throttle when hidden" is on
  // Tells the main process the page has acted on it (development logging)
  reportHidden: (hidden: boolean, stats?: Record<string, number>) => {
    ipcRenderer.send('window:hiddenApplied', !!hidden, stats);
    // The view is down: Blink still keeps the decoded pictures and GIF frames it showed in its own cache until memory is
    // tight. Drop them now, once the page has let go of its references.
    if (hidden) setTimeout(() => { try { webFrame.clearCache(); } catch { /* gone */ } }, 1500);
  },
  // Keeps a hidden window's page running while it is reconnecting
  setBusy: (busy: boolean) => ipcRenderer.send('window:busy', !!busy),
  onHidden: (fn: (hidden: boolean) => void) => {
    const on = (_e: unknown, hidden: boolean) => fn(!!hidden);
    ipcRenderer.on('window:hidden', on);
    return () => { ipcRenderer.removeListener('window:hidden', on); };
  },
  // Chromium's audio service died and came back: the page's audio streams are dead and have to be built again
  onAudioServiceGone: (fn: () => void) => {
    const on = () => fn();
    ipcRenderer.on('audio:serviceGone', on);
    return () => { ipcRenderer.removeListener('audio:serviceGone', on); };
  },
  pointerShow: (pointer: unknown) => ipcRenderer.send('share:pointerShow', pointer),
  pointerProbe: (round: number | null) => ipcRenderer.invoke('share:pointerProbe', round),
  pointerAsk: () => ipcRenderer.invoke('share:pointerAsk'),
  pointerDisplays: () => ipcRenderer.invoke('share:pointerDisplays'),
  pointerHide: (id: number) => ipcRenderer.send('share:pointerHide', id),
  screenSources: (thumbnails: boolean) => ipcRenderer.invoke('share:sources', !!thumbnails),
  pickScreenSource: (id: string) => ipcRenderer.send('share:pick', id),
  shareInfo: () => ipcRenderer.invoke('share:info'),
  cameraAccess: () => ipcRenderer.invoke('share:cameraAccess'),
  openCameraSettings: () => ipcRenderer.invoke('share:openCameraSettings'),
  shareAudioApps: () => ipcRenderer.invoke('share:audioApps'),
  shareAudioStart: (target: unknown) => ipcRenderer.invoke('share:audioStart', target),
  shareAudioStop: () => ipcRenderer.invoke('share:audioStop'),
  onSharePcm: (fn: (chunk: Uint8Array) => void) => {
    const listener = (_e: unknown, chunk: Uint8Array) => fn(chunk);
    ipcRenderer.on('share:pcm', listener);
    return () => { ipcRenderer.removeListener('share:pcm', listener); };
  },
  describeCerts: (ders: Uint8Array[]) => ipcRenderer.invoke('certs:describe', ders),
  // Linked devices (Settings > Devices); see electron/devices-core.ts
  devices: {
    state: () => ipcRenderer.invoke('devices:state'),
    start: () => ipcRenderer.invoke('devices:start'),
    add: (info: unknown, fingerprint: string) => ipcRenderer.invoke('devices:add', info, fingerprint),
    remove: (key: string) => ipcRenderer.invoke('devices:remove', key),
    rename: (name: string) => ipcRenderer.invoke('devices:rename', name),
    send: (key: string, line: string) => ipcRenderer.invoke('devices:send', key, line),
    onState: (fn: (state: unknown) => void) => {
      const l = (_e: unknown, s: unknown) => fn(s);
      ipcRenderer.on('devices:state', l);
      return () => { ipcRenderer.removeListener('devices:state', l); };
    },
    onLine: (fn: (key: string, line: string) => void) => {
      const l = (_e: unknown, key: string, line: string) => fn(key, line);
      ipcRenderer.on('devices:line', l);
      return () => { ipcRenderer.removeListener('devices:line', l); };
    }
  },
  identities: {
    list: () => ipcRenderer.invoke('identities:list'),
    create: (name: string, email: string) => ipcRenderer.invoke('identities:create', name, email),
    importP12: (bytes: Uint8Array, password: string, name: string) => ipcRenderer.invoke('identities:import', bytes, password, name),
    findMumble: () => ipcRenderer.invoke('identities:findMumble'),
    importMumble: (name: string) => ipcRenderer.invoke('identities:importMumble', name),
    exportP12: (id: string, password: string) => ipcRenderer.invoke('identities:export', id, password),
    exportShare: (id: string) => ipcRenderer.invoke('identities:exportShare', id),
    importShare: (text: string) => ipcRenderer.invoke('identities:importShare', text),
    setDefault: (id: string) => ipcRenderer.invoke('identities:setDefault', id),
    rename: (id: string, name: string) => ipcRenderer.invoke('identities:rename', id, name),
    remove: (id: string) => ipcRenderer.invoke('identities:remove', id),
    finishSetup: () => ipcRenderer.invoke('identities:finishSetup'),
    // Handing friends and pictures to another device over WebRTC, set up through a meeting point on the DHT
    pairOpen: () => ipcRenderer.invoke('identities:pairOpen'),
    pairJoin: (code: string) => ipcRenderer.invoke('identities:pairJoin', code),
    pairSend: (line: string) => ipcRenderer.invoke('identities:pairSend', line),
    pairClose: () => ipcRenderer.invoke('identities:pairClose'),
    onPairLine: (fn: (line: string | null) => void) => {
      const l = (_e: unknown, line: string | null) => fn(line);
      ipcRenderer.on('identities:pairLine', l);
      return () => { ipcRenderer.removeListener('identities:pairLine', l); };
    },
    exportBundle: (id: string, withCards: boolean, withRemoved?: boolean) => ipcRenderer.invoke('identities:exportBundle', id, withCards, withRemoved),
    importBundle: (id: string, bundle: string) => ipcRenderer.invoke('identities:importBundle', id, bundle),
    exportGroups: (id: string, withRemoved?: boolean) => ipcRenderer.invoke('identities:exportGroups', id, withRemoved),
    importGroups: (id: string, text: string) => ipcRenderer.invoke('identities:importGroups', id, text)
  },
  // Friends and calls over HyperDHT (no Mumble server)
  p2p: {
    state: () => ipcRenderer.invoke('p2p:state'),
    start: () => ipcRenderer.invoke('p2p:start'),
    stop: () => ipcRenderer.invoke('p2p:stop'),
    addFriend: (code: string, name: string) => ipcRenderer.invoke('p2p:addFriend', code, name),
    acceptRequest: (key: string) => ipcRenderer.invoke('p2p:acceptRequest', key),
    declineRequest: (key: string) => ipcRenderer.invoke('p2p:declineRequest', key),
    removeFriend: (key: string) => ipcRenderer.invoke('p2p:removeFriend', key),
    renameFriend: (key: string, name: string) => ipcRenderer.invoke('p2p:renameFriend', key, name),
    setAcceptRequests: (on: boolean) => ipcRenderer.invoke('p2p:acceptRequests', on),
    serverSent: (hash: string, nonce: string) => ipcRenderer.invoke('p2p:serverSent', hash, nonce),
    serverRequest: (code: string, name: string, hash: string, nonce: string) => ipcRenderer.invoke('p2p:serverRequest', code, name, hash, nonce),
    serverAnswer: (code: string, name: string, hash: string) => ipcRenderer.invoke('p2p:serverAnswer', code, name, hash),
    call: (key: string) => ipcRenderer.invoke('p2p:call', key),
    accept: () => ipcRenderer.invoke('p2p:accept'),
    decline: () => ipcRenderer.invoke('p2p:decline'),
    hangUp: () => ipcRenderer.invoke('p2p:hangup'),
    sendChat: (text: string) => ipcRenderer.invoke('p2p:chat', text),
    sgCreate: (name: string, friendKeys: string[]) => ipcRenderer.invoke('p2p:sgCreate', name, friendKeys),
    sgForget: (id: string) => ipcRenderer.invoke('p2p:sgForget', id),
    sgHistory: (keep: boolean, limit: number) => ipcRenderer.invoke('p2p:sgHistory', keep, limit),
    sgShare: (on: boolean, messages: boolean, images: boolean) => ipcRenderer.invoke('p2p:sgShare', on, messages, images),
    sgPoll: (id: string, question: string, opts: string[], multi: boolean, hide: boolean, end?: number) => ipcRenderer.invoke('p2p:sgPoll', id, question, opts, multi, hide, end),
    sgVote: (id: string, pollId: string, picks: number[]) => ipcRenderer.invoke('p2p:sgVote', id, pollId, picks),
    sgSendImage: (id: string, bytes: Uint8Array, text: string, re?: string) => ipcRenderer.invoke('p2p:sgSendImage', id, bytes, text, re),
    sgImage: (id: string, h: string) => ipcRenderer.invoke('p2p:sgImage', id, h),
    sgFileBegin: (id: string, name: string, size: number, mime: string) => ipcRenderer.invoke('p2p:sgFileBegin', id, name, size, mime),
    sgFilePiece: (up: string, offset: number, bytes: Uint8Array) => ipcRenderer.invoke('p2p:sgFilePiece', up, offset, bytes),
    // The path comes from the File itself (only a file the person really picked has one), so the page can not name a file of its own choosing.
    // null: this File has no path on disk (a pasted picture), so the page sends it in pieces instead.
    sgFileLoad: (up: string, file: File): Promise<boolean | null> => { let p = ''; try { p = webUtils.getPathForFile(file); } catch { /* none */ } return p ? ipcRenderer.invoke('p2p:sgFileLoad', up, p) : Promise.resolve(null); },
    sgFileProgress: (up: string) => ipcRenderer.invoke('p2p:sgFileProgress', up),
    sgFileEnd: (up: string, text: string, re?: string) => ipcRenderer.invoke('p2p:sgFileEnd', up, text, re),
    sgFileAbort: (up: string) => ipcRenderer.invoke('p2p:sgFileAbort', up),
    sgFileGet: (id: string, h: string) => ipcRenderer.invoke('p2p:sgFileGet', id, h),
    sgFileCancel: (id: string, h: string) => ipcRenderer.invoke('p2p:sgFileCancel', id, h),
    sgFileRead: (id: string, h: string, off: number, len: number) => ipcRenderer.invoke('p2p:sgFileRead', id, h, off, len),
    sgFileSave: (id: string, h: string) => ipcRenderer.invoke('p2p:sgFileSave', id, h),
    sgFileReveal: (id: string, h: string) => ipcRenderer.invoke('p2p:sgFileReveal', id, h),
    onSgFile: (fn: (e: unknown) => void) => {
      const l = (_e: unknown, ev: unknown) => fn(ev);
      ipcRenderer.on('p2p:sgFile', l);
      return () => { ipcRenderer.removeListener('p2p:sgFile', l); };
    },
    sgRename: (id: string, name: string) => ipcRenderer.invoke('p2p:sgRename', id, name),
    sgCall: (id: string, ring?: boolean) => ipcRenderer.invoke('p2p:sgCall', id, ring),
    sgJoin: (id: string) => ipcRenderer.invoke('p2p:sgJoin', id),
    sgInvite: (id: string, who: { members?: string[]; friends?: string[] }) => ipcRenderer.invoke('p2p:sgInvite', id, who),
    sgChannel: (id: string, kind: string, ch: string) => ipcRenderer.invoke('p2p:sgChannel', id, kind, ch),
    sgRoles: (id: string, act: unknown) => ipcRenderer.invoke('p2p:sgRoles', id, act),
    sgMod: (id: string, member: string, op: string) => ipcRenderer.invoke('p2p:sgMod', id, member, op),
    sgFriendRequest: (id: string, callKey: string) => ipcRenderer.invoke('p2p:sgFriendRequest', id, callKey),
    sgSend: (id: string, text: string, re?: string) => ipcRenderer.invoke('p2p:sgSend', id, text, re),
    sgEdit: (id: string, msgId: string, text: string) => ipcRenderer.invoke('p2p:sgEdit', id, msgId, text),
    sgDelete: (id: string, msgId: string) => ipcRenderer.invoke('p2p:sgDelete', id, msgId),
    sgClear: (id: string) => ipcRenderer.invoke('p2p:sgClear', id),
    sgMessages: (id: string) => ipcRenderer.invoke('p2p:sgMessages', id),
    sgRead: (id: string) => ipcRenderer.invoke('p2p:sgRead', id),
    sgTyping: (id: string, on: boolean) => ipcRenderer.invoke('p2p:sgTyping', id, on),
    onSgTyping: (fn: (id: string, keys: string[]) => void) => {
      const l = (_e: unknown, id: string, keys: string[]) => fn(id, keys);
      ipcRenderer.on('p2p:sgTyping', l);
      return () => { ipcRenderer.removeListener('p2p:sgTyping', l); };
    },
    onSgChat: (fn: (id: string, m: unknown) => void) => {
      const l = (_e: unknown, id: string, m: unknown) => fn(id, m);
      ipcRenderer.on('p2p:sgChat', l);
      return () => { ipcRenderer.removeListener('p2p:sgChat', l); };
    },
    groupStart: (friendKeys: string[], name?: string) => ipcRenderer.invoke('p2p:groupStart', friendKeys, name ?? ''),
    groupInvite: (friendKeys: string[]) => ipcRenderer.invoke('p2p:groupInvite', friendKeys),
    groupAccept: () => ipcRenderer.invoke('p2p:groupAccept'),
    groupDecline: () => ipcRenderer.invoke('p2p:groupDecline'),
    groupLeave: () => ipcRenderer.invoke('p2p:groupLeave'),
    groupEnd: () => ipcRenderer.invoke('p2p:groupEnd'),
    groupKick: (id: number) => ipcRenderer.invoke('p2p:groupKick', id),
    groupDevice: (facts: unknown) => ipcRenderer.invoke('p2p:groupDevice', facts),
    groupLoad: () => ipcRenderer.invoke('p2p:groupLoad'),
    setBootstrap: (text: string) => ipcRenderer.invoke('p2p:setBootstrap', text),
    networkChanged: () => ipcRenderer.invoke('p2p:networkChanged'),
    setProfile: (profile: unknown) => ipcRenderer.invoke('p2p:setProfile', profile),
    setProfileText: (text: string) => ipcRenderer.invoke('p2p:setProfileText', text),
    setPictureLimit: (bytes: number) => ipcRenderer.invoke('p2p:setPictureLimit', bytes),
    profile: (key: string) => ipcRenderer.invoke('p2p:profile', key),
    onProfile: (fn: (key: string) => void) => {
      const l = (_e: unknown, key: string) => fn(key);
      ipcRenderer.on('p2p:profile', l);
      return () => { ipcRenderer.removeListener('p2p:profile', l); };
    },
    setMute: (muted: boolean, deafened: boolean) => ipcRenderer.send('p2p:mute', !!muted, !!deafened),
    sendAudio: (frame: number, last: boolean, opus: Uint8Array) => ipcRenderer.send('p2p:audio', frame, !!last, opus),
    groupAudio: (frame: number, last: boolean, level: number, opus: Uint8Array) => ipcRenderer.send('p2p:groupAudio', frame, !!last, level, opus),
    groupMusic: (frame: number, last: boolean, opus: Uint8Array) => ipcRenderer.send('p2p:groupMusic', frame, !!last, opus),
    groupFx: (frame: number, last: boolean, opus: Uint8Array) => ipcRenderer.send('p2p:groupFx', frame, !!last, opus),
    setGroupMusic: (name: string) => ipcRenderer.send('p2p:groupMusicName', String(name ?? '')),
    onGroupAudio: (fn: (id: number, frame: number, last: boolean, opus: Uint8Array, music?: boolean, fx?: boolean) => void) => {
      const l = (_e: unknown, id: number, frame: number, last: boolean, opus: Uint8Array, music?: boolean, fx?: boolean) => fn(id, frame, last, opus, !!music, !!fx);
      ipcRenderer.on('p2p:groupAudio', l);
      return () => { ipcRenderer.removeListener('p2p:groupAudio', l); };
    },
    sendSignal: (channel: number, packet: Uint8Array) => ipcRenderer.invoke('p2p:signal', channel, packet),
    sendGroupSignal: (to: number, channel: number, packet: Uint8Array) => ipcRenderer.invoke('p2p:groupSignal', to, channel, packet),
    onGroupSignal: (fn: (id: number, channel: number, packet: Uint8Array) => void) => {
      const l = (_e: unknown, id: number, channel: number, packet: Uint8Array) => fn(id, channel, packet);
      ipcRenderer.on('p2p:groupSignal', l);
      return () => { ipcRenderer.removeListener('p2p:groupSignal', l); };
    },
    onState: (fn: (state: unknown) => void) => {
      const l = (_e: unknown, s: unknown) => fn(s);
      ipcRenderer.on('p2p:state', l);
      return () => { ipcRenderer.removeListener('p2p:state', l); };
    },
    onAudio: (fn: (key: string, frame: number, last: boolean, opus: Uint8Array) => void) => {
      const l = (_e: unknown, key: string, frame: number, last: boolean, opus: Uint8Array) => fn(key, frame, last, opus);
      ipcRenderer.on('p2p:audio', l);
      return () => { ipcRenderer.removeListener('p2p:audio', l); };
    },
    onSignal: (fn: (key: string, channel: number, packet: Uint8Array) => void) => {
      const l = (_e: unknown, key: string, channel: number, packet: Uint8Array) => fn(key, channel, packet);
      ipcRenderer.on('p2p:signal', l);
      return () => { ipcRenderer.removeListener('p2p:signal', l); };
    }
  },
  open: (connId: string, host: string, port: number, identityId?: string) => ipcRenderer.invoke('mumble:open', connId, host, port, identityId),
  send: (connId: string, bytes: Uint8Array) => ipcRenderer.send('mumble:send', connId, bytes),
  close: (connId: string) => ipcRenderer.send('mumble:close', connId),
  udpSetup: (connId: string, key: Uint8Array, cn: Uint8Array, sn: Uint8Array, protobuf: boolean) => ipcRenderer.send('mumble:udpSetup', connId, key, cn, sn, protobuf),
  udpNonce: (connId: string, sn: Uint8Array) => ipcRenderer.send('mumble:udpNonce', connId, sn),
  udpSend: (connId: string, bytes: Uint8Array) => ipcRenderer.send('mumble:udpSend', connId, bytes),
  udpClientNonce: (connId: string) => ipcRenderer.invoke('mumble:udpClientNonce', connId),
  on: (event: keyof typeof listeners, fn: Listener) => {
    listeners[event].add(fn);
    return () => listeners[event].delete(fn);
  }
});
