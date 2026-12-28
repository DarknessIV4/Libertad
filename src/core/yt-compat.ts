// What the embedded YouTube player is told about the browser it runs in, and which video codecs it may pick.
//
// Why: the player decides what to stream, and whether to go on streaming, from two things the app can influence. First, who is asking:
// Electron's Chromium says "Chromium" in its client hints (never "Google Chrome") and has no window.chrome, and YouTube's attestation
// (the check that lets a stream go on after the first minute or so) can fail for such a browser, which ends as a picture that freezes and
// goes black while the clock runs. Second, which codec it is given: a decoder that cannot follow a stream (VP9 or AV1, usually when the
// player moves to a bigger stream a minute in) stops handing pictures over while sound and clock go on.
// Both are set from outside the frame (electron/yt-compat.ts) using what is in this file, which has no Electron in it so it can be tested.

export type YtIdentity = 'chrome' | 'firefox' | 'off';
export type YtCodecs = 'h264' | 'no-av1' | 'off';
export interface YtCompat { identity: YtIdentity; codecs: YtCodecs }

// Chrome says what it is; H.264 only is the most reliable decoder everywhere (and caps the stream at 1080p, which the frame never shows more of)
export const DEFAULT_COMPAT: YtCompat = { identity: 'chrome', codecs: 'h264' };

export function parseCompat(raw: unknown): YtCompat {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const identity: YtIdentity = r.identity === 'chrome' || r.identity === 'firefox' || r.identity === 'off' ? r.identity : DEFAULT_COMPAT.identity;
  const codecs: YtCodecs = r.codecs === 'h264' || r.codecs === 'no-av1' || r.codecs === 'off' ? r.codecs : DEFAULT_COMPAT.codecs;
  return { identity, codecs };
}

export interface Brand { brand: string; version: string }

// The list of brands the way Chromium builds it: a made-up brand ("Not A Brand" with odd punctuation), "Chromium" and the product, put in
// an order and spelled in a way that follow the major version. A browser that gets this wrong is easy to tell from the real one.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
export function brandList(major: number, version: string, product = 'Google Chrome'): Brand[] {
  const seed = Math.max(0, Math.floor(major));
  const grease: Brand = {
    brand: `Not${GREASE_CHARS[seed % 11]}A${GREASE_CHARS[(seed + 1) % 11]}Brand`,
    version: version === String(major) ? GREASE_VERSIONS[seed % 3] : `${GREASE_VERSIONS[seed % 3]}.0.0.0`
  };
  const order = ORDERS[seed % 6];
  const out: Brand[] = new Array(3);
  out[order[0]] = grease;
  out[order[1]] = { brand: 'Chromium', version };
  out[order[2]] = { brand: product, version };
  return out;
}

export interface ChromeMeta {
  userAgent: string;
  platform: string; // navigator.platform
  brands: Brand[];
  fullVersionList: Brand[];
  fullVersion: string;
  metadata: {
    brands: Brand[]; fullVersionList: Brand[]; fullVersion: string; platform: string; platformVersion: string;
    architecture: string; model: string; mobile: boolean; bitness: string; wow64: boolean;
  };
  secChUa: string; secChUaPlatform: string;
}

export interface Host { os: 'win32' | 'darwin' | 'linux' | string; arch: string; chromeVersion: string; osRelease?: string }

const quoted = (list: Brand[]) => list.map(b => `"${b.brand}";v="${b.version}"`).join(', ');

// The user agent is the app's own (already without the Electron and app names); the hints are made to say the same Chrome
export function chromeMeta(userAgent: string, host: Host): ChromeMeta {
  const full = /^\d+(\.\d+){1,3}$/.test(host.chromeVersion) ? host.chromeVersion : '140.0.0.0';
  const major = Number(full.split('.')[0]);
  const brands = brandList(major, String(major));
  const fullVersionList = brandList(major, full);
  const win = host.os === 'win32', mac = host.os === 'darwin';
  const arm = /arm/i.test(host.arch);
  const platformName = win ? 'Windows' : mac ? 'macOS' : 'Linux';
  const platformVersion = win ? '10.0.0' : mac ? '14.6.0' : (host.osRelease ?? '').split('-')[0].replace(/[^0-9.]/g, '') || '6.8.0';
  return {
    userAgent,
    platform: win ? 'Win32' : mac ? 'MacIntel' : 'Linux x86_64',
    brands, fullVersionList, fullVersion: full,
    metadata: {
      brands, fullVersionList, fullVersion: full, platform: platformName, platformVersion,
      architecture: arm ? 'arm' : 'x86', model: '', mobile: false, bitness: '64', wow64: false
    },
    secChUa: quoted(brands),
    secChUaPlatform: `"${platformName}"`
  };
}

export const FIREFOX_VERSION = '140.0';
export function firefoxAgent(os: string): string {
  const system = os === 'win32' ? 'Windows NT 10.0; Win64; x64' : os === 'darwin' ? 'Macintosh; Intel Mac OS X 10.15' : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${system}; rv:${FIREFOX_VERSION}) Gecko/20100101 Firefox/${FIREFOX_VERSION}`;
}

// The request headers that say the same thing as the frame's scripts do (the fallback when the protocol cannot be used): the client hints
// become Chrome's, or are taken away and the user agent replaced for Firefox. Returns whether it changed anything.
export function identityHeaders(who: YtIdentity, h: Record<string, string>, meta: ChromeMeta, os: string): boolean {
  if (who === 'off') return false;
  const hintKeys = Object.keys(h).filter(k => /^sec-ch-ua/i.test(k));
  if (who === 'firefox') {
    for (const k of hintKeys) delete h[k];
    h['User-Agent'] = firefoxAgent(os);
    return true;
  }
  let changed = false;
  for (const k of hintKeys) {
    const to = /^sec-ch-ua$/i.test(k) ? meta.secChUa : /^sec-ch-ua-platform$/i.test(k) ? meta.secChUaPlatform : null;
    if (to !== null && h[k] !== to) { h[k] = to; changed = true; }
  }
  return changed;
}

// Which codec names the player is told this browser cannot play. A string is matched anywhere in the type ("video/webm; codecs=\"vp09.00.51.08\"").
export function blockedCodecs(codecs: YtCodecs): string | null {
  if (codecs === 'h264') return 'av01|av1|vp09|vp9';
  if (codecs === 'no-av1') return 'av01|av1';
  return null;
}

// The addresses that are YouTube's own (the player, its pictures and the servers the stream comes from)
export const YT_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com|googlevideo\.com|ytimg\.com)$/i;
export const YT_FRAME_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i;

// Runs in the player's frame before any of its own scripts, as the main world's first code. Written as one plain template string:
// no backslashes in its text, because it lives in a template string. The settings arrive as JSON.
export function compatScript(identity: YtIdentity, codecs: YtCodecs, meta: ChromeMeta): string {
  const cfg = {
    identity,
    block: blockedCodecs(codecs),
    brands: meta.brands, fullVersionList: meta.fullVersionList, fullVersion: meta.fullVersion,
    platform: meta.metadata.platform, platformVersion: meta.metadata.platformVersion, architecture: meta.metadata.architecture
  };
  return `(() => {
  try {
    if (!/(^|[.])youtube(-nocookie)?[.]com$/.test(location.hostname)) return;
    const cfg = ${JSON.stringify(cfg)};
    const define = (obj, name, get) => { try { Object.defineProperty(obj, name, { get, set: undefined, configurable: true, enumerable: true }); } catch (e) {} };
    // A function that keeps looking native (a Proxy of the real one prints as native code)
    const wrap = (obj, name, make) => {
      try {
        const orig = obj && obj[name];
        if (typeof orig !== 'function') return;
        Object.defineProperty(obj, name, { value: new Proxy(orig, { apply: (target, self, args) => make(target, self, args) }), writable: true, configurable: true, enumerable: false });
      } catch (e) {}
    };

    // Codecs: what this browser is said not to play is never chosen by the player
    if (cfg.block) {
      const re = new RegExp(cfg.block, 'i');
      const bad = t => typeof t === 'string' && re.test(t);
      if (typeof MediaSource !== 'undefined') wrap(MediaSource, 'isTypeSupported', (t, s, a) => (bad(a[0]) ? false : Reflect.apply(t, s, a)));
      if (typeof HTMLMediaElement !== 'undefined') wrap(HTMLMediaElement.prototype, 'canPlayType', (t, s, a) => (bad(a[0]) ? '' : Reflect.apply(t, s, a)));
      if (typeof MediaCapabilities !== 'undefined') wrap(MediaCapabilities.prototype, 'decodingInfo', (t, s, a) => {
        const c = a[0];
        const type = c && ((c.video && c.video.contentType) || '');
        if (bad(type)) return Promise.resolve({ supported: false, smooth: false, powerEfficient: false });
        return Reflect.apply(t, s, a);
      });
    }

    if (cfg.identity === 'chrome') {
      // Chrome's pages have window.chrome with loadTimes, csi and app; Electron's has the object, empty (or not at all)
      const noop = () => {};
      if (!window.chrome) { try { Object.defineProperty(window, 'chrome', { value: {}, writable: true, configurable: true, enumerable: true }); } catch (e) {} }
      const c = window.chrome;
      const add = (name, value) => { try { if (c && !(name in c)) Object.defineProperty(c, name, { value, writable: true, configurable: true, enumerable: true }); } catch (e) {} };
      add('loadTimes', () => ({ requestTime: performance.timeOrigin / 1000, startLoadTime: performance.timeOrigin / 1000, commitLoadTime: performance.timeOrigin / 1000, finishDocumentLoadTime: 0, finishLoadTime: 0, firstPaintTime: 0, firstPaintAfterLoadTime: 0, navigationType: 'Other', wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2', wasAlternateProtocolAvailable: false, connectionInfo: 'h2' }));
      add('csi', () => ({ startE: Math.round(performance.timeOrigin), onloadT: Date.now(), pageT: performance.now(), tran: 15 }));
      add('app', { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' }, getDetails: noop, getIsInstalled: noop, installState: noop, runningState: noop });
      // The hints that JavaScript reads agree with the ones sent with each request (normally the browser's own already do)
      const uad = navigator.userAgentData;
      if (uad && !(uad.brands || []).some(b => b.brand === 'Google Chrome')) {
        const proto = Object.getPrototypeOf(uad);
        define(proto, 'brands', () => cfg.brands.map(b => ({ brand: b.brand, version: b.version })));
        wrap(proto, 'getHighEntropyValues', (t, s, a) => Reflect.apply(t, s, a).then(v => Object.assign({}, v, { brands: cfg.brands, fullVersionList: cfg.fullVersionList, uaFullVersion: cfg.fullVersion })));
      }
    } else if (cfg.identity === 'firefox') {
      // Firefox has none of what only Chromium has
      try { delete Navigator.prototype.userAgentData; } catch (e) {}
      try { delete window.chrome; } catch (e) {}
      define(navigator, 'vendor', () => '');
      define(navigator, 'productSub', () => '20100101');
      define(navigator, 'oscpu', () => (cfg.platform === 'Windows' ? 'Windows NT 10.0; Win64; x64' : cfg.platform === 'macOS' ? 'Intel Mac OS X 10.15' : 'Linux x86_64'));
    }
  } catch (e) {}
})();`;
}
