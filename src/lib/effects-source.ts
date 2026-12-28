// Where the effects are kept: inside the app, never where the person found them. The desktop app copies what is added into its own data folder
// (electron/soundboard.ts: userData/effects on Windows and Linux alike). A phone has no folder to copy into that a page can reach, so sound files
// picked there are copied into the app's own storage (IndexedDB, private to the app) with a list of their names kept beside them. In both,
// the original may be deleted after adding, and removing an effect deletes the app's copy. Folders are not offered on the phone.
import { desktop, type EffectsApi, type SoundboardNode } from './native.ts';
import { isAndroid } from './platform.ts';
import { putBlob, getBlob, deleteBlob } from './blobstore.ts';
import { load, save } from './storage.ts';
import { chooseFiles, isMusic, stem, MAX_BYTES } from './soundboard-source.ts';

const PREFIX = 'fx:';
const INDEX_KEY = 'libertad.effects.index';
interface Entry { path: string; name: string }
const entries = (): Entry[] => {
  const v = load<unknown>(INDEX_KEY, []);
  return Array.isArray(v) ? v.filter((x): x is Entry => !!x && typeof (x as Entry).path === 'string' && typeof (x as Entry).name === 'string') : [];
};

const phone: EffectsApi = {
  folders: false,
  async add(kind) {
    if (kind === 'folder') return 0;
    const files = await chooseFiles();
    if (!files) return 0;
    const list = entries();
    let added = 0;
    for (const f of files.filter(isMusic).slice(0, 500)) {
      if (f.size > MAX_BYTES) continue;
      const id = `${PREFIX}${crypto.randomUUID()}`;
      try { await putBlob(id, f); } catch { continue; }
      list.push({ path: id, name: stem(f.name) });
      added++;
    }
    if (added) save(INDEX_KEY, list);
    return added;
  },
  async list(): Promise<SoundboardNode> {
    return { path: '', name: 'effects', files: entries(), folders: [] };
  },
  async read(id) {
    const blob = id.startsWith(PREFIX) ? await getBlob(id).catch(() => undefined) : undefined;
    if (!blob) throw new Error('This effect is gone');
    return new Uint8Array(await blob.arrayBuffer());
  },
  async remove(id) {
    if (!id.startsWith(PREFIX)) return;
    await deleteBlob(id).catch(() => {});
    save(INDEX_KEY, entries().filter(e => e.path !== id));
  }
};

// null where the app has no place to keep effects (a browser)
export const effectsApi: EffectsApi | null = desktop?.effects ?? (isAndroid() ? phone : null);
