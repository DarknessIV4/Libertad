// Whether this computer can really send a video codec through WebRTC, asked before a test starts.
// Neither the browser's lists (RTCRtpSender.getCapabilities, mediaCapabilities.encodingInfo) nor the WebCodecs encoder (the one the
// Developer tab's codec table asks) are the judge: they can disagree with the encoder that WebRTC itself uses (WebRTC may carry an
// encoder of its own that WebCodecs does not have). So the codec is tried the way the tests use it: a small picture is sent from one
// peer connection to another on this computer with only that codec offered, and the codec counts as working when the sender encoded
// frames AND the viewer decoded some. About a second for a codec that works; the answer is kept.
import type { CodecChoice } from '../core/bench-report.ts';

export type EncodableCodec = Exclude<CodecChoice, 'auto'>;
export interface EncodeSupport { ok: boolean; hw: boolean | null; why: string; encoder?: string; ms?: number }

export const CODEC_NAME: Record<EncodableCodec, string> = { 'video/H264': 'H.264', 'video/VP8': 'VP8', 'video/VP9': 'VP9', 'video/AV1': 'AV1' };

const cache = new Map<string, Promise<EncodeSupport>>();
const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

type Stat = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function probe(mime: EncodableCodec): Promise<EncodeSupport> {
  const name = CODEC_NAME[mime];
  const t0 = performance.now();
  const none = (why: string): EncodeSupport => ({ ok: false, hw: null, why, ms: Math.round(performance.now() - t0) });
  if (typeof RTCPeerConnection === 'undefined' || typeof RTCRtpSender === 'undefined') return { ok: true, hw: null, why: '' };
  const caps = RTCRtpSender.getCapabilities?.('video');
  const mine = caps?.codecs.filter(c => c.mimeType.toLowerCase() === mime.toLowerCase()) ?? [];
  if (!mine.length) return none(`This browser does not offer ${name} for sending.`);
  const support = caps!.codecs.filter(c => /^video\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));

  // A moving picture to send (a still one would give the encoder one frame and nothing more)
  const canvas = document.createElement('canvas');
  canvas.width = 1280; canvas.height = 720;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { ok: true, hw: null, why: '' };
  let n = 0;
  const draw = () => {
    ctx.fillStyle = `hsl(${(n * 7) % 360} 55% 38%)`; ctx.fillRect(0, 0, 1280, 720);
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    for (let y = 30; y < 700; y += 28) ctx.fillRect(40 + ((n * 9 + y * 5) % 600), y, 220 + (y % 90), 10);
    n++;
  };
  draw();
  const timer = setInterval(draw, 33);
  const stream = canvas.captureStream(30);
  // The viewer decodes what is shown, so the picture goes into a small video on the page (off the visible part of it)
  const sink = document.createElement('video');
  sink.muted = true; sink.playsInline = true;
  // In the viewport but invisible: a video that is off the page may not be decoded at all
  sink.style.cssText = 'position:fixed;right:0;bottom:0;width:16px;height:16px;opacity:0.01;pointer-events:none;';
  document.body.appendChild(sink);
  const cS = new RTCPeerConnection({ iceServers: [] }), cR = new RTCPeerConnection({ iceServers: [] });
  try {
    cS.addEventListener('icecandidate', e => { if (e.candidate) cR.addIceCandidate(e.candidate).catch(() => {}); });
    cR.addEventListener('icecandidate', e => { if (e.candidate) cS.addIceCandidate(e.candidate).catch(() => {}); });
    cR.addEventListener('track', e => { sink.srcObject = new MediaStream([e.track]); sink.play().catch(() => {}); });
    const track = stream.getVideoTracks()[0];
    const sender = cS.addTrack(track, stream);
    const tr = cS.getTransceivers().find(t => t.sender === sender);
    try { tr?.setCodecPreferences([...mine, ...support]); } catch { /* the default order: the codec may then not be the one used */ }
    await cS.setLocalDescription(await cS.createOffer());
    await cR.setRemoteDescription(cS.localDescription!);
    await cR.setLocalDescription(await cR.createAnswer());
    await cS.setRemoteDescription(cR.localDescription!);
    for (let i = 0; i < 100 && !(cS.connectionState === 'connected' && cR.connectionState === 'connected'); i++) {
      if (cS.connectionState === 'failed' || cR.connectionState === 'failed') break;
      await wait(50);
    }
    let encoded = 0, decoded = 0, encoder = '', hw: boolean | null = null, codecSeen = '';
    for (let i = 0; i < 40; i++) { // as soon as both numbers move; at most about 5 s after the connection
      const [rs, rr] = await Promise.all([cS.getStats(), cR.getStats()]);
      const s = [...rs.values()] as Stat[], r = [...rr.values()] as Stat[];
      const out = s.find(x => x.type === 'outbound-rtp' && x.kind === 'video');
      const inb = r.find(x => x.type === 'inbound-rtp' && x.kind === 'video');
      encoded = Number(out?.framesEncoded) || 0; decoded = Number(inb?.framesDecoded) || 0;
      encoder = String(out?.encoderImplementation ?? '');
      hw = typeof out?.powerEfficientEncoder === 'boolean' ? out.powerEfficientEncoder : /vaapi|encodeaccelerator|externalencoder/i.test(encoder) ? true : /libvpx|libaom|openh264|software/i.test(encoder) ? false : null;
      codecSeen = String(s.find(x => x.id === out?.codecId)?.mimeType ?? '');
      if (encoded > 0 && decoded > 0) break;
      await wait(100);
    }
    if (encoded > 0 && decoded > 0) {
      // Offered alone, so anything else coming out would be the browser ignoring the choice
      if (codecSeen && codecSeen.toLowerCase() !== mime.toLowerCase()) return none(`This device cannot send ${name}: the browser sent ${codecSeen.replace('video/', '')} instead.`);
      return { ok: true, hw, why: '', encoder, ms: Math.round(performance.now() - t0) };
    }
    if (encoded > 0) return none(`This device cannot send ${name}: its encoder made pictures, but the viewer could not decode any of them.`);
    return none(`This device cannot encode ${name}: it has no working hardware encoder (graphics chip) and no working software encoder (processor) for it in this app.`);
  } catch {
    return { ok: true, hw: null, why: '' }; // the probe itself failed: not a verdict on the codec (the test stops by itself if nothing is encoded)
  } finally {
    clearInterval(timer);
    try { cS.close(); cR.close(); } catch { /* closed */ }
    stream.getTracks().forEach(t => t.stop());
    sink.srcObject = null; sink.remove();
  }
}

// Cached per codec: the answer does not change while the app runs
export function encodeSupport(mime: EncodableCodec, _height = 1080, _fps = 30, _bitrateMbit = 8): Promise<EncodeSupport> {
  let p = cache.get(mime);
  if (!p) {
    p = Promise.race([probe(mime), new Promise<EncodeSupport>(r => setTimeout(() => r({ ok: true, hw: null, why: '' }), 9000))]);
    p.then(r => console.debug(`[encode-check] ${mime}: ${r.ok ? 'works' : 'no'}${r.encoder ? `, ${r.encoder}` : ''}${r.hw == null ? '' : r.hw ? ' (hardware)' : ' (software)'}${r.ms != null ? `, ${r.ms} ms` : ''}${r.why ? ` - ${r.why}` : ''}`));
    cache.set(mime, p);
  }
  return p;
}
