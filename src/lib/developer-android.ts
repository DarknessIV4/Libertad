// Settings > Developer on the phone: the same calls as the desktop's `developer` API (electron/developer.ts), so that
// DeveloperSettings.svelte and DeveloperMore.svelte show both. The numbers that only the Node backend knows (memory, storage, the log,
// the DHT, torrents) come from it (mobile/nodejs/src/developer.ts); what the WebView knows (phone model, WebView version, display,
// permissions) is read here. Pure apart from what is handed in, so it can be tested without a phone.
import type { DeveloperActivity, DeveloperEnvironment, DeveloperLive, DeveloperReport } from './native.ts';
import type { CallMethod } from '../../mobile/shared/protocol.ts';

export type DeveloperCall = <T>(method: CallMethod, ...args: unknown[]) => Promise<T>;

// What the Node backend answers to developer.report
interface BackendReport {
  node: string; v8: string; arch: string; kernel: string; hostname: string; cpu: string; cores: number; cpuMhz: number;
  userData: string; logBytes: number; live: DeveloperLive;
}
interface DhtInfo { running: boolean; bootstrapped: boolean; host: string; port: number; firewalled: boolean; randomized: boolean; online: number; friends: number; nodes?: number }
interface Storage { dir: string; total: number; buckets: Record<string, number>; free: number; disk: number }
interface Crashes { list: { line: string; gpu: boolean }[]; gpuRestarts: number }

// What the page itself can tell, handed in so that tests need no browser
export interface PagePhone {
  userAgent: string;
  language: string;
  screen: { width: number; height: number; colorDepth: number };
  pixelRatio: number;
  // The installed app: version and build (from the update plugin); '' when it cannot say
  version: () => Promise<string>;
  // Whether the page is drawn by the video chip (WebGL names the renderer), '' when WebGL is missing
  renderer: () => string;
  permissions: () => Promise<Record<string, string>>;
  share: (name: string, text: string) => Promise<'shared' | 'cancelled' | 'unavailable'>;
  copy: (text: string) => Promise<boolean>;
  notify: () => Promise<string>;
}

// "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A; wv) AppleWebKit/537.36 ... Chrome/126.0.6478.71 Mobile Safari/537.36"
export function parseAndroidAgent(ua: string): { android: string; model: string; webview: string } {
  const a = /Android\s+([\d.]+)(?:;\s*([^;)]+))?/i.exec(ua);
  const model = (a?.[2] ?? '').replace(/\s*Build\/.*$/i, '').replace(/^\s*wv\s*$/i, '').trim();
  return { android: a?.[1] ?? '', model, webview: /Chrome\/([\d.]+)/i.exec(ua)?.[1] ?? '' };
}

const stamp = (d = new Date()) => d.toISOString().replace(/[:T]/g, '-').slice(0, 19);

export function createDeveloperApi(call: DeveloperCall, phone: PagePhone) {
  const agent = parseAndroidAgent(phone.userAgent);

  async function report(): Promise<DeveloperReport> {
    const [b, version] = await Promise.all([call<BackendReport>('developer.report'), phone.version().catch(() => '')]);
    const renderer = phone.renderer();
    const software = !renderer || /swiftshader|llvmpipe|software/i.test(renderer);
    return {
      app: {
        name: 'Libertad', version: version || 'unknown', electron: '', chrome: agent.webview, node: b.node, v8: b.v8, packaged: true, appImage: '',
        locale: phone.language, execPath: '', userData: b.userData, logFile: 'kept in memory, the last 2000 lines', logBytes: b.logBytes
      },
      device: {
        hostname: agent.model || b.hostname, model: agent.model, os: agent.android ? `Android ${agent.android}` : 'Android', kernel: b.kernel, arch: b.arch,
        cpu: b.cpu, cores: b.cores, cpuMhz: b.cpuMhz, session: '', desktop: ''
      },
      displays: [{
        label: '', width: Math.round(phone.screen.width * phone.pixelRatio), height: Math.round(phone.screen.height * phone.pixelRatio),
        scale: phone.pixelRatio, hz: 0, depth: phone.screen.colorDepth, primary: true, internal: true
      }],
      graphics: {
        hardwareAcceleration: !software, hardwareAccelerationSaved: !software, gpuSetting: '', gpuReverted: '', gpus: [], devices: [],
        features: {}, vaapi: null, libvaDriver: '', ozone: ''
      },
      system: {},
      live: b.live
    };
  }

  // A text the person can take out of the app: the share sheet when the WebView has one, else the clipboard
  async function saveText(name: string, text: string): Promise<string | null> {
    const shared = await phone.share(name, text);
    if (shared === 'shared') return 'Shared.';
    if (shared === 'cancelled') return null;
    return (await phone.copy(text)) ? 'Sharing is not available here, so it was copied to the clipboard.' : 'Could not share or copy it.';
  }

  async function saveLogs(): Promise<string | null> {
    const r = await report();
    const log = await call<string>('developer.logText').catch(() => '');
    const head = [
      `Libertad ${r.app.version} | WebView ${r.app.chrome} | Node ${r.app.node}`,
      `${r.device.model || r.device.hostname} | ${r.device.os} | ${r.device.arch} | ${r.device.cores} cores`,
      `Memory: ${r.live.memFree} free of ${r.live.memTotal} bytes`, ''
    ];
    return saveText(`libertad-log-${stamp()}.txt`, `${head.join('\n')}${log || '(the backend has printed nothing)'}\n`);
  }

  async function environment(): Promise<DeveloperEnvironment> {
    return {
      permissions: await phone.permissions().catch(() => ({})),
      autostart: { enabled: false, path: '' },
      session: { type: '', waylandDisplay: '', display: '', ozone: '', portals: [], portalRunning: false },
      pipewire: null, windowsAudio: null,
      env: { libva: '', xdg: [], proxy: [], resolvedProxy: '' },
      appImage: null
    };
  }

  return {
    report,
    live: () => call<DeveloperLive>('developer.live'),
    saveLogs,
    saveText,
    storage: () => call<Storage>('developer.storage'),
    environment,
    // The phone plays video in another app: no ffmpeg here
    ffmpeg: async () => [] as { ffmpeg: string; ffprobe: string; version: string; hardware: string }[],
    activity: () => call<DeveloperActivity>('developer.activity'),
    crashes: () => call<Crashes>('developer.crashes'),
    logTail: (lines: number) => call<string[]>('developer.logTail', lines),
    setVerbose: (on: boolean) => call<boolean>('developer.setVerbose', on),
    dhtInfo: () => call<DhtInfo>('developer.dhtInfo'),
    test: async (kind: 'notification' | 'errorDialog' | 'gpuFailure' | 'gc'): Promise<string> => {
      if (kind === 'notification') return phone.notify();
      throw new Error('This test is for the computer app.');
    }
  };
}

export type PhoneDeveloperApi = ReturnType<typeof createDeveloperApi>;

// The real page: what a WebView gives
export function browserPhone(version: () => Promise<string>): PagePhone {
  // In a WebView all of these exist; the guards are for running this code on a computer without a page (the backend tests)
  const scr = typeof screen !== 'undefined' ? screen : { width: 0, height: 0, colorDepth: 0 };
  const nav = typeof navigator !== 'undefined' ? navigator : { userAgent: '', language: '' };
  return {
    userAgent: nav.userAgent, language: nav.language, screen: { width: scr.width, height: scr.height, colorDepth: scr.colorDepth },
    pixelRatio: (typeof window !== 'undefined' && window.devicePixelRatio) || 1, version,
    renderer: () => {
      try {
        const gl = document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl');
        if (!gl) return '';
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      } catch { return ''; }
    },
    permissions: async () => {
      const out: Record<string, string> = {};
      for (const name of ['microphone', 'camera', 'notifications']) {
        try { out[name] = (await navigator.permissions.query({ name: name as PermissionName })).state; } catch { out[name] = 'unknown'; }
      }
      return out;
    },
    share: async (name, text) => {
      try {
        const file = new File([text], name, { type: 'text/plain' });
        if (!navigator.canShare?.({ files: [file] })) return 'unavailable';
        await navigator.share({ files: [file], title: name });
        return 'shared';
      } catch (e) { return (e as Error).name === 'AbortError' ? 'cancelled' : 'unavailable'; }
    },
    copy: async text => { try { await navigator.clipboard.writeText(text); return true; } catch { return false; } },
    notify: async () => {
      if (typeof Notification === 'undefined') throw new Error('Notifications are not supported here.');
      if (Notification.permission === 'default') await Notification.requestPermission();
      if (Notification.permission !== 'granted') throw new Error('Notifications are not allowed for this app.');
      new Notification('Libertad test', { body: 'If you can read this, notifications work.' });
      return 'Sent.';
    }
  };
}
