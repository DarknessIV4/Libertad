// Video encoding that stays off the processor. Whether this computer has a video encoder in the graphics card is asked
// of the browser (which follows the "Use hardware acceleration" setting: with it off there is no such encoder to find).
// The codec that has one goes first in the offer or answer; the viewer takes the first it can decode, so nothing breaks
// when it cannot.
import { codecOrder } from '../core/codec-ladder.ts';
import { PREF_MIME, av1Allowed, type CodecPref } from '../core/codec-pref.ts';
import { encodeSupport } from './encode-support.ts';

type EncodingInfo = { supported: boolean; powerEfficient: boolean };
type Caps = { encodingInfo(c: unknown): Promise<EncodingInfo> };

const picks = new Map<string, Promise<string | null>>();

// Whether this computer's graphics card encodes AV1. WebRTC's own report (powerEfficient) is often false for AV1 even on a card
// that can do it, so the WebCodecs encoder is asked as well: it only says "supported" for hardware when there is some.
export async function av1OnGpu(height: number, fps: number, bitrateMbit: number): Promise<boolean> {
  try {
    if (typeof VideoEncoder === 'undefined') return false;
    if (typeof RTCRtpSender !== 'undefined' && !RTCRtpSender.getCapabilities('video')?.codecs.some(c => c.mimeType === 'video/AV1')) return false;
    const width = Math.round(height * 16 / 9);
    for (const codec of ['av01.0.09M.08', 'av01.0.08M.08']) {
      const r = await VideoEncoder.isConfigSupported({ codec, width, height, framerate: fps, bitrate: bitrateMbit * 1_000_000, hardwareAcceleration: 'prefer-hardware', latencyMode: 'realtime' } as VideoEncoderConfig);
      if (r.supported) return true;
    }
  } catch { /* not known here */ }
  return false;
}

// AV1 goes first only when the person turned it on and the graphics card can encode it (powerEfficient, checked below).
// Software AV1 is never picked here: it can overload the processor (the step-down in src/core/codec-ladder.ts covers
// what a software encoder would need).
export function hardwareCodec(height: number, fps: number, bitrateMbit: number, pref: CodecPref = 'auto'): Promise<string | null> {
  const av1 = av1Allowed(pref);
  const key = `${height}:${fps}:${bitrateMbit}:${pref}`;
  let p = picks.get(key);
  if (!p) {
    p = (async () => {
      // A codec chosen in the Share dialog goes first when it really works here (a real picture is sent and decoded to find out), on the
      // graphics card or not. When it does not work, Automatic's rules below apply (with AV1 only if it was the one chosen).
      if (pref !== 'auto') { try { if ((await encodeSupport(PREF_MIME[pref])).ok) return PREF_MIME[pref]; } catch { /* asked below */ } }
      const caps = (navigator as unknown as { mediaCapabilities?: Caps }).mediaCapabilities;
      if (!caps) return null;
      // AV1 was asked for and the card has an AV1 encoder: it goes first even when WebRTC does not report it as efficient
      if (av1 && await av1OnGpu(height, fps, bitrateMbit)) return 'video/AV1';
      for (const mime of codecOrder(av1)) {
        try {
          const info = await caps.encodingInfo({ type: 'webrtc', video: { contentType: mime, width: Math.round(height * 16 / 9), height, bitrate: bitrateMbit * 1_000_000, framerate: fps } });
          if (info.supported && info.powerEfficient) return mime;
        } catch { /* not a codec this browser knows */ }
      }
      return null;
    })();
    picks.set(key, p);
  }
  return p;
}

// Puts the hardware codec first for every video sender of the connection (call before createOffer / createAnswer)
export async function preferHardwareVideo(pc: RTCPeerConnection, track: MediaStreamTrack | null | undefined, bitrateMbit = 8, pref: CodecPref = 'auto'): Promise<string | null> {
  const st = track?.getSettings?.() ?? {};
  const hw = await hardwareCodec(Math.round(st.height ?? 1080), Math.round(st.frameRate ?? 30), bitrateMbit, pref);
  const offered = typeof RTCRtpSender !== 'undefined' ? RTCRtpSender.getCapabilities('video') : null;
  if (!hw || !offered) return null;
  const order = [...offered.codecs.filter(x => x.mimeType === hw), ...offered.codecs.filter(x => x.mimeType !== hw)];
  for (const t of pc.getTransceivers()) {
    if (t.sender.track?.kind !== 'video') continue;
    try { t.setCodecPreferences(order); } catch { /* keep the default order */ }
  }
  return hw;
}
