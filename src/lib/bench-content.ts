// The "busy picture" of the screen tests (Settings > Developer > Screen sharing and video). The plain test panel is one grey that changes
// slowly: an encoder spends almost nothing on it, so a run says little about quality or about what a real screen costs. This draws
// what a real one has on top of that grey: lines of text scrolling past, a video-like area that moves everywhere, and fine bars
// crossing the screen.
//
// The grey underneath is what the delay is read from (core/bench-math.ts compares its brightness with what the viewer shows), so
// everything drawn here is kept at the same average brightness as the grey of that moment: lighter and darker parts cancel.
const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
const gray = (n: number) => { const v = clamp(n); return `rgb(${v},${v},${v})`; };

export class BusyPicture {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private w = 0; private h = 0;
  private lines: string[] = [];
  // the video-like area is computed small and drawn large
  private plasma = document.createElement('canvas');
  private pctx: CanvasRenderingContext2D | null;
  private pimg: ImageData | null = null;

  private host: HTMLElement;
  constructor(host: HTMLElement) {
    this.host = host;
    this.canvas = document.createElement('canvas');
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.plasma.width = 160; this.plasma.height = 90;
    this.pctx = this.plasma.getContext('2d');
    this.pimg = this.pctx?.createImageData(160, 90) ?? null;
    const words = ['stream', 'frame', 'encoder', 'bitrate', 'const', 'return', 'await', 'swarm', 'piece', 'layer', 'decode', 'keyframe', 'let', 'if', 'for', 'async', 'buffer', 'queue'];
    let seed = 12345;
    const r = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 400; i++) {
      let l = ' '.repeat(Math.floor(r() * 4) * 2);
      for (let k = 0, n = 3 + Math.floor(r() * 6); k < n; k++) l += words[Math.floor(r() * words.length)] + (r() < 0.3 ? '();' : ' ');
      this.lines.push(l);
    }
  }

  start(): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = Math.max(320, Math.round(this.host.clientWidth * dpr));
    this.h = Math.max(180, Math.round(this.host.clientHeight * dpr));
    this.canvas.width = this.w; this.canvas.height = this.h;
    this.host.appendChild(this.canvas);
  }

  stop(): void { this.canvas.remove(); }

  // One picture. `v` is the grey of this moment (0 to 255), `t` the page's clock in ms.
  draw(v: number, t: number): void {
    const c = this.ctx;
    if (!c || !this.w) return;
    const { w, h } = this;
    c.fillStyle = gray(v);
    c.fillRect(0, 0, w, h);

    // Text: the left 40%, scrolling up 240 px a second; light and dark glyphs around the grey
    const size = Math.max(12, Math.round(h / 80));
    const lh = Math.round(size * 1.35);
    c.font = `${size}px monospace`;
    c.textBaseline = 'top';
    const shift = (t * 0.24) % (lh * this.lines.length);
    const first = Math.floor(shift / lh);
    for (let y = -(shift % lh), i = first; y < h; y += lh, i++) {
      c.fillStyle = gray(i % 2 ? v + 90 : v - 90);
      c.fillText(this.lines[i % this.lines.length], Math.round(w * 0.02), y, w * 0.38);
    }

    // A video-like area: a drifting pattern with detail, in the right 55% of the upper two thirds
    const img = this.pimg;
    if (img && this.pctx) {
      const d = img.data;
      const a = t * 0.002, b = t * 0.0013;
      let o = 0;
      for (let y = 0; y < 90; y++) {
        for (let x = 0; x < 160; x++) {
          const n = 70 * Math.sin(x * 0.18 + a) * Math.sin(y * 0.21 - b) + 35 * Math.sin((x + y) * 0.09 + a * 1.7) + 18 * Math.sin(x * 0.9 - y * 0.7 + b * 3);
          const g = clamp(v + n);
          d[o] = g; d[o + 1] = clamp(g + 12 * Math.sin(a + x * 0.05)); d[o + 2] = clamp(g - 12 * Math.sin(a + y * 0.05)); d[o + 3] = 255;
          o += 4;
        }
      }
      this.pctx.putImageData(img, 0, 0);
      c.imageSmoothingEnabled = true;
      c.drawImage(this.plasma, Math.round(w * 0.43), Math.round(h * 0.04), Math.round(w * 0.55), Math.round(h * 0.62));
    }

    // Fine bars crossing the lower part, two pixels wide and moving at different speeds (fine detail that moves)
    const bars = 24, top = Math.round(h * 0.72), bh = Math.round(h * 0.22);
    for (let k = 0; k < bars; k++) {
      const x = ((t * (0.12 + k * 0.011) + k * w / bars) % w);
      c.fillStyle = gray(k % 2 ? v + 100 : v - 100);
      c.fillRect(Math.round(x), top + Math.round(k * bh / bars), 2, Math.max(2, Math.round(bh / bars)));
    }
  }
}
