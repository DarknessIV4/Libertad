<script lang="ts">
  import { gifs, searchGifs, gifFile, type Gif } from '../lib/gifs.svelte.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { saveImage, pictureItems } from '../lib/banner-actions.ts';
  import { stickers, STICKER_EDIT, type Sticker } from '../lib/stickers.svelte.ts';
  import { imageEditor } from '../lib/image-editor.svelte.ts';
  import Icon from './Icon.svelte';
  import StickerThumb from './StickerThumb.svelte';

  // `onsticker` turns on the four tabs (Recent, Favourites, Stickers, GIFs): where stickers can be sent, the stickers and the GIFs are one menu.
  // Without it this is the GIF menu alone (Recent, Favourites, Results).
  let { onpick, onsticker, onclose }: { onpick: (g: Gif) => void; onsticker?: (s: Sticker) => void; onclose: () => void } = $props();
  const withStickers = !!onsticker;

  type Tab = 'recent' | 'favs' | 'stickers' | 'find';
  type Item = { kind: 'gif'; key: string; at: number; gif: Gif } | { kind: 'sticker'; key: string; at: number; sticker: Sticker };
  // Stickers and GIFs together, the one last added or sent first (GIFs from before the times were kept stay in their own order, after the rest)
  const merge = (g: Gif[], s: Sticker[], time: (s: Sticker) => number): Item[] => [
    ...g.map((gif): Item => ({ kind: 'gif', key: `g${gif.id}`, at: gif.at ?? 0, gif })),
    ...s.map((sticker): Item => ({ kind: 'sticker', key: `s${sticker.id}`, at: time(sticker), sticker }))
  ].sort((a, b) => b.at - a.at);
  const recentItems = $derived(withStickers ? merge(gifs.recent, stickers.items.filter(x => x.used), x => x.used!) : gifs.recent.map((gif): Item => ({ kind: 'gif', key: `g${gif.id}`, at: 0, gif })));
  const favItems = $derived(withStickers ? merge(gifs.favs, stickers.items.filter(x => x.fav), x => x.fav!) : gifs.favs.map((gif): Item => ({ kind: 'gif', key: `g${gif.id}`, at: 0, gif })));
  const stickerItems = $derived(stickers.items.map((sticker): Item => ({ kind: 'sticker', key: `s${sticker.id}`, at: sticker.at, sticker })));
  let tab = $state<Tab>(recentItems.length ? 'recent' : withStickers && stickers.items.length ? 'stickers' : 'find');
  let query = $state('');
  let results = $state<Gif[]>([]);
  let error = $state('');
  let loading = $state(false);
  let root: HTMLDivElement;

  const shown = $derived<Item[]>(tab === 'recent' ? recentItems : tab === 'favs' ? favItems : tab === 'stickers' ? stickerItems : results.map((gif): Item => ({ kind: 'gif', key: `g${gif.id}`, at: 0, gif })));

  // Pictures from this computer become stickers: each one opens in the picture editor first (crop and size), one after the other
  let adder: HTMLInputElement;
  let problem = $state('');
  // While the editor is open, a click in it is not a click outside the menu
  let editing = $state(false);
  async function addFiles() {
    const list = [...(adder.files ?? [])];
    adder.value = '';
    problem = '';
    const why: string[] = [];
    editing = true;
    try {
      for (const f of list) {
        try {
          if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) throw new Error('Only pictures can be stickers (PNG, JPEG, WebP or GIF).');
          const r = await imageEditor.open(f, {
            effects: false, scopes: false, plain: true, resize: STICKER_EDIT,
            title: list.length > 1 ? `Add sticker (${list.indexOf(f) + 1} of ${list.length})` : 'Add sticker',
            note: 'Crop it and choose its size. In the chat a sticker is shown at 200 px at most.'
          });
          if (r) await stickers.add(r.file);
        } catch (e) { why.push(e instanceof Error ? e.message : 'Could not add the picture.'); }
      }
    } finally { editing = false; }
    problem = why.join(' ');
  }
  const clearRecent = () => { gifs.clearRecent(); stickers.clearRecent(); };
  const isFav = (it: Item) => it.kind === 'gif' ? gifs.isFav(it.gif) : stickers.isFav(it.sticker.id);
  const toggleFav = (it: Item) => { if (it.kind === 'gif') gifs.toggleFav(it.gif); else stickers.toggleFav(it.sticker.id); };
  const pick = (it: Item) => { if (it.kind === 'gif') onpick(it.gif); else onsticker?.(it.sticker); };
  function tileMenu(e: MouseEvent, it: Item) {
    const fav = { label: isFav(it) ? 'Remove from favourites' : 'Add to favourites', action: () => toggleFav(it) };
    if (it.kind === 'gif') {
      const g = it.gif;
      menu.show(e, [
        ...pictureItems(() => gifFile(g)),
        { label: 'Save', action: () => saveImage(g.url) },
        ...(tab === 'recent' ? [{ label: 'Remove', action: () => gifs.removeRecent(g) }] : []),
        fav
      ]);
    } else {
      const st = it.sticker;
      menu.show(e, [
        fav,
        ...(tab === 'recent' ? [{ label: 'Remove from recent', action: () => stickers.removeRecent(st.id) }] : []),
        { label: 'Delete sticker', danger: true, action: () => void stickers.remove(st.id) }
      ]);
    }
  }

  let page = 0;
  let more = false;
  let busy = false;
  let run = 0;

  // Search shortly after typing stops
  $effect(() => {
    const q = query.trim();
    const mine = ++run;
    page = 0; more = false; busy = false;
    if (!q) { results = []; error = ''; loading = false; return; }
    const t = setTimeout(async () => {
      loading = true; error = '';
      try {
        const r = await searchGifs(q, 0);
        if (mine !== run) return;
        results = r.gifs; more = r.more;
      } catch (e) { if (mine === run) { results = []; error = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : 'Search failed'; } }
      finally { if (mine === run) loading = false; }
    }, 400);
    return () => clearTimeout(t);
  });

  // Near the bottom of the results: the next page, without the GIFs already shown
  async function loadMore() {
    const q = query.trim(), mine = run;
    while (more && !busy && q && mine === run) {
      busy = true;
      try {
        const r = await searchGifs(q, ++page);
        if (mine !== run) return;
        const have = new Set(results.map(g => g.id));
        const fresh = r.gifs.filter(g => !have.has(g.id));
        results = [...results, ...fresh];
        more = r.more;
        if (fresh.length) return;
      } catch { more = false; }
      finally { busy = false; }
    }
  }
  function onscroll(e: Event) {
    const el = e.currentTarget as HTMLElement;
    if (tab === 'find' && el.scrollTop + el.clientHeight > el.scrollHeight - 240) loadMore();
  }

  function onwindow(e: Event) {
    if (editing) return;
    if (e instanceof KeyboardEvent) { if (e.key === 'Escape') onclose(); return; }
    const t = e.target as Element;
    // A press on a context menu opened from this menu (or on the screen behind it, which dismisses it) is for that menu alone: this one stays open
    if (t.closest?.('[data-context-menu]')) return;
    // Clicks on the GIF button itself are handled by the button
    if (!root.contains(t) && !t.closest?.('.gif-btn')) onclose();
  }
</script>

<svelte:window onmousedown={onwindow} onkeydown={onwindow} />

<div class="gif-menu" bind:this={root} role="dialog" aria-label={withStickers ? 'Stickers and GIFs' : 'GIFs'}>
  {#if !withStickers}
    <input class="q" placeholder="Search all the GIFs" bind:value={query} oninput={() => (tab = 'find')} />
  {/if}
  <div class="tabs" class:four={withStickers}>
    <button class="gif-tab" class:on={tab === 'recent'} onclick={() => (tab = 'recent')}>Recent</button>
    <button class="gif-tab" class:on={tab === 'favs'} onclick={() => (tab = 'favs')}>Favourites</button>
    {#if withStickers}<button class="gif-tab" class:on={tab === 'stickers'} onclick={() => (tab = 'stickers')}>Stickers</button>{/if}
    <button class="gif-tab" class:on={tab === 'find'} onclick={() => (tab = 'find')}>{withStickers ? 'GIFs' : 'Results'}</button>
    {#if !withStickers && tab === 'recent' && recentItems.length}
      <button class="gif-tab clear" onclick={clearRecent}>Clear Recent</button>
    {/if}
  </div>
  <!-- With stickers the tabs stay on top and the search sits under them, on the GIFs tab -->
  {#if withStickers && tab === 'find'}
    <input class="q" placeholder="Search all the GIFs" bind:value={query} oninput={() => (tab = 'find')} />
  {/if}
  {#if withStickers && tab === 'recent' && recentItems.length}
    <div class="sub"><button class="gif-tab" onclick={clearRecent}>Clear Recent</button></div>
  {/if}
  {#if withStickers && tab === 'stickers'}
    <div class="sub">
      <span class="hint">Your stickers, kept on this computer</span>
      <input bind:this={adder} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onchange={() => void addFiles()} />
      <button class="gif-tab add" title="Add stickers" aria-label="Add stickers" onclick={() => adder.click()}><Icon name="plus" size={16} /></button>
    </div>
  {/if}
  <div class="grid" {onscroll}>
    {#each shown as it (it.key)}
      <div class="tile" role="presentation" oncontextmenu={e => tileMenu(e, it)}>
        <button class="pick" onclick={() => pick(it)} aria-label={it.kind === 'gif' ? 'Send this GIF' : 'Send this sticker'}>
          {#if it.kind === 'gif'}<img src={it.gif.preview} alt="" loading="lazy" referrerpolicy="no-referrer" />{:else}<StickerThumb id={it.sticker.id} />{/if}
        </button>
        <button class="gif-tab star" class:on={isFav(it)} title={isFav(it) ? 'Remove from favourites' : 'Add to favourites'} aria-label="Favourite"
          onclick={() => toggleFav(it)}>{isFav(it) ? '★' : '☆'}</button>
      </div>
    {/each}
    {#if !shown.length}
      <p class="note">
        {#if tab === 'find'}{loading ? 'Searching…' : error || (query.trim() ? 'Nothing found' : 'Type to search GIPHY')}
        {:else if tab === 'recent'}{withStickers ? 'Stickers and GIFs you send show up here.' : 'GIFs you send show up here.'}
        {:else if tab === 'stickers'}No stickers yet. Use the + to add pictures from this computer.
        {:else}{withStickers ? 'Tap the star on a sticker or a GIF to keep it here.' : 'Tap the star on a GIF to keep it here.'}{/if}
      </p>
    {/if}
    {#if problem && tab === 'stickers'}<p class="note bad">{problem}</p>{/if}
  </div>
</div>

<style>
  .gif-menu { position: absolute; left: 16px; bottom: calc(100% + 4px); z-index: 30; width: min(420px, calc(100% - 32px)); height: min(460px, 60vh); display: flex; flex-direction: column; gap: 6px; padding: 8px; background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); }
  .tabs { display: flex; gap: 4px; }
  .tabs.four .gif-tab { flex: 1; min-width: 0; padding-left: 4px; padding-right: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-height: 28px; }
  .hint { flex: 1; font-size: 12px; color: var(--text-dim); }
  .add { display: grid; place-items: center; padding: 4px 8px; }
  .note.bad { color: var(--danger); }
  .q { padding: 6px 8px; }
  .clear { margin-left: auto; }
  .gif-tab { padding: 4px 10px; font-size: 13px; background: var(--bg-3); color: var(--text-dim); border: 1px solid var(--line); cursor: pointer; }
  .gif-tab:hover { background: var(--bg-hover); color: var(--text); }
  .gif-tab.on { color: var(--accent-hover); border-color: var(--accent); }
  .grid { flex: 1; min-height: 0; overflow-y: auto; display: grid; grid-template-columns: repeat(3, 1fr); grid-auto-rows: 100px; gap: 4px; }
  .tile { position: relative; }
  .pick { display: block; width: 100%; height: 100%; padding: 0; border: 0; background: var(--bg-0); cursor: pointer; }
  .pick img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .star { position: absolute; top: 3px; right: 3px; padding: 0 6px; line-height: 20px; opacity: 0; }
  .tile:hover .star, .star.on { opacity: 1; }
  .note { grid-column: 1 / -1; margin: 12px; color: var(--text-dim); font-size: 13px; text-align: center; }
</style>
