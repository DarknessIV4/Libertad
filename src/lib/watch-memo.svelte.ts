// Torrent Together memo: the last show this person started watching, kept on this computer only.
import { untrack } from 'svelte';
import { load, save } from './storage.ts';
import { parseMemo, memoText, withAbsoluteEpisode, type Memo } from '../core/watch-memo.ts';
import { desktop } from './native.ts';

export { parseMemo, memoText, type Memo };

const KEY = 'libertad.watchMemo';

const LIST_KEY = 'libertad.watchMemos';
const MAX_RECORDS = 200;
const sameShow = (a: Memo, b: Memo) => a.show.toLowerCase() === b.show.toLowerCase();

function loadRecords(): Memo[] {
  const stored = load<{ memos: Memo[] }>(LIST_KEY, { memos: [] }).memos;
  const list = Array.isArray(stored) ? stored.filter(m => m && typeof m.show === 'string') : [];
  if (list.length) return list;
  // The memo used to keep one record only: it becomes the first of the list
  const old = load<{ memo: Memo | null }>(KEY, { memo: null }).memo;
  return old ? [old] : [];
}

class WatchMemo {
  // Every show this person started watching, the latest first, each with where they got to
  records = $state<Memo[]>(loadRecords());

  get last(): Memo | null { return this.records[0] ?? null; }

  // Called when this person starts watching a torrent, whether they host or joined.
  // A show that is already there moves to the top with its new season and episode.
  record(fileName: string) {
    const m = parseMemo(fileName);
    if (!m) return;
    // untrack: callers may be inside an $effect; reading records here must never make them depend on it
    const next = [m, ...untrack(() => this.records).filter(r => !sameShow(r, m))].slice(0, MAX_RECORDS);
    this.records = next;
    save(LIST_KEY, { memos: next });
    void this.upgrade(fileName, m);
  }

  // A file named by season ("Black Clover S02E01") is shown by its straight-through number ("Episode 52") when the show
  // is an anime numbered that way. The backend works it out; when it cannot, the memo keeps what the file says.
  private async upgrade(fileName: string, before: Memo) {
    if (before.season === null || before.season <= 1) return;
    try {
      const abs = await desktop?.torrent?.absoluteEpisode?.(fileName);
      const after = withAbsoluteEpisode(before, abs ?? null);
      if (after === before) return;
      // $state hands out proxies, so the record is found by what it says, not by identity
      const at = untrack(() => this.records).findIndex(r => sameShow(r, before) && r.season === before.season && r.episode === before.episode);
      if (at < 0) return; // moved on to another episode meanwhile
      const next = untrack(() => this.records).slice();
      next[at] = after;
      this.records = next;
      save(LIST_KEY, { memos: next });
    } catch { /* the memo stays as the file says it */ }
  }

  remove(m: Memo) {
    this.records = this.records.filter(r => r !== m);
    save(LIST_KEY, { memos: this.records });
  }

  clear() {
    this.records = [];
    save(LIST_KEY, { memos: [] });
    save(KEY, { memo: null });
  }
}

export const watchMemo = new WatchMemo();
