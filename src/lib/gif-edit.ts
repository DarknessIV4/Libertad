// Cropping, turning, darkening and blurring a GIF without losing its movement: every frame is decoded,
// goes through the same drawing as a still picture (lib/image-edit.ts), and the frames are put
// back together as a new GIF. Used by ui/ImageEditor.svelte.
import { GIFEncoder, quantize, applyPalette } from 'gifenc';
import { renderCrop, rotatedSize, type EditParams } from './image-edit.ts';

// Decoding a GIF frame by frame needs WebCodecs' ImageDecoder (Chromium, so the desktop app)
export const canEditGif = (): boolean => typeof ImageDecoder !== 'undefined';

// What a result may be like. Tried from the first attempt on, until one fits maxBytes (the last is kept
// even when it does not): `side` is the longest side in pixels, `frames` how many frames at most (a
// longer GIF is thinned out, its timing kept).
export interface GifOptions {
  attempts: { side: number; frames: number }[];
  maxBytes: number;
  // Frames are held in memory until the GIF is written; this keeps that to about this many bytes
  frameMemory?: number;
}

export const DEFAULT_GIF: GifOptions = {
  attempts: [640, 480, 360, 270].map(side => ({ side, frames: 150 })),
  maxBytes: 5 * 1024 * 1024
};

export interface RawFrame { data: Uint8ClampedArray; delay: number }

// How far (sum of the red, green and blue differences) a pixel may drift from what the GIF already shows
// there before it is written again. Small, so camera noise does not cost bytes.
const SAME_WITHIN = 20;

// The frames as a GIF that loops forever. One palette for all frames, so colors do not flicker and the
// file stays small. Each frame after the first only writes the pixels that changed (the rest is a see-through
// "same as before" color), which is what keeps a moving picture small. delay is in milliseconds (a browser
// plays under 20 ms as 100 ms, so not lower).
export function encodeGif(frames: RawFrame[], width: number, height: number): Uint8Array {
  if (!frames.length) throw new Error('No frames');
  // The palette comes from a handful of frames spread over the whole GIF
  const picks = Math.min(frames.length, 6);
  const parts: Uint8ClampedArray[] = [];
  for (let i = 0; i < picks; i++) parts.push(frames[Math.floor(i * frames.length / picks)].data);
  const sample = new Uint8ClampedArray(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { sample.set(p, at); at += p.length; }
  const palette = quantize(sample, 255);
  // The color after the last one is the see-through "same as before"
  const SAME = palette.length;
  const table = [...palette, [0, 0, 0]];
  const pr = Uint8Array.from(palette, c => c[0]), pg = Uint8Array.from(palette, c => c[1]), pb = Uint8Array.from(palette, c => c[2]);

  // Bits a palette index needs (at least 2, as GIF asks): smaller codes for a small palette
  const colorDepth = Math.min(8, Math.max(2, Math.ceil(Math.log2(table.length))));
  const gif = GIFEncoder();
  // What each pixel shows right now (a palette index)
  let shown: Uint8Array | null = null;
  frames.forEach((f, i) => {
    const idx = applyPalette(f.data, palette);
    let out = idx;
    // The box around the pixels that changed (a frame after the first only writes that part of the picture)
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    if (shown) {
      out = new Uint8Array(idx.length);
      const d = f.data;
      for (let j = 0; j < idx.length; j++) {
        const s = shown[j];
        const diff = Math.abs(d[j * 4] - pr[s]) + Math.abs(d[j * 4 + 1] - pg[s]) + Math.abs(d[j * 4 + 2] - pb[s]);
        if (diff <= SAME_WITHIN) { out[j] = SAME; continue; }
        out[j] = idx[j]; shown[j] = idx[j];
        const x = j % width, y = (j - x) / width;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    } else shown = Uint8Array.from(idx);

    let px = out, fw = width, fh = height, fx = 0, fy = 0;
    if (i > 0) {
      if (x1 < 0) {
        // Nothing moved: one see-through pixel keeps the frame (and how long it lasts)
        px = Uint8Array.of(SAME); fw = 1; fh = 1;
      } else {
        fx = x0; fy = y0; fw = x1 - x0 + 1; fh = y1 - y0 + 1;
        if (fw !== width) {
          px = new Uint8Array(fw * fh);
          for (let y = 0; y < fh; y++) px.set(out.subarray((fy + y) * width + fx, (fy + y) * width + fx + fw), y * fw);
        } else px = out.subarray(fy * width, (fy + fh) * width);
      }
    }
    const start = gif.bytesView().length;
    gif.writeFrame(px, fw, fh, {
      ...(i === 0 && { palette: table }),
      delay: Math.max(20, Math.round(f.delay)),
      repeat: 0,
      colorDepth,
      // Later frames lay over the ones before them (disposal 1: leave in place)
      ...(i > 0 && { transparent: true, transparentIndex: SAME }),
      dispose: 1
    });
    // The encoder always puts a frame at the top left. After the 8 bytes of the graphic control extension comes the
    // image descriptor (0x2C, then left, top, width, height as 16-bit numbers): this moves the frame to where it belongs
    if (i > 0 && (fx || fy)) {
      const v = gif.bytesView();
      if (v[start + 8] !== 0x2c) throw new Error('GIF layout not as expected');
      v[start + 9] = fx & 255; v[start + 10] = fx >> 8;
      v[start + 11] = fy & 255; v[start + 12] = fy >> 8;
    }
  });
  gif.finish();
  return gif.bytes();
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve));

// The GIF cropped, turned, darkened and blurred, still moving. Null: this browser cannot take a GIF apart,
// or the file is not one it can read.
export async function renderGif(file: File, p: EditParams, onProgress?: (done: number) => void, opts: GifOptions = DEFAULT_GIF): Promise<File | null> {
  if (!canEditGif()) return null;
  let decoder: ImageDecoder | null = null;
  try {
    decoder = new ImageDecoder({ data: await file.arrayBuffer(), type: 'image/gif' });
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    if (!track || track.frameCount < 1) return null;
    const count = track.frameCount;

    let best: Uint8Array | null = null;
    let outW = 0, outH = 0;
    for (const { side, frames: maxFrames } of opts.attempts) {
      // The size of the result: the cropped part of the turned picture, no longer than `side`
      const first = await decoder.decode({ frameIndex: 0 });
      const w = first.image.displayWidth, h = first.image.displayHeight;
      first.image.close();
      const box = rotatedSize(w, h, p.rotation);
      const cw = p.crop.w * box.w, ch = p.crop.h * box.h;
      const k = Math.min(1, side / Math.max(cw, ch));
      outW = Math.max(1, Math.round(cw * k));
      outH = Math.max(1, Math.round(ch * k));

      const cap = Math.max(8, Math.min(maxFrames, Math.floor((opts.frameMemory ?? 48_000_000) / (outW * outH * 4))));
      const step = Math.max(1, Math.ceil(count / cap));
      const frames: RawFrame[] = [];
      for (let i = 0; i < count; i += step) {
        const { image } = await decoder.decode({ frameIndex: i, completeFramesOnly: true });
        const canvas = renderCrop({ source: image, width: image.displayWidth, height: image.displayHeight }, p, outW, outH);
        // A frame lasts until the next one; thinned-out GIFs keep their speed
        const ms = (image.duration || 100_000) / 1000 * step;
        image.close();
        frames.push({ data: canvas.getContext('2d')!.getImageData(0, 0, outW, outH).data, delay: ms });
        onProgress?.(Math.min(1, (i + step) / count));
        if (frames.length % 4 === 0) await tick();
      }
      best = encodeGif(frames, outW, outH);
      if (best.length <= opts.maxBytes) break;
    }
    if (!best) return null;
    return new File([best as BlobPart], 'picture.gif', { type: 'image/gif' });
  } catch {
    return null;
  } finally {
    decoder?.close();
  }
}
