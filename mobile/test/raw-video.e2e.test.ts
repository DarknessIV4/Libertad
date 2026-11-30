import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

// The whole raw stream in a real Chromium: a sender and a viewer in one page, joined by a real data channel. A fake "phone"
// encodes H.264 with WebCodecs and feeds RawSender; RawReceiver decodes what arrives and a <video> shows it. Frames are
// then dropped on the way to see that the viewer asks for a keyframe and the picture comes back. Skipped when Playwright /
// Chromium (with H.264) are not installed.
const require = createRequire(import.meta.url);
let chromium: { launch(o?: object): Promise<any> } | null = null;
try { chromium = require('playwright').chromium; } catch { try { chromium = require('playwright-core').chromium; } catch { /* skipped below */ } }

async function makeBundle(): Promise<string> {
  const bundle = await build({
    stdin: {
      contents: `
        import { RawSender, RawReceiver } from './src/lib/raw-video.ts';
        window.run = async (cfg) => {
          const { w, h } = cfg;
          const calls = { keyFrames: 0, bitrates: [] };
          let listener = null, forceKey = false;
          const hub = { subscribe(cb) { listener = cb; return () => { listener = null; }; }, keyFrame() { calls.keyFrames++; forceKey = true; }, setBitrate(b) { calls.bitrates.push(b); } };
          const supported = (await VideoEncoder.isConfigSupported({ codec: 'avc1.42E01F', width: w, height: h, avc: { format: 'annexb' } })).supported;
          if (!supported) return { skipped: 'no H.264 encoder' };
          let pieces = 0, bigFrames = 0;
          const enc = new VideoEncoder({
            output: chunk => { const d = new Uint8Array(chunk.byteLength); chunk.copyTo(d); if (d.length > 16000) bigFrames++; listener && listener({ key: chunk.type === 'key', ts: chunk.timestamp, data: d }); },
            error: e => console.error(e)
          });
          enc.configure({ codec: 'avc1.42E01F', width: w, height: h, bitrate: 2000000, framerate: 15, avc: { format: 'annexb' }, latencyMode: 'realtime' });
          const canvas = new OffscreenCanvas(w, h); const g = canvas.getContext('2d');
          const colours = ['#ff0000', '#00ff00', '#0000ff'];
          let n = 0;
          const phone = setInterval(() => {
            g.fillStyle = colours[Math.floor(n / 8) % 3]; g.fillRect(0, 0, w, h);
            // noise on the left third, so a keyframe is too big for one message
            for (let i = 0; i < 600; i++) { g.fillStyle = 'rgb(' + (Math.random() * 255 | 0) + ',' + (Math.random() * 255 | 0) + ',' + (Math.random() * 255 | 0) + ')'; g.fillRect(Math.random() * w / 3, Math.random() * h, 12, 12); }
            const f = new VideoFrame(canvas, { timestamp: n * 66666 });
            enc.encode(f, { keyFrame: forceKey || n === 0 }); forceKey = false; f.close(); n++;
          }, 66);

          const a = new RTCPeerConnection(), b = new RTCPeerConnection();
          a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate);
          b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate);
          const dcA = a.createDataChannel('lv-video', { ordered: true, maxRetransmits: 0 });
          let dropping = false, count = 0;
          const send = dcA.send.bind(dcA);
          dcA.send = m => { pieces++; if (dropping && ++count % 4 === 0) return; send(m); };
          const tx = new RawSender(dcA, 8000000, hub);
          let rx = null, failed = '', first = 0;
          const t0 = performance.now();
          b.ondatachannel = e => { rx = new RawReceiver(e.channel, { first() { first = performance.now() - t0; }, fail(why) { failed = why; } }); };
          await a.setLocalDescription(await a.createOffer());
          await b.setRemoteDescription(a.localDescription);
          await b.setLocalDescription(await b.createAnswer());
          await a.setRemoteDescription(b.localDescription);
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          for (let i = 0; i < 80 && !first; i++) await sleep(100);
          if (!first) return { error: 'no first picture', failed, calls };

          const video = document.createElement('video'); video.muted = true; video.srcObject = new MediaStream([rx.track]); document.body.append(video); await video.play();
          let shown = 0; const tick = () => { shown++; video.requestVideoFrameCallback(tick); }; video.requestVideoFrameCallback(tick);
          const seen = new Set();
          const look = () => {
            if (!video.videoWidth) return;
            const c = document.createElement('canvas'); c.width = 4; c.height = 4; const x = c.getContext('2d');
            x.drawImage(video, video.videoWidth * 0.7, video.videoHeight / 2, 4, 4, 0, 0, 4, 4);
            const p = x.getImageData(2, 2, 1, 1).data;
            seen.add(p[0] > 200 && p[1] < 80 && p[2] < 80 ? 'red' : p[1] > 200 && p[0] < 80 && p[2] < 80 ? 'green' : p[2] > 200 && p[0] < 80 && p[1] < 80 ? 'blue' : 'other');
          };
          for (let i = 0; i < 40; i++) { await sleep(100); look(); }
          const clean = { shown, colours: [...seen].filter(c => c !== 'other'), size: [video.videoWidth, video.videoHeight] };

          // Frames lost on the way
          const keysBefore = calls.keyFrames; dropping = true; await sleep(1500); dropping = false;
          const shownAfterLoss = shown; await sleep(3000);
          const recovered = shown - shownAfterLoss;
          const rows = Object.fromEntries(rx.rows());
          const sentRows = Object.fromEntries(tx.rows());
          tx.close(); const stopped = listener === null;
          rx.close(); clearInterval(phone); enc.close(); a.close(); b.close();
          return { first, clean, keysAsked: calls.keyFrames - keysBefore, recovered, failed, rows, sentRows, stopped, bigFrames, pieces, lastBitrate: calls.bitrates.at(-1) };
        };`,
      resolveDir: process.cwd(), sourcefile: 'entry.ts', loader: 'ts'
    },
    bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022'
  });
  return bundle.outputFiles[0].text;
}

test('phone H.264 over a data channel to a viewer, and back after frames were lost', { skip: !chromium && 'Playwright is not installed', timeout: 90000 }, async () => {
  const code = await makeBundle();
  const browser = await chromium!.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const page = await browser.newPage();
    page.on('console', (m: { text(): string }) => process.stderr.write(`[page] ${m.text()}\n`));
    await page.route('https://libertad.test/', (r: { fulfill(o: object): unknown }) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>t</title>' }));
    await page.goto('https://libertad.test/');
    await page.evaluate(code);
    const r = await page.evaluate(() => (window as any).run({ w: 640, h: 360 }));
    if (process.env.RAW_DEBUG) console.log(JSON.stringify(r));
    if (r.skipped) return;
    assert.ok(!r.error, JSON.stringify(r));
    assert.ok(r.bigFrames > 0, 'a frame was too big for one message, so pieces were put together');
    assert.deepEqual(r.clean.size, [640, 360]);
    assert.ok(r.clean.shown > 20, `frames shown: ${r.clean.shown}`);
    assert.ok(r.clean.colours.length >= 2, `the picture changes colour as the phone's does: ${r.clean.colours}`);
    assert.ok(r.keysAsked >= 1, 'the viewer asked for a keyframe after the loss');
    assert.ok(r.recovered > 15, `the picture came back: ${r.recovered} frames after the loss`);
    assert.equal(r.failed, '');
    assert.ok(r.stopped, 'closing the sender lets go of the encoder');
    assert.equal(r.lastBitrate, 0, 'the encoder goes back to its own rate');
  } finally {
    await browser.close();
  }
});
