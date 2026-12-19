// Stickers: pictures kept on this computer, to send in a group with one click. The list is in localStorage, the pictures themselves in
// IndexedDB (src/lib/blobstore.ts). A sticker goes out as an ordinary picture; a picture or GIF that somebody sent can be added from its
// right-click menu. Together with the GIFs the stickers make the Recent and Favourites lists (see GifPicker).
import { load, save } from './storage.ts';
import { putBlob, getBlob, deleteBlob } from './blobstore.ts';
import { MAX_GROUP_IMG } from '../core/group-wire.ts';

export interface Sticker {
  id: string;
  name: string;
  mime: string;
  // When it was added, when it was made a favourite, when it was last sent
  at: number;
  fav?: number;
  used?: number;
}

const KEY = 'libertad.stickers';

// A sticker goes out as a picture with this invisible text (nothing shows of it): that is how the chat knows to show it as a sticker, at
// most STICKER_MAX px wide and high (a smaller one stays as it is, a larger one is scaled down). An older version of the app shows a plain picture.
export const STICKER_TAG = '\u2063\u2064\u2063';
export const STICKER_MAX = 200;
export const isStickerText = (t: string) => t === STICKER_TAG;

// The picture editor for a new sticker: the crop frame and a Size slider (no turning, no darkness or blur). A GIF is made again, a little
// smaller each time until it is small enough to go in a message.
export const STICKER_EDIT = {
  max: 512,
  gif: (side: number) => ({
    attempts: [[1, 100], [0.8, 70], [0.64, 50], [0.5, 35], [0.4, 25]].map(([k, frames]) => ({ side: Math.max(48, Math.round(side * k)), frames })),
    maxBytes: MAX_GROUP_IMG
  })
};
const EDGE = 512;
const MAX_RECENT = 30;
const blobKey = (id: string) => `sticker:${id}`;

// The id of a picture is made from its bytes: the same picture has the same id on every computer, so a sticker that was sent is known again
export async function stickerId(bytes: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return [...h.slice(0, 10)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// A picture made ready to be a sticker: at most EDGE px on its longest side and small enough to go in a message (a GIF is kept as it is)
async function prepare(file: File): Promise<{ bytes: Uint8Array; mime: string }> {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error('Only pictures can be stickers (PNG, JPEG, WebP or GIF).');
  let bytes = new Uint8Array(await file.arrayBuffer());
  let mime = file.type;
  if (mime !== 'image/gif') {
    const bmp = await createImageBitmap(file);
    try {
      const k = Math.min(1, EDGE / Math.max(bmp.width, bmp.height));
      if (k < 1 || bytes.length > MAX_GROUP_IMG) {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
        c.getContext('2d')?.drawImage(bmp, 0, 0, c.width, c.height);
        // WebP keeps the see-through parts of a picture
        for (const q of [0.92, 0.8, 0.65, 0.5]) {
          const blob = await new Promise<Blob | null>(r => c.toBlob(r, 'image/webp', q));
          if (blob && blob.type === 'image/webp' && blob.size <= MAX_GROUP_IMG) { bytes = new Uint8Array(await blob.arrayBuffer()); mime = 'image/webp'; break; }
        }
      }
    } finally { bmp.close(); }
  }
  if (bytes.length > MAX_GROUP_IMG) throw new Error(`${file.name || 'This picture'} is too big for a sticker (at most ${Math.round(MAX_GROUP_IMG / 1024)} KB).`);
  return { bytes, mime };
}

class StickerStore {
  items = $state<Sticker[]>(load<{ list: Sticker[] }>(KEY, { list: [] }).list.filter(s => s?.id && s.mime));
  private urls = new Map<string, Promise<string>>();

  private persist() { save(KEY, { list: $state.snapshot(this.items) }); }
  get = (id: string) => this.items.find(s => s.id === id);
  isFav = (id: string) => !!this.get(id)?.fav;

  // Adds a picture of this computer; the same picture twice is one sticker
  async add(file: File): Promise<Sticker> {
    const { bytes, mime } = await prepare(file);
    return this.addBytes(bytes, mime, file.name || 'sticker');
  }

  // A picture as it is (what somebody sent: already small). `fav`: it is made a favourite too
  async addBytes(bytes: Uint8Array, mime: string, name: string, fav = false): Promise<Sticker> {
    const id = await stickerId(bytes);
    const have = this.get(id);
    if (!have) await putBlob(blobKey(id), new Blob([bytes as BlobPart], { type: mime }));
    const now = Date.now();
    const s: Sticker = have ?? { id, name: name.replace(/\.[^.]+$/, '').slice(0, 60) || 'sticker', mime, at: now };
    if (fav && !s.fav) s.fav = now;
    this.items = [s, ...this.items.filter(x => x.id !== id)];
    this.persist();
    return this.get(id)!;
  }

  toggleFav(id: string) {
    this.items = this.items.map(s => s.id === id ? { ...s, fav: s.fav ? undefined : Date.now() } : s);
    this.persist();
  }
  used(id: string) {
    const now = Date.now();
    this.items = this.items.map(s => s.id === id ? { ...s, used: now } : s);
    // Only the latest few are kept in the Recent list
    const keep = new Set(this.items.filter(s => s.used).sort((a, b) => b.used! - a.used!).slice(0, MAX_RECENT).map(s => s.id));
    this.items = this.items.map(s => s.used && !keep.has(s.id) ? { ...s, used: undefined } : s);
    this.persist();
  }
  removeRecent(id: string) { this.items = this.items.map(s => s.id === id ? { ...s, used: undefined } : s); this.persist(); }
  clearRecent() { this.items = this.items.map(s => s.used ? { ...s, used: undefined } : s); this.persist(); }

  async remove(id: string) {
    this.items = this.items.filter(s => s.id !== id);
    this.persist();
    const u = this.urls.get(id);
    this.urls.delete(id);
    if (u) void u.then(x => x && URL.revokeObjectURL(x));
    await deleteBlob(blobKey(id)).catch(() => {});
  }

  // The picture, for an <img> (made once, kept while the app runs)
  url(id: string): Promise<string> {
    let u = this.urls.get(id);
    if (!u) {
      u = getBlob(blobKey(id)).then(b => b ? URL.createObjectURL(b) : '', () => '');
      this.urls.set(id, u);
    }
    return u;
  }

  // The picture as a file, to send it
  async file(id: string): Promise<File> {
    const s = this.get(id);
    const b = await getBlob(blobKey(id));
    if (!s || !b) throw new Error('This sticker is gone.');
    const ext = s.mime === 'image/png' ? 'png' : s.mime === 'image/gif' ? 'gif' : s.mime === 'image/jpeg' ? 'jpg' : 'webp';
    return new File([b], `${s.name}.${ext}`, { type: s.mime });
  }
}

export const stickers = new StickerStore();
