import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  DEFAULT_COMPAT, blockedCodecs, brandList, chromeMeta, compatScript, firefoxAgent, identityHeaders, parseCompat, YT_FRAME_HOSTS, YT_HOSTS
} from '../src/core/yt-compat.ts';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const host = { os: 'linux', arch: 'x64', chromeVersion: '142.0.7444.175', osRelease: '6.8.0-45-generic' };

test('settings from a file are cleaned up, and a bad or missing one gives the defaults', () => {
  assert.deepEqual(parseCompat(undefined), DEFAULT_COMPAT);
  assert.deepEqual(parseCompat({ identity: 'edge', codecs: 7 }), DEFAULT_COMPAT);
  assert.deepEqual(parseCompat({ identity: 'firefox', codecs: 'off' }), { identity: 'firefox', codecs: 'off' });
});

test('the brand list has the product, Chromium and one made-up brand, as Chromium orders them', () => {
  for (const major of [120, 131, 140, 142, 150]) {
    const list = brandList(major, String(major));
    assert.equal(list.length, 3);
    assert.ok(list.some(b => b.brand === 'Google Chrome' && b.version === String(major)));
    assert.ok(list.some(b => b.brand === 'Chromium' && b.version === String(major)));
    assert.ok(list.some(b => /^Not.A.Brand$/.test(b.brand)));
  }
  // Chrome 124 and 131 as real Chrome sends them
  assert.equal(chromeMeta(UA, { ...host, chromeVersion: '124.0.6367.60' }).secChUa, '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"');
  assert.equal(chromeMeta(UA, { ...host, chromeVersion: '131.0.6778.86' }).secChUa, '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"');
});

test('the client hints say the same Chrome as the user agent, on each system', () => {
  const lin = chromeMeta(UA, host), win = chromeMeta(UA, { ...host, os: 'win32' }), mac = chromeMeta(UA, { ...host, os: 'darwin', arch: 'arm64' });
  assert.equal(lin.metadata.platform, 'Linux'); assert.equal(lin.platform, 'Linux x86_64'); assert.equal(lin.metadata.platformVersion, '6.8.0');
  assert.equal(win.metadata.platform, 'Windows'); assert.equal(win.platform, 'Win32');
  assert.equal(mac.metadata.platform, 'macOS'); assert.equal(mac.metadata.architecture, 'arm'); assert.equal(mac.platform, 'MacIntel');
  assert.equal(lin.userAgent, UA);
  assert.equal(lin.fullVersion, '142.0.7444.175');
  assert.ok(lin.metadata.fullVersionList.every(b => b.version === '142.0.7444.175' || /^\d+\.0\.0\.0$/.test(b.version)));
  // an odd version string does not break it
  assert.equal(chromeMeta(UA, { ...host, chromeVersion: 'garbage' }).fullVersion, '140.0.0.0');
});

test('Firefox asks as Firefox does, without the name of any other browser', () => {
  for (const os of ['win32', 'darwin', 'linux']) {
    const ua = firefoxAgent(os);
    assert.match(ua, /Gecko\/20100101 Firefox\/\d+\.0$/);
    assert.doesNotMatch(ua, /Chrome|Electron|Safari/);
  }
});

test('which codecs are blocked', () => {
  assert.equal(blockedCodecs('off'), null);
  const h264 = new RegExp(blockedCodecs('h264')!, 'i'), noAv1 = new RegExp(blockedCodecs('no-av1')!, 'i');
  for (const t of ['video/mp4; codecs="av01.0.05M.08"', 'video/webm; codecs="vp09.00.51.08"', 'video/webm; codecs="vp9"']) assert.match(t, h264);
  for (const t of ['video/mp4; codecs="avc1.640028"', 'audio/mp4; codecs="mp4a.40.2"', 'audio/webm; codecs="opus"']) { assert.doesNotMatch(t, h264); assert.doesNotMatch(t, noAv1); }
  assert.match('video/mp4; codecs="av01.0.05M.08"', noAv1);
  assert.doesNotMatch('video/webm; codecs="vp09.00.51.08"', noAv1);
});

test('only YouTube addresses are the player\'s', () => {
  for (const h of ['www.youtube.com', 'www.youtube-nocookie.com', 'rr3---sn-abc.googlevideo.com', 'i.ytimg.com']) assert.ok(YT_HOSTS.test(h), h);
  for (const h of ['accounts.google.com', 'youtube.com.evil.example', 'notyoutube.com', 'example.com']) assert.ok(!YT_HOSTS.test(h), h);
  assert.ok(YT_FRAME_HOSTS.test('www.youtube.com') && !YT_FRAME_HOSTS.test('i.ytimg.com'));
});

// Runs the script in a made-up page the way the frame would see it
function page(hostname: string, withBrand = false) {
  const calls: string[] = [];
  class MediaSource { static isTypeSupported(t: string) { calls.push(t); return true; } }
  class HTMLMediaElement { canPlayType(t: string) { calls.push(t); return 'probably'; } }
  class MediaCapabilities { decodingInfo(c: any) { calls.push(c.video.contentType); return Promise.resolve({ supported: true, smooth: true, powerEfficient: true }); } }
  class NavigatorUAData {
    get brands() { return withBrand ? [{ brand: 'Google Chrome', version: '142' }] : [{ brand: 'Chromium', version: '142' }, { brand: 'Not A;Brand', version: '99' }]; }
    getHighEntropyValues() { return Promise.resolve({ platform: 'Linux' }); }
  }
  class Navigator { get userAgentData() { return uad; } }
  const uad = new NavigatorUAData();
  const nav = new Navigator();
  const win: any = { MediaSource, HTMLMediaElement, MediaCapabilities, Navigator, navigator: nav, location: { hostname }, performance: { timeOrigin: 1, now: () => 2 }, Date, Object, Promise, Proxy, Reflect, RegExp };
  win.window = win; win.globalThis = win;
  return { win, calls, MediaSource, el: new HTMLMediaElement(), caps: new MediaCapabilities(), uad: uad as any };
}
const run = (code: string, win: object) => vm.runInNewContext(code, win);

test('the script takes AV1 and VP9 out of what the player is told, and nothing else', async () => {
  const p = page('www.youtube-nocookie.com');
  run(compatScript('chrome', 'h264', chromeMeta(UA, host)), p.win);
  assert.equal(p.win.MediaSource.isTypeSupported('video/mp4; codecs="av01.0.05M.08"'), false);
  assert.equal(p.win.MediaSource.isTypeSupported('video/webm; codecs="vp09.00.51.08"'), false);
  assert.equal(p.win.MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"'), true);
  assert.equal(p.el.canPlayType('video/webm; codecs="vp9"'), '');
  assert.equal(p.el.canPlayType('video/mp4; codecs="avc1.640028"'), 'probably');
  assert.deepEqual({ ...(await p.caps.decodingInfo({ video: { contentType: 'video/mp4; codecs="av01.0.08M.08"' } })) }, { supported: false, smooth: false, powerEfficient: false });
  assert.equal((await p.caps.decodingInfo({ video: { contentType: 'video/mp4; codecs="avc1.640028"' } })).supported, true);
  // blocked types never reach the real decoder check
  assert.deepEqual(p.calls.filter(c => /av01|vp09|vp9/.test(c)), []);
});

test('with the codecs left alone nothing is changed', () => {
  const p = page('www.youtube.com');
  const before = p.win.MediaSource.isTypeSupported;
  run(compatScript('off', 'off', chromeMeta(UA, host)), p.win);
  assert.equal(p.win.MediaSource.isTypeSupported, before);
  assert.equal(p.win.chrome, undefined);
});

test('the script does nothing on a page that is not YouTube', () => {
  const p = page('example.com');
  const before = p.win.MediaSource.isTypeSupported;
  run(compatScript('chrome', 'h264', chromeMeta(UA, host)), p.win);
  assert.equal(p.win.MediaSource.isTypeSupported, before);
  assert.equal(p.win.chrome, undefined);
});

test('as Chrome the page gets window.chrome and the brands Chrome has', async () => {
  const p = page('www.youtube.com');
  const meta = chromeMeta(UA, host);
  run(compatScript('chrome', 'off', meta), p.win);
  assert.equal(typeof p.win.chrome.loadTimes, 'function');
  assert.equal(typeof p.win.chrome.csi().startE, 'number');
  assert.ok(p.uad.brands.some((b: any) => b.brand === 'Google Chrome'));
  assert.deepEqual([...p.uad.brands.map((b: any) => b.brand)].sort(), meta.brands.map(b => b.brand).sort());
  const high = await p.uad.getHighEntropyValues(['fullVersionList']);
  assert.equal(high.platform, 'Linux');
  assert.ok(high.fullVersionList.some((b: any) => b.brand === 'Google Chrome' && b.version === '142.0.7444.175'));
});

test('a browser that already says Chrome is left as it is', () => {
  const p = page('www.youtube.com', true);
  const before = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(p.uad), 'brands');
  run(compatScript('chrome', 'off', chromeMeta(UA, host)), p.win);
  assert.deepEqual(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(p.uad), 'brands'), before);
});

test('as Firefox the page loses what only Chromium has', () => {
  const p = page('www.youtube.com');
  p.win.chrome = { runtime: {} };
  run(compatScript('firefox', 'off', chromeMeta(UA, host)), p.win);
  assert.equal(p.win.chrome, undefined);
  assert.equal(p.win.navigator.userAgentData, undefined);
  assert.equal(p.win.navigator.vendor, '');
  assert.equal(p.win.navigator.productSub, '20100101');
});

test('an Electron page with an empty window.chrome gets what Chrome\'s has, and what is there is kept', () => {
  const p = page('www.youtube.com');
  const mine = () => 'mine';
  p.win.chrome = { loadTimes: mine };
  run(compatScript('chrome', 'off', chromeMeta(UA, host)), p.win);
  assert.equal(p.win.chrome.loadTimes, mine);
  assert.deepEqual([...Object.keys(p.win.chrome)].sort(), ['app', 'csi', 'loadTimes']);
  const q = page('www.youtube.com');
  q.win.chrome = {};
  run(compatScript('chrome', 'off', chromeMeta(UA, host)), q.win);
  assert.deepEqual([...Object.keys(q.win.chrome)].sort(), ['app', 'csi', 'loadTimes']);
});

test('the request headers say the same browser as the frame', () => {
  const meta = chromeMeta(UA, host);
  const electron = () => ({ 'User-Agent': UA, 'sec-ch-ua': '"Chromium";v="142", "Not_A Brand";v="99"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Linux"', Accept: '*/*' });
  const c = electron();
  assert.equal(identityHeaders('chrome', c, meta, 'linux'), true);
  assert.equal(c['sec-ch-ua'], meta.secChUa);
  assert.match(c['sec-ch-ua'], /Google Chrome/);
  assert.equal(c['sec-ch-ua-mobile'], '?0');
  assert.equal(c.Accept, '*/*');
  // a request that carries no hints is not given any
  const bare: Record<string, string> = { 'User-Agent': UA };
  assert.equal(identityHeaders('chrome', bare, meta, 'linux'), false);
  assert.deepEqual(Object.keys(bare), ['User-Agent']);
  const f = electron();
  identityHeaders('firefox', f, meta, 'linux');
  assert.deepEqual(Object.keys(f).filter(k => /^sec-ch/i.test(k)), []);
  assert.match(f['User-Agent'], /Firefox\/\d+/);
  const o = electron();
  assert.equal(identityHeaders('off', o, meta, 'linux'), false);
  assert.deepEqual(o, electron());
});
