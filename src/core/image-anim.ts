// Whether a picture file moves, from its first bytes. No imports and no browser objects, so it runs in Node (test/image-anim.test.ts).
// Used for the app's background: while a stream runs, a moving background is frozen on its current picture (src/ui/CustomBg.svelte).
// GIF, animated WebP and APNG are the formats a background can be that move; a video is a video element and is paused instead.

const text = (b: Uint8Array, at: number, s: string): boolean => {
  if (at + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
};

export function isAnimatedImage(b: Uint8Array): boolean {
  // A GIF may hold one picture or many; telling them apart means reading every block, and freezing a single picture changes nothing
  if (text(b, 0, 'GIF8')) return true;
  // WebP: RIFF, size, WEBP, and a VP8X chunk whose flags have the animation bit (0x02)
  if (text(b, 0, 'RIFF') && text(b, 8, 'WEBP')) return text(b, 12, 'VP8X') && b.length > 20 && (b[20] & 0x02) !== 0;
  // PNG: an animated one has an acTL chunk before the first IDAT
  if (b.length > 8 && b[0] === 0x89 && text(b, 1, 'PNG')) {
    let at = 8;
    while (at + 8 <= b.length) {
      const len = ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
      if (text(b, at + 4, 'acTL')) return true;
      if (text(b, at + 4, 'IDAT')) return false;
      at += 12 + len;
    }
  }
  return false;
}
