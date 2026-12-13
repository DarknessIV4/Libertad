<script lang="ts">
  import Help from './Help.svelte';
  import Icon from './Icon.svelte';
  import MediaFill from './MediaFill.svelte';
  import RichEditor from './RichEditor.svelte';
  import ProfilePreview from './ProfilePreview.svelte';
  import UserCardPreview from './UserCardPreview.svelte';
  import { sessions } from '../lib/session.svelte.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { menu, type MenuItem } from '../lib/menu.svelte.ts';
  import { colorPicker } from '../lib/colorpicker.svelte.ts';
  import { pickFile } from '../lib/pick.ts';
  import { imageEditor, EDITABLE_OR_GIF } from '../lib/image-editor.svelte.ts';
  import { setBannerFromFile } from '../lib/banner-actions.ts';
  import { cardBackgroundMenu } from '../lib/actions.ts';
  import { ownBanner, ownProfile, ownAvatar } from '../lib/banner.svelte.ts';
  import { profilePresets, type ProfilePreset } from '../lib/profile-presets.svelte.ts';
  import { problem, saveCurrent, rename, replace, remove } from '../lib/profile-presets-menu.ts';
  import { MAX_PROFILE_TEXT } from '../core/p2p-wire.ts';
  import type { BannerView } from '../core/banner.ts';

  // ─── Pictures and colors of your profile card ───
  type TileId = 'avatar' | 'banner' | 'under' | 'whole';
  const TILES: { id: TileId; label: string; note: string }[] = [
    { id: 'avatar', label: 'Avatar', note: 'Your picture' },
    { id: 'banner', label: 'Banner', note: 'The strip at the top of your card' },
    { id: 'under', label: 'Lower half', note: 'Behind your name and description' },
    { id: 'whole', label: 'Full card', note: 'Behind the whole card, banner included' }
  ];
  function current(id: TileId): BannerView | null {
    if (id === 'avatar') return ownAvatar.view();
    if (id === 'banner') return ownBanner.view();
    const v = ownProfile.view();
    return v && v.scope === id ? v : null;
  }
  const kindText = (v: BannerView | null) => (!v ? 'Not set' : v.kind === 'color' ? 'Color' : v.mime.startsWith('video/') ? 'Video' : v.mime === 'image/gif' ? 'GIF' : 'Picture');

  let error = $state('');
  let busy = $state(false);

  async function chooseColor(id: TileId) {
    const cur = current(id);
    const c = await colorPicker.open(cur?.kind === 'color' ? cur.color : '#3a3d46');
    if (!c) return;
    error = '';
    const color = c.toLowerCase();
    if (id === 'banner') await sessions.setBanner('banner', { kind: 'color', color });
    else if (id !== 'avatar') await sessions.setBanner('profile', { kind: 'color', color, scope: id });
  }

  // A picture or GIF can be cropped, turned, darkened and blurred first; a video is used as it is
  async function chooseFile(id: TileId) {
    const file = await pickFile('image/*,video/mp4,video/webm');
    if (!file) return;
    error = '';
    busy = true;
    try {
      let use: File = file, keepShape = id !== 'banner';
      if (EDITABLE_OR_GIF.test(file.type)) {
        const r = id === 'avatar'
          ? await imageEditor.open(file, { effects: false, scopes: false, square: true, title: 'Crop picture' })
          : await imageEditor.open(file, { effects: true, scopes: false, preview: id });
        if (!r) return;
        use = r.file;
        if (id === 'banner') keepShape = r.file !== file;
      }
      error = id === 'avatar' ? await setBannerFromFile('avatar', use, { keepShape: true })
        : id === 'banner' ? await setBannerFromFile('banner', use, { keepShape })
        : await setBannerFromFile('profile', use, { keepShape, scope: id });
    } catch {
      error = 'This file could not be read.';
    } finally {
      busy = false;
    }
  }

  function removeTile(id: TileId) {
    error = '';
    void sessions.setBanner(id === 'avatar' ? 'avatar' : id === 'banner' ? 'banner' : 'profile', null);
  }

  // Clicking a tile asks what to put there
  function tileMenu(e: MouseEvent, id: TileId) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items: MenuItem[] = [{ header: true, label: TILES.find(t => t.id === id)!.label }];
    if (id !== 'avatar') items.push({ label: 'Color...', action: () => void chooseColor(id) });
    items.push({ label: 'Picture, GIF or video...', action: () => void chooseFile(id) });
    if (current(id)) items.push({ separator: true, label: '' }, { label: 'Remove', danger: true, action: () => removeTile(id) });
    menu.showAt(r.left, r.bottom + 4, items);
  }

  // The user card (your tile in calls and on servers): its background is chosen from a menu, as on the tile itself
  function cardMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    menu.showAt(r.left, r.bottom + 4, cardBackgroundMenu());
  }

  // ─── Presets ───
  function applyPreset(p: ProfilePreset) {
    void profilePresets.apply(p.id).then(problem);
  }
  function presetMenu(e: MouseEvent, p: ProfilePreset) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    menu.showAt(r.left, r.bottom + 4, [
      { header: true, label: p.name },
      { label: 'Use', action: () => applyPreset(p) },
      { label: 'Rename...', action: () => rename(p) },
      { label: 'Replace with my profile now...', action: () => replace(p) },
      { separator: true, label: '' },
      { label: 'Delete...', danger: true, action: () => remove(p) }
    ]);
  }

  // ─── Description ───
  // The description lives on this device. Friends, groups and calls get it from here, and every server you join gets it as you join.
  // The editor starts on what is saved; `baseline` is how the editor wrote that down, so only a real change counts.
  let draft = $state(p2p.description);
  let baseline = $state<string | null>(null);
  let rev = $state(0);
  let saved = $state(false);
  const dirty = $derived(baseline !== null && draft !== baseline);
  const over = $derived(draft.length > MAX_PROFILE_TEXT);
  function changed(h: string) {
    if (baseline === null) baseline = h;
    draft = h;
    saved = false;
  }
  function save() {
    if (!dirty || over) return;
    sessions.setDescription(draft);
    baseline = draft;
    saved = true;
  }
  function revert() {
    draft = p2p.description;
    baseline = null;
    saved = false;
    rev++;
  }
</script>

<div class="cz">
  <div class="left">
    <div class="hfield head">
      <h3>Profile presets</h3>
      <Help>Save your avatar, banner, lower half and full card background under a name and bring them back in one click. Kept on this computer only. The description and the name are not part of a preset.</Help>
    </div>
    <div class="presets">
      <button class="chip save" onclick={saveCurrent}><Icon name="plus" size={14} />Save current</button>
      {#each profilePresets.list as p (p.id)}
        <span class="chip-wrap">
          <button class="chip" title="Use this preset" onclick={() => applyPreset(p)}>{p.name}</button>
          <button class="chip more" aria-label="Options for {p.name}" title="Rename, replace or delete" onclick={e => presetMenu(e, p)}>&#8943;</button>
        </span>
      {/each}
      {#if !profilePresets.list.length}<span class="none">No presets yet.</span>{/if}
    </div>

    <div class="tiles">
      {#each TILES as t (t.id)}
        {@const v = current(t.id)}
        <button class="tile" disabled={busy} onclick={e => tileMenu(e, t.id)} aria-label="{t.label}: {kindText(v)}. Click to change" title={t.note}>
          <span class="mini" aria-hidden="true">
            <i class="r-banner" class:on={t.id === 'banner' || t.id === 'whole'}></i>
            <i class="r-lower" class:on={t.id === 'under' || t.id === 'whole'}></i>
            <i class="r-pic" class:on={t.id === 'avatar'}></i>
            {#if v}
              <span class="area a-{t.id}">{#if v.kind === 'color'}<b style:background-color={v.color}></b>{:else}<MediaFill view={v} paused />{/if}</span>
            {:else}
              <span class="area a-{t.id} empty"><Icon name="plus" size={14} /></span>
            {/if}
          </span>
          <span class="meta"><span class="name">{t.label}</span><span class="note">{t.note}</span><span class="state" class:set={!!v}>{kindText(v)}</span></span>
        </button>
      {/each}
    </div>
    {#if error}<p class="error">{error}</p>{/if}
  </div>

  <div class="right">
    <div class="hfield head">
      <h3>Preview</h3>
      <Help>Your profile card as others see it. The description updates as you type, before you save it.</Help>
    </div>
    <ProfilePreview description={draft} />

    <div class="hfield head desc">
      <h4>Description</h4>
      <Help>Text, links behind words, pictures and GIFs, lined up left, centered or right. It is kept on this device and shown in friend calls, group calls and groups, and to everyone on a server you join. Pictures are made small enough to fit, so the whole description stays under {MAX_PROFILE_TEXT.toLocaleString()} characters. A server that accepts less gets the text without the pictures.</Help>
    </div>
    {#key rev}
      <RichEditor align value={draft} limit={MAX_PROFILE_TEXT} placeholder="Tell people about yourself" onchange={changed} />
    {/key}
    <div class="actions">
      <button class="btn primary" disabled={!dirty || over} onclick={save}>Save description</button>
      <button class="btn" disabled={!dirty} onclick={revert}>Undo changes</button>
      {#if saved}<span class="ok">Saved</span>{:else if over}<span class="bad">Too long: remove some text or pictures.</span>{/if}
    </div>

    <div class="hfield head desc">
      <h4>User card</h4>
      <Help>Your card as others see it in voice channels, group calls and servers: the tile in the middle with your picture and name. Its background is a card background of its own, else your profile card picture if you chose that, else your banner.</Help>
    </div>
    <UserCardPreview />
    <div class="actions">
      <button class="btn" onclick={cardMenu}>Change card background...</button>
    </div>
  </div>
</div>

<style>
  .cz { display: grid; grid-template-columns: 196px minmax(0, 1fr); gap: 20px; align-items: stretch; }
  /* The left column is as tall as the preview + description; the tiles share the leftover height */
  .left { min-width: 0; display: flex; flex-direction: column; }
  .right { min-width: 0; display: flex; flex-direction: column; gap: 10px; }
  /* Only a really narrow window puts the preview under the tiles */
  @media (max-width: 560px) {
    .cz { grid-template-columns: minmax(0, 1fr); }
    .tiles { grid-template-columns: 1fr 1fr; grid-auto-rows: auto; flex: none; }
    .mini { flex: none; height: 64px; }
  }
  h3 { margin: 8px 0 0; font-size: 15px; font-weight: 650; }
  h4 { margin: 0; font-size: 13px; font-weight: 650; color: var(--text-dim); }
  .head.desc { margin-top: 10px; }

  .presets { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; align-items: center; }
  .chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; font-size: 13px; border: 1px solid var(--line); background: var(--bg-3); color: var(--text); max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chip:hover { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
  .chip.save { border-style: dashed; color: var(--text-dim); }
  .chip-wrap { display: inline-flex; }
  .chip-wrap .chip:first-child { border-right: 0; }
  .chip.more { padding: 4px 6px; max-width: none; }
  .none { font-size: 13px; color: var(--text-dim); }

  .tiles { display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-rows: 1fr; gap: 6px; margin-top: 12px; flex: 1; min-height: 0; }
  .tile { display: flex; flex-direction: column; align-items: stretch; gap: 6px; padding: 6px; min-width: 0; text-align: left; border: 1px solid var(--line); background: var(--bg-0); color: var(--text); }
  .tile:hover:not(:disabled) { border-color: var(--accent); }
  .tile:disabled { opacity: 0.6; }
  /* A small drawing of the card: the part this tile controls is filled in, the rest is dim */
  .mini { position: relative; flex: 1 1 auto; width: 100%; min-height: 64px; overflow: hidden; border: 1px solid var(--line-strong); background: var(--bg-1); }
  .mini i { position: absolute; background: var(--bg-3); opacity: 0.55; }
  .mini i.on { opacity: 0; }
  .r-banner { left: 0; right: 0; top: 0; height: 34%; }
  .r-lower { left: 0; right: 0; top: 34%; bottom: 0; background: repeating-linear-gradient(135deg, var(--bg-3) 0 4px, var(--bg-2) 4px 8px) !important; }
  .r-pic { left: 8px; top: 18%; width: 22px; height: 22px; border: 3px solid var(--bg-1); background: var(--bg-3); }
  .area { position: absolute; overflow: hidden; display: flex; align-items: center; justify-content: center; color: var(--text-faint); }
  .area b { display: block; width: 100%; height: 100%; }
  .area :global(img), .area :global(video) { width: 100%; height: 100%; object-fit: cover; }
  .a-banner { left: 0; right: 0; top: 0; height: 34%; }
  .a-under { left: 0; right: 0; top: 34%; bottom: 0; }
  .a-whole { inset: 0; }
  .a-avatar { left: 8px; top: 18%; width: 22px; height: 22px; border: 3px solid var(--bg-1); box-sizing: content-box; margin: -3px 0 0 -3px; }
  .area.empty { background: color-mix(in srgb, var(--bg-3) 70%, transparent); outline: 1px dashed var(--line-strong); outline-offset: -2px; }
  .meta { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
  .name { font-weight: 600; font-size: 13px; }
  .note { display: none; }
  .state { font-size: 11px; color: var(--text-faint); }
  .state.set { color: var(--speaking); }
  .error { margin: 8px 0 0; font-size: 13px; color: var(--danger); }

  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ok { font-size: 13px; color: var(--speaking); }
  .bad { font-size: 13px; color: var(--danger); }
</style>
