// What the browser says for src/core/sw-codec.ts: which codecs this computer decodes smoothly (sent to the sharer with the
// request to watch), and how long a frame takes to encode in software here (asked once per share, before the first viewer
// needs it). The choice itself is in core/sw-codec.ts.
import { DECODES, type DecodeCodec } from '../core/swarm-caps.ts';
import { MIME, SOFT_ORDER, decodesWell, type SoftCodec, type Trial } from '../core/sw-codec.ts';
import { trialEncode, type Cfg } from './frame-hub.ts';

type Media = { decodingInfo(c: unknown): Promise<{ supported: boolean; smooth: boolean; powerEfficient: boolean }> };

let decoded: Promise<DecodeCodec[]> | null = null;

// Cached: the answer does not change while the app runs (the settings for hardware decoding need a restart of the browser)
export function decodableCodecs(): Promise<DecodeCodec[]> {
  return decoded ??= (async () => {
    const media = (navigator as unknown as { mediaCapabilities?: Media }).mediaCapabilities;
    if (!media) return [];
    const threads = navigator.hardwareConcurrency || 2;
    const out: DecodeCodec[] = [];
    for (const d of DECODES) {
      try {
        const info = await media.decodingInfo({ type: 'webrtc', video: { contentType: MIME[d], width: 2560, height: 1440, bitrate: 20_000_000, framerate: 60 } });
        if (decodesWell(d, info, threads)) out.push(d);
      } catch { /* a codec this browser does not know */ }
    }
    return out;
  })();
}

const strings: Record<SoftCodec, (area: number) => string[]> = {
  av1: area => [area <= 1920 * 1088 * 60 ? 'av01.0.09M.08' : 'av01.0.13M.08', 'av01.0.08M.08'],
  vp9: area => [area <= 1920 * 1088 * 60 ? 'vp09.00.41.08' : 'vp09.00.51.08', 'vp09.00.40.08']
};

// Encodes a few frames of a busy picture in software with each candidate and measures the time. Sequential: running them side by
// side would measure the competition between them. Takes a second or two in the background; a codec that does not encode is
// left out (ms NaN).
export async function softwareTrials(shape: { height: number; fps: number; bitrate: number; screen: boolean }): Promise<Trial[]> {
  if (typeof VideoEncoder === 'undefined' || typeof OffscreenCanvas === 'undefined') return [];
  const width = Math.round(shape.height * 16 / 9 / 2) * 2, height = Math.round(shape.height / 2) * 2;
  const out: Trial[] = [];
  for (const codec of SOFT_ORDER) {
    let ms = NaN;
    for (const name of strings[codec](width * height * shape.fps)) {
      try {
        const config: VideoEncoderConfig & { av1?: { forceScreenContentTools?: boolean } } = {
          codec: name, width, height, bitrate: Math.round(shape.bitrate), framerate: shape.fps,
          latencyMode: 'realtime', bitrateMode: 'variable', hardwareAcceleration: 'prefer-software'
        };
        if (codec === 'av1' && shape.screen) config.av1 = { forceScreenContentTools: true };
        const r = await VideoEncoder.isConfigSupported(config);
        if (!r.supported) continue;
        const t = await trialEncode({ ...config, ...(r.config as VideoEncoderConfig), codec: name, hardwareAcceleration: 'prefer-software' } as Cfg);
        if (!t.why && Number.isFinite(t.ms)) { ms = t.ms; break; }
      } catch { /* the next codec string */ }
    }
    out.push({ codec, ms });
  }
  return out;
}
