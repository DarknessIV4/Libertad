// Files of any kind in a group's chat (the backend part is electron/group-hub.ts): sending (a picture goes in the message as it always did, any other
// file is handed over in pieces and stays on disk), getting what others sent, and saving it. A page shows each file with how it is coming.
import { p2pApi, desktop } from './native.ts';
import { store } from './settings.svelte.ts';
import { ui } from './ui.svelte.ts';
import { MAX_GROUP_IMG, MAX_GROUP_FILE } from '../core/group-wire.ts';
import { cleanLimit, formatSize } from '../core/file-size.ts';
import type { P2pGroupFile, P2pGroupFileEvent, P2pGroupMessage } from '../core/p2p-wire.ts';

// The desktop takes big pieces and keeps two on their way; the phone's bridge carries text (base64), so it stays with small ones, one at a time
const PIECE = desktop ? 1024 * 1024 : 256 * 1024;
const IN_FLIGHT = desktop ? 2 : 1;
const PREVIEW_MAX = 20 * 1024 * 1024;
const key = (id: string, h: string) => `${id}:${h}`;

export interface Sending { name: string; sent: number; total: number }
export interface SendReport { sent: number; failed: string[] }

// A picture that fits in a message goes in it as it is (others see it at once); a bigger one of a kind that can be made smaller is made smaller,
// the rest (animated pictures, other kinds) are sent as they are, as files
async function pictureBytes(file: File): Promise<Uint8Array | null> {
  if (file.size <= MAX_GROUP_IMG && /^image\/(jpeg|png|gif|webp)$/.test(file.type)) return new Uint8Array(await file.arrayBuffer());
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return null;
  const bmp = await createImageBitmap(file);
  try {
    for (const edge of [1280, 1024, 800, 600, 400]) {
      const k = Math.min(1, edge / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
      c.getContext('2d')?.drawImage(bmp, 0, 0, c.width, c.height);
      for (const q of [0.85, 0.7, 0.55]) {
        const blob = await new Promise<Blob | null>(r => c.toBlob(r, 'image/jpeg', q));
        if (blob && blob.size <= MAX_GROUP_IMG) return new Uint8Array(await blob.arrayBuffer());
      }
    }
  } finally { bmp.close(); }
  return null;
}

class GroupFiles {
  // How each file is coming (by group and hash): while it is, and why it stopped
  progress = $state<Record<string, P2pGroupFileEvent>>({});
  // What is being sent from here, by group
  sending = $state<Record<string, Sending[]>>({});
  // Where a file was saved (this run)
  saved = $state<Record<string, string>>({});
  private booted = false;

  // A file that is whole is shown as here by the message the backend sends then (see groups.receive); this only follows how it is coming
  boot(): void {
    if (this.booted || !p2pApi?.onSgFile) return;
    this.booted = true;
    p2pApi.onSgFile(e => {
      const k = key(e.id, e.h);
      if (e.state === 'done') delete this.progress[k];
      else this.progress[k] = e;
    });
  }

  // Sends files and pictures, the first with the words (and the reply). Stops at the first that fails and says which did not go.
  // original: a picture too big for a message goes as a file, untouched, instead of being made smaller
  async send(id: string, list: File[], text = '', re?: string, original = false): Promise<SendReport> {
    const report: SendReport = { sent: 0, failed: [] };
    let words = text, reply = re;
    for (const file of list) {
      if (!file.size) { report.failed.push(`${file.name || 'file'} is empty`); continue; }
      const most = Math.min(cleanLimit(store.settings.maxFileSize), MAX_GROUP_FILE);
      if (file.size > most) { report.failed.push(`${file.name || 'file'} is too big (at most ${formatSize(most)}, Settings > Networking)`); continue; }
      let ok = false;
      try {
        const pic = file.type.startsWith('image/') && !(original && file.size > MAX_GROUP_IMG) ? await pictureBytes(file).catch(() => null) : null;
        ok = pic ? (await p2pApi?.sgSendImage(id, pic, words, reply)) === true : await this.sendFile(id, file, words, reply);
      } catch { ok = false; }
      if (!ok) { report.failed.push(file.name || 'file'); continue; }
      report.sent++;
      words = '';
      reply = undefined;
    }
    return report;
  }

  // The chat channel of a group that is on screen (set by groups.svelte.ts, which this file can not import)
  channelOf: (id: string) => string = () => '';

  private async sendFile(id: string, file: File, text: string, re?: string): Promise<boolean> {
    if (!p2pApi?.sgFileBegin) return false;
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(file.type) && file.type.length <= 100 ? file.type : '';
    const name = file.name || 'file';
    const up = await p2pApi.sgFileBegin(id, name, file.size, type);
    if (!up) return false;
    // The list is reactive state: what is changed and removed has to be the item in the list (a proxy), not the object that was put in
    this.sending[id] = [...(this.sending[id] ?? []), { name, sent: 0, total: file.size }];
    const item = this.sending[id].at(-1)!;
    try {
      // The next slice is read from disk while the last ones are handed over, so reading, the hand-over and the write all overlap.
      // The pieces still go in order (each call is made in turn, and the other side takes them in the order they arrive).
      // On the desktop a file that has a path on disk is read by the main process, with no copy through this page; the rest goes in pieces
      let loaded: boolean | null = null;
      if (desktop && p2pApi.sgFileLoad) {
        const tick = setInterval(() => { void p2pApi.sgFileProgress?.(up).then(n => { if (n >= 0) item.sent = Math.max(item.sent, n); }, () => {}); }, 250);
        try { loaded = await p2pApi.sgFileLoad(up, file); } finally { clearInterval(tick); }
        if (loaded === false) throw new Error('load');
        if (loaded) item.sent = file.size;
      }
      const read = (off: number) => file.slice(off, off + PIECE).arrayBuffer().then(b => new Uint8Array(b));
      let reading: Promise<Uint8Array> | null = loaded === null ? read(0) : null;
      const flying: Promise<void>[] = [];
      let bad = false;
      for (let off = 0; loaded === null && off < file.size && !bad; off += PIECE) {
        const bytes = await reading!;
        reading = off + PIECE < file.size ? read(off + PIECE) : null;
        flying.push(p2pApi.sgFilePiece(up, off, bytes).then(ok => { if (!ok) bad = true; else item.sent = Math.max(item.sent, off + bytes.length); }, () => { bad = true; }));
        if (flying.length >= IN_FLIGHT) await flying.shift();
      }
      await Promise.all(flying);
      await reading?.catch(() => {});
      if (bad) throw new Error('piece');
      await p2pApi.sgChannel?.(id, 'text', this.channelOf(id)).catch(() => {});
      return await p2pApi.sgFileEnd(up, text, re);
    } catch {
      void p2pApi.sgFileAbort(up).catch(() => {});
      return false;
    } finally {
      this.sending[id] = (this.sending[id] ?? []).filter(x => x !== item);
      if (!this.sending[id].length) delete this.sending[id];
    }
  }

  get(id: string, f: P2pGroupFile): void {
    this.progress[key(id, f.h)] = { id, h: f.h, state: 'asking', got: f.got ?? 0, total: f.n };
    void p2pApi?.sgFileGet(id, f.h).then(ok => { if (!ok) this.progress[key(id, f.h)] = { id, h: f.h, state: 'failed', got: 0, total: f.n, error: 'Could not start. Are you online?' }; });
  }
  cancel(id: string, f: P2pGroupFile): void { void p2pApi?.sgFileCancel(id, f.h); }

  // A file that was just announced by someone else: small ones are fetched by themselves (the same limit as a server's files)
  offered(id: string, m: P2pGroupMessage): void {
    const f = m.file;
    const limit = store.settings.autoDownload * 1024 * 1024;
    if (!f || f.have || m.mine || ui.hidden || !limit || f.n > limit || Date.now() - m.at > 120000) return;
    this.get(id, f);
  }

  // Asks where to save a file that is here (the desktop copies it there); the phone builds it from pieces and hands it to the system as a download
  async save(id: string, f: P2pGroupFile): Promise<void> {
    const k = key(id, f.h);
    try {
      if (desktop && p2pApi?.sgFileSave) {
        const where = await p2pApi.sgFileSave(id, f.h);
        if (where) this.saved[k] = where;
        return;
      }
      const parts: BlobPart[] = [];
      for (let off = 0; off < f.n;) {
        const b = await p2pApi?.sgFileRead(id, f.h, off, 1024 * 1024);
        if (!b?.length) throw new Error('read');
        parts.push(b as BlobPart);
        off += b.length;
      }
      const url = URL.createObjectURL(new Blob(parts, { type: f.mime || 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url; a.download = f.name;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      this.saved[k] = f.name;
    } catch { this.progress[k] = { id, h: f.h, state: 'failed', got: 0, total: f.n, error: 'Could not save the file.' }; }
  }
  reveal(id: string, f: P2pGroupFile): void { void p2pApi?.sgFileReveal?.(id, f.h); }

  // A small picture that came as a file is shown from its bytes
  async preview(id: string, f: P2pGroupFile): Promise<string> {
    if (!p2pApi || f.n > PREVIEW_MAX || !/^(image\/(jpeg|png|gif|webp|avif|bmp)|audio\/(webm|ogg|mp4|mpeg|wav|aac|x-m4a))$/.test(f.mime)) return '';
    const parts: BlobPart[] = [];
    for (let off = 0; off < f.n;) {
      const b = await p2pApi.sgFileRead(id, f.h, off, 1024 * 1024);
      if (!b?.length) return '';
      parts.push(b as BlobPart);
      off += b.length;
    }
    return URL.createObjectURL(new Blob(parts, { type: f.mime }));
  }
}

export const groupFiles = new GroupFiles();
