// Settings > Developer (shown when "Developer Menu" is on in Settings > System): logs, device and graphics details and a few
// test helpers. Nothing here changes how the app runs; it only reads, or opens things for the person testing.
import { app, BrowserWindow, dialog, ipcMain, Notification, screen, session, shell, systemPreferences } from 'electron';
import { promises as fs, existsSync, readFileSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { listGpus } from './gpu.ts';
import { findAllBinaries, findHardware } from './transcode.ts';
import { pipewireAvailable, VIRTUAL_MIC } from './pipewire.ts';
import { windowsBuild, windowsExcludeSupported } from './win-audio.ts';
import { runFileBench, benchStage } from './file-bench.ts';
import { benchSample } from './dev-sampler.ts';

// Counters the main process bumps (see main.ts) and verbose logging
export const devStats = { audioRestarts: 0, uncaught: 0, verbose: false };

interface Options {
  logFile: string;
  log: (...parts: unknown[]) => void;
  // What system.json holds (the choices that are read before the window exists)
  readSystem: () => Record<string, unknown>;
  // Whether hardware acceleration is on in this run (the setting may have changed since)
  hardwareAcceleration: boolean;
  systemFile: string;
  autostart: () => { enabled: boolean; path: string };
  torrents: () => Promise<{ started: boolean; port: number; torrents: { name: string; peers: number; down: number; up: number; ready: boolean }[]; transcodeJobs: number }>;
}

const readText = (file: string): string => { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } };
const run = (cmd: string, args: string[], ms = 4000): Promise<string> =>
  new Promise(res => execFile(cmd, args, { timeout: ms, maxBuffer: 2 * 1024 * 1024 }, (_e, out, err) => res(`${out}\n${err}`)));
const sizeOf = (file: string): number => { try { return statSync(file).size; } catch { return 0; } };

// The name of the Linux distribution, or what Node knows elsewhere
function osName(): string {
  if (process.platform === 'linux') {
    const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(readText('/etc/os-release'));
    if (m) return m[1];
  }
  return `${os.type()} ${os.release()}`;
}

// The computer's make and model where the system tells (Linux; Windows and macOS give nothing here)
function deviceModel(): string {
  if (process.platform !== 'linux') return '';
  const dmi = '/sys/devices/virtual/dmi/id';
  return [readText(`${dmi}/sys_vendor`), readText(`${dmi}/product_name`), readText(`${dmi}/product_version`)]
    .filter(v => v && !/^(none|default string|to be filled)/i.test(v)).join(' ');
}

// What the video chips can do through VA-API (Linux, needs the vainfo program): the profiles, each with decoding and encoding
interface Vaapi { installed: boolean; driver: string; profiles: { profile: string; decode: boolean; encode: boolean }[]; error?: string }
function probeVaapi(): Promise<Vaapi | null> {
  if (process.platform !== 'linux') return Promise.resolve(null);
  return new Promise(resolve => {
    execFile('vainfo', [], { timeout: 5000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve({ installed: false, driver: '', profiles: [] });
      const text = `${stdout}\n${stderr}`;
      const map = new Map<string, { decode: boolean; encode: boolean }>();
      for (const m of text.matchAll(/VAProfile(\w+)\s*:\s*VAEntrypoint(\w+)/g)) {
        const e = map.get(m[1]) ?? { decode: false, encode: false };
        if (m[2] === 'VLD') e.decode = true;
        if (/^Enc/.test(m[2])) e.encode = true;
        map.set(m[1], e);
      }
      const driver = /Driver version:\s*(.+)/i.exec(text)?.[1]?.trim() ?? '';
      resolve({ installed: true, driver, profiles: [...map].map(([profile, v]) => ({ profile, ...v })), error: map.size ? undefined : (err ? String(err.message).split('\n')[0] : 'vainfo listed no profiles') });
    });
  });
}

export function registerDeveloper(o: Options): void {
  // The numbers that move; cheap to ask for again and again
  const live = () => ({
    processes: app.getAppMetrics().map(m => ({ type: m.type, name: m.name ?? '', pid: m.pid, cpu: Math.round(m.cpu.percentCPUUsage * 10) / 10, memMB: Math.round(m.memory.workingSetSize / 1024) })),
    main: { rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed, heapTotal: process.memoryUsage().heapTotal },
    memTotal: os.totalmem(),
    memFree: os.freemem(),
    uptime: Math.round(os.uptime()),
    appUptime: Math.round(process.uptime()),
    load: os.loadavg().map(n => Math.round(n * 100) / 100)
  });

  ipcMain.handle('developer:live', () => live());

  ipcMain.handle('developer:report', async () => {
    let devices: { active: boolean; vendor: string; device: string; driver: string }[] = [];
    try {
      const info = await app.getGPUInfo('complete') as { gpuDevice?: { active?: boolean; vendorId?: number; deviceId?: number; vendorString?: string; deviceString?: string; driverVendor?: string; driverVersion?: string }[] };
      devices = (info.gpuDevice ?? []).map(d => ({
        active: !!d.active,
        vendor: d.vendorString || (d.vendorId != null ? `0x${d.vendorId.toString(16)}` : ''),
        device: d.deviceString || (d.deviceId != null ? `0x${d.deviceId.toString(16)}` : ''),
        driver: [d.driverVendor, d.driverVersion].filter(Boolean).join(' ')
      }));
    } catch { /* Chromium gave no details */ }
    const cpus = os.cpus();
    const system = o.readSystem();
    return {
      app: {
        name: app.getName(), version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, v8: process.versions.v8,
        packaged: app.isPackaged, appImage: process.env.APPIMAGE ?? '', locale: app.getLocale(), execPath: process.execPath,
        userData: app.getPath('userData'), logFile: o.logFile, logBytes: sizeOf(o.logFile) + sizeOf(`${o.logFile}.old`)
      },
      device: {
        hostname: os.hostname(), model: deviceModel(), os: osName(), kernel: os.release(), arch: process.arch, cpu: cpus[0]?.model?.trim() ?? '', cores: cpus.length, cpuMhz: cpus[0]?.speed ?? 0,
        session: process.env.XDG_SESSION_TYPE ?? '', desktop: process.env.XDG_CURRENT_DESKTOP ?? ''
      },
      displays: screen.getAllDisplays().map(d => ({ label: d.label || '', width: d.size.width, height: d.size.height, scale: d.scaleFactor, hz: d.displayFrequency, depth: d.colorDepth, primary: d.id === screen.getPrimaryDisplay().id, internal: !!d.internal })),
      graphics: {
        hardwareAcceleration: o.hardwareAcceleration,
        hardwareAccelerationSaved: system.hardwareAcceleration !== false,
        gpuSetting: String(system.gpu ?? 'auto'),
        gpuReverted: String(system.gpuReverted ?? ''),
        gpus: listGpus().map(({ id, label, kind }) => ({ id, label, kind })),
        devices,
        features: app.getGPUFeatureStatus() as unknown as Record<string, string>,
        vaapi: await probeVaapi(),
        libvaDriver: process.env.LIBVA_DRIVER_NAME ?? '',
        ozone: app.commandLine.getSwitchValue('ozone-platform')
      },
      system,
      live: live()
    };
  });

  // Both log files in one text file, where the person chooses. The first lines say what this run is.
  ipcMain.handle('developer:saveLogs', async (e) => {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const win = BrowserWindow.fromWebContents(e.sender);
    const opts = {
      title: 'Save app logs',
      defaultPath: path.join(app.getPath('downloads'), `libertad-logs-${stamp}.txt`),
      filters: [{ name: 'Text', extensions: ['txt', 'log'] }]
    };
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return null;
    const head = [
      `Libertad ${app.getVersion()} | Electron ${process.versions.electron} | Chromium ${process.versions.chrome}`,
      `${osName()} (${process.platform} ${process.arch}, kernel ${os.release()}) | ${app.isPackaged ? 'installed app' : 'development run'}`,
      `Saved ${new Date().toISOString()}`,
      ''
    ];
    const old = readText(`${o.logFile}.old`);
    const now = readText(o.logFile);
    const body = [old && '--- libertad.log.old ---', old, '--- libertad.log ---', now || '(empty)'].filter(Boolean);
    await fs.writeFile(res.filePath, [...head, ...body, ''].join('\n'));
    o.log('developer: logs saved');
    return res.filePath;
  });

  ipcMain.handle('developer:openLogFolder', () => { shell.showItemInFolder(o.logFile); });
  ipcMain.handle('developer:openDataFolder', async () => {
    const err = await shell.openPath(app.getPath('userData'));
    if (err) throw new Error(err);
  });
  ipcMain.handle('developer:devtools', (e) => { e.sender.openDevTools({ mode: 'detach' }); });
  ipcMain.handle('developer:reload', (e) => { e.sender.reloadIgnoringCache(); });

  // ─── More for Settings > Developer ───
  // Size of a file or folder, counting what can be read
  async function treeSize(p: string): Promise<number> {
    try {
      const st = await fs.lstat(p);
      if (!st.isDirectory()) return st.size;
      let n = 0;
      for (const e of await fs.readdir(p)) n += await treeSize(path.join(p, e));
      return n;
    } catch { return 0; }
  }

  ipcMain.handle('developer:storage', async () => {
    const dir = app.getPath('userData');
    const buckets: Record<string, number> = { 'Kept files': 0, 'Profile pictures cache': 0, Identities: 0, Torrents: 0, Logs: 0, Other: 0 };
    let total = 0;
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      const n = await treeSize(path.join(dir, name));
      total += n;
      const key = /^files/.test(name) ? 'Kept files' : /^(user-profiles|friend-profiles)$/.test(name) ? 'Profile pictures cache'
        : /^identit/.test(name) ? 'Identities' : name === 'torrents' ? 'Torrents' : /\.log(\.old)?$/.test(name) ? 'Logs' : 'Other';
      buckets[key] += n;
    }
    let free = 0, disk = 0;
    try { const f = await fs.statfs(dir); free = f.bavail * f.bsize; disk = f.blocks * f.bsize; } catch { /* not asked by this system */ }
    return { dir, total, buckets, free, disk };
  });

  // The environment: what sets it apart from another computer (session type, portals, audio and video helpers, permissions)
  ipcMain.handle('developer:environment', async () => {
    const linux = process.platform === 'linux';
    const env = process.env;
    const pick = (names: string[]) => names.map(k => [k, env[k] ?? ''] as const).filter(([, v]) => v);
    const xdg = Object.keys(env).filter(k => k.startsWith('XDG_')).sort().map(k => [k, env[k] ?? ''] as const);
    let permissions: Record<string, string> = {};
    for (const t of ['microphone', 'camera', 'screen'] as const) {
      try { permissions[t] = process.platform === 'linux' ? 'n/a (the desktop portal asks)' : systemPreferences.getMediaAccessStatus(t); } catch { permissions[t] = 'unknown'; }
    }
    let proxy = '';
    try { proxy = await session.defaultSession.resolveProxy('https://example.com'); } catch { /* unknown */ }
    let portals: string[] = [], portalRunning = false, pipewire = false, virtualMic = false;
    if (linux) {
      for (const d of ['/usr/share/xdg-desktop-portal/portals', '/usr/local/share/xdg-desktop-portal/portals']) {
        try { portals.push(...(await fs.readdir(d)).filter(f => f.endsWith('.portal')).map(f => f.replace(/\.portal$/, ''))); } catch { /* none here */ }
      }
      portalRunning = /org\.freedesktop\.portal\.Desktop/.test(await run('busctl', ['--user', 'list', '--no-pager']));
      pipewire = await pipewireAvailable().catch(() => false);
      virtualMic = pipewire && (await run('pw-cli', ['ls', 'Node'])).includes(VIRTUAL_MIC);
    }
    const as = o.autostart();
    return {
      permissions, autostart: as,
      session: { type: env.XDG_SESSION_TYPE ?? '', waylandDisplay: env.WAYLAND_DISPLAY ?? '', display: env.DISPLAY ?? '', ozone: app.commandLine.getSwitchValue('ozone-platform'), portals, portalRunning },
      pipewire: linux ? { available: pipewire, virtualMic } : null,
      windowsAudio: process.platform === 'win32' ? { build: windowsBuild(), perAppCapture: await windowsExcludeSupported().catch(() => false) } : null,
      env: { libva: env.LIBVA_DRIVER_NAME ?? '', xdg, proxy: pick(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']), resolvedProxy: proxy },
      appImage: env.APPIMAGE ? {
        file: env.APPIMAGE, mountedAt: env.APPDIR ?? '', extractAndRun: !!env.APPIMAGE_EXTRACT_AND_RUN || process.argv.includes('--appimage-extract-and-run'),
        fuseDevice: existsSync('/dev/fuse'), fusermount: !!(await run('sh', ['-c', 'command -v fusermount3 || command -v fusermount'])).trim()
      } : null
    };
  });

  // ffmpeg: found or not, its version and the hardware encoder it can use
  ipcMain.handle('developer:ffmpeg', async () => {
    const bins = await findAllBinaries().catch(() => []);
    return Promise.all(bins.map(async b => ({
      ffmpeg: b.ffmpeg, ffprobe: b.ffprobe,
      version: ((await run(b.ffmpeg, ['-version'])).split('\n')[0] ?? '').trim(),
      hardware: await findHardware(b).then(h => (h ? `${h.kind}${h.device ? ` on ${h.device}` : ''}` : ''), () => '')
    })));
  });

  // Things that change while the person watches: torrents, counters, windows
  ipcMain.handle('developer:activity', async () => ({
    torrents: await o.torrents().catch(() => null),
    audioRestarts: devStats.audioRestarts, uncaught: devStats.uncaught, verbose: devStats.verbose,
    windows: Math.max(0, BrowserWindow.getAllWindows().filter(w => !w.isDestroyed()).length - 1)
  }));

  // Crashes and helper processes that went away, from the log (this run and the one before)
  ipcMain.handle('developer:crashes', () => {
    const text = `${readText(`${o.logFile}.old`)}\n${readText(o.logFile)}`;
    const list = text.split('\n').filter(l => /(child|render)-process-gone/.test(l)).map(l => ({ line: l, gpu: /"type":"GPU"/.test(l) }));
    return { list: list.slice(-30), gpuRestarts: list.filter(c => c.gpu).length };
  });

  // The end of the log, for the live view
  ipcMain.handle('developer:logTail', async (_e, lines: unknown) => {
    const n = Math.min(2000, Math.max(10, Number(lines) || 300));
    let text = '';
    try {
      const fh = await fs.open(o.logFile, 'r');
      try {
        const size = (await fh.stat()).size, len = Math.min(size, 400_000);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, size - len);
        text = buf.toString('utf8');
      } finally { await fh.close(); }
    } catch { /* no log yet */ }
    return text.split('\n').filter(Boolean).slice(-n);
  });

  ipcMain.handle('developer:setVerbose', (_e, on: unknown) => {
    devStats.verbose = !!on;
    // Everything the main process prints also goes to the log while this is on
    const c = console as unknown as Record<string, (...a: unknown[]) => void> & { __orig?: Record<string, (...a: unknown[]) => void> };
    if (!c.__orig) {
      c.__orig = {};
      for (const k of ['log', 'warn', 'error']) {
        const orig = c[k].bind(console); c.__orig[k] = orig;
        c[k] = (...a: unknown[]) => { orig(...a); if (devStats.verbose) o.log(`[${k}]`, a.map(x => (typeof x === 'string' ? x : x instanceof Error ? x.message : JSON.stringify(x))).join(' ')); };
      }
    }
    o.log('developer: verbose logging', devStats.verbose ? 'on' : 'off');
    return devStats.verbose;
  });

  // A text file where the person chooses (the report, system.json)
  ipcMain.handle('developer:saveText', async (e, name: unknown, text: unknown) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const opts = { title: 'Save', defaultPath: path.join(app.getPath('downloads'), String(name || 'report.txt')) };
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return null;
    await fs.writeFile(res.filePath, String(text ?? ''));
    return res.filePath;
  });

  // File sharing test: the path comes from the File the person picked (electron/preload.ts); the files made for the test are removed after
  ipcMain.handle('developer:fileTest', (_e, file: unknown, limit: unknown) => runFileBench(file, limit));
  ipcMain.handle('developer:fileTestStage', () => benchStage());

  // Screen sharing and video tests: system CPU, the processes of this app and the graphics chips, once a second while a test runs
  ipcMain.handle('developer:benchSample', () => benchSample());

  // Test helpers: each only shows or simulates something
  ipcMain.handle('developer:test', async (e, kind: unknown) => {
    switch (kind) {
      case 'notification':
        if (!Notification.isSupported()) throw new Error('Notifications are not supported here.');
        new Notification({ title: 'Libertad test', body: 'If you can read this, desktop notifications work.' }).show();
        return 'Sent.';
      case 'errorDialog':
        void dialog.showMessageBox({ type: 'error', title: 'Libertad', message: 'A JavaScript error occurred in the main process', detail: 'This is a test error (Settings > Developer). Nothing is wrong.', buttons: ['Ok'] });
        return 'Shown.';
      case 'gpuFailure': {
        // The next start sees a graphics choice that never showed a picture, as after a black window, and takes it back
        await fs.writeFile(o.systemFile, JSON.stringify({ ...o.readSystem(), gpu: 'simulated-failure', gpuTrial: true, gpuReverted: undefined }));
        o.log('developer: simulated GPU failure, restarting');
        app.relaunch(); app.exit(0);
        return 'Restarting.';
      }
      case 'gc': {
        const wc = e.sender;
        await wc.executeJavaScript('typeof gc === "function" ? (gc(), true) : false');
        return 'ok';
      }
      default: throw new Error('Unknown test.');
    }
  });
}
