import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeveloperApi, parseAndroidAgent, type PagePhone } from '../src/lib/developer-android.ts';

const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A.240505.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36';

const live = { processes: [{ type: 'Node backend', name: '', pid: 1, cpu: 1, memMB: 90 }], main: { rss: 1, heapUsed: 1, heapTotal: 2 }, memTotal: 8e9, memFree: 2e9, uptime: 5, appUptime: 3, load: [0, 0, 0] };
const backend = { node: '18.20.4', v8: '10.2', arch: 'arm64', kernel: '5.15', hostname: 'localhost', cpu: 'Cortex', cores: 8, cpuMhz: 2800, userData: '/data/libertad', logBytes: 100, live };

function phone(over: Partial<PagePhone> = {}): PagePhone {
  return {
    userAgent: UA, language: 'en-GB', screen: { width: 412, height: 915, colorDepth: 24 }, pixelRatio: 2.625,
    version: async () => '1.4.0 (arm64-v8a)', renderer: () => 'Adreno (TM) 740', permissions: async () => ({ microphone: 'granted' }),
    share: async () => 'shared', copy: async () => true, notify: async () => 'Sent.', ...over
  };
}
const answers: Record<string, unknown> = { 'developer.report': backend, 'developer.logText': 'line one\nline two', 'developer.live': live };
const call = (async (m: string) => { if (m in answers) return answers[m]; throw new Error(`unexpected ${m}`); }) as Parameters<typeof createDeveloperApi>[0];

test('the phone model, Android version and WebView version come out of the user agent', () => {
  assert.deepEqual(parseAndroidAgent(UA), { android: '14', model: 'Pixel 8', webview: '126.0.6478.71' });
  assert.deepEqual(parseAndroidAgent('Mozilla/5.0 (Linux; Android 10; K) Chrome/90.0.1 Mobile'), { android: '10', model: 'K', webview: '90.0.1' });
  assert.deepEqual(parseAndroidAgent('Mozilla/5.0 (X11; Linux x86_64)'), { android: '', model: '', webview: '' });
});

test('the report has the desktop shape, filled from the backend and the page', async () => {
  const r = await createDeveloperApi(call, phone()).report();
  assert.equal(r.app.version, '1.4.0 (arm64-v8a)');
  assert.equal(r.app.chrome, '126.0.6478.71');
  assert.equal(r.app.node, '18.20.4');
  assert.equal(r.device.model, 'Pixel 8');
  assert.equal(r.device.hostname, 'Pixel 8', 'the backend calls every phone "localhost"');
  assert.equal(r.device.os, 'Android 14');
  assert.equal(r.device.cores, 8);
  assert.deepEqual([r.displays[0].width, r.displays[0].height, r.displays[0].scale], [1082, 2402, 2.625]);
  assert.equal(r.graphics.hardwareAcceleration, true);
  assert.deepEqual(r.graphics.features, {});
  assert.equal(r.graphics.vaapi, null);
  assert.equal(r.live, live);
});

test('a page drawn by the processor, or with no WebGL, is reported as having no hardware acceleration', async () => {
  assert.equal((await createDeveloperApi(call, phone({ renderer: () => 'Google SwiftShader' })).report()).graphics.hardwareAcceleration, false);
  assert.equal((await createDeveloperApi(call, phone({ renderer: () => '' })).report()).graphics.hardwareAcceleration, false);
});

test('an app that cannot say its version still gets a report', async () => {
  const r = await createDeveloperApi(call, phone({ version: async () => { throw new Error('no plugin'); } })).report();
  assert.equal(r.app.version, 'unknown');
});

test('saving goes to the share sheet, falls back to the clipboard, and tells a cancel', async () => {
  const sent: string[] = [];
  const api = (p: Partial<PagePhone>) => createDeveloperApi(call, phone({ share: async (n, t) => { sent.push(`${n}|${t.length}`); return 'shared'; }, ...p }));
  assert.equal(await api({}).saveText('r.json', '{}'), 'Shared.');
  assert.equal(await api({ share: async () => 'cancelled' }).saveText('r.json', '{}'), null);
  assert.match((await api({ share: async () => 'unavailable' }).saveText('r.json', '{}'))!, /copied to the clipboard/);
  assert.match((await api({ share: async () => 'unavailable', copy: async () => false }).saveText('r.json', '{}'))!, /Could not/);
  assert.equal(sent[0], 'r.json|2');
});

test('Save logs sends a header and the backend log', async () => {
  let text = '', name = '';
  const r = await createDeveloperApi(call, phone({ share: async (n, t) => { name = n; text = t; return 'shared'; } })).saveLogs();
  assert.equal(r, 'Shared.');
  assert.match(name, /^libertad-log-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d\.txt$/);
  assert.match(text, /^Libertad 1\.4\.0 \(arm64-v8a\) \| WebView 126/);
  assert.match(text, /Pixel 8 \| Android 14/);
  assert.ok(text.endsWith('line one\nline two\n'));
});

test('the desktop-only tests say so, and the notification test is the page\'s', async () => {
  const api = createDeveloperApi(call, phone());
  assert.equal(await api.test('notification'), 'Sent.');
  await assert.rejects(api.test('gpuFailure'), /computer app/);
  assert.deepEqual(await api.ffmpeg(), []);
  const env = await api.environment();
  assert.deepEqual(env.permissions, { microphone: 'granted' });
  assert.equal(env.pipewire, null);
});
