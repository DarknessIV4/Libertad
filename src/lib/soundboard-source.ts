// Where the soundboard's music comes from. The desktop app reads the computer's folders and files in place (electron/soundboard.ts). A phone
// has no paths a page can open again later, so music files picked there are copied into the app's own storage (IndexedDB) and played from
// that; the playlist then holds a name for each copy. Folders are not offered on the phone (the Android WebView has no folder picker).
import { desktop, type SoundboardApi } from './native.ts';
import { isAndroid } from './platform.ts';
import { putBlob, getBlob, deleteBlob } from './blobstore.ts';

export const PREFIX = 'sb:';
export const EXT = ['mp3', 'flac', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'wma', 'weba', 'webm', 'aiff', 'aif', 'mka'];
// The most one music file may be (as on the desktop)
export const MAX_BYTES = 512 * 1024 * 1024;
export const stem = (name: string) => name.replace(/\.[^./\\]+$/, '') || name;
export const isMusic = (f: File) => f.type.startsWith('audio/') || EXT.includes((f.name.split('.').pop() ?? '').toLowerCase());

// The system's own file chooser, for music; null when it is closed without a choice
export function chooseFiles(): Promise<File[] | null> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = ['audio/*', ...EXT.map(x => `.${x}`)].join(',');
    input.style.display = 'none';
    let done = false;
    const finish = (files: File[] | null) => { if (done) return; done = true; input.remove(); resolve(files); };
    input.onchange = () => finish(input.files?.length ? [...input.files] : null);
    input.oncancel = () => finish(null);
    document.body.appendChild(input);
    input.click();
  });
}

const phone: SoundboardApi = {
  folders: false,
  async pick(kind) {
    if (kind === 'folder') return null;
    const files = await chooseFiles();
    if (!files) return null;
    const out: { path: string; name: string }[] = [];
    for (const f of files.filter(isMusic).slice(0, 500)) {
      if (f.size > MAX_BYTES) continue;
      const id = `${PREFIX}${crypto.randomUUID()}`;
      try { await putBlob(id, f); } catch { continue; }
      out.push({ path: id, name: stem(f.name) });
    }
    return out.length ? out : null;
  },
  async scan(folders) { return folders.map(path => ({ path, tree: null })); },
  async exist(files) { return Promise.all(files.map(async path => ({ path, exists: path.startsWith(PREFIX) && !!(await getBlob(path).catch(() => undefined)) }))); },
  async read(file) {
    const blob = file.startsWith(PREFIX) ? await getBlob(file) : undefined;
    if (!blob) throw new Error('This music is gone');
    return new Uint8Array(await blob.arrayBuffer());
  },
  async meta(files) {
    const { parseBlob } = await import('music-metadata');
    const out: { path: string; title?: string; artist?: string; album?: string; albumArtist?: string; genre?: string; year?: string }[] = [];
    for (const path of files.slice(0, 200)) {
      try {
        const blob = path.startsWith(PREFIX) ? await getBlob(path) : undefined;
        if (!blob) { out.push({ path }); continue; }
        const c = (await parseBlob(blob, { duration: false, skipCovers: true, skipPostHeaders: true })).common;
        out.push({ path, title: c.title, artist: c.artist, album: c.album, albumArtist: c.albumartist, genre: c.genre?.[0], year: c.year ? String(c.year) : undefined });
      } catch { out.push({ path }); }
    }
    return out;
  },
  async forget(file) { if (file.startsWith(PREFIX)) await deleteBlob(file).catch(() => {}); }
};

// null where the soundboard has no way to get at music (a browser)
export const soundboardApi: SoundboardApi | null = desktop?.soundboard ?? (isAndroid() ? phone : null);
