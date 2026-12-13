<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import { session, sessions } from '../lib/session.svelte.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { userMenu, changeNamePrompt } from '../lib/actions.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { share } from '../lib/share.svelte.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { renderIncoming, textToHtml } from '../lib/html.ts';
  import { setBannerFromFile, useAsProfileBackground } from '../lib/banner-actions.ts';
  import { profilePresetItems } from '../lib/profile-presets-menu.ts';
  import { colorPicker } from '../lib/colorpicker.svelte.ts';
  import { stripBanner, type BannerView } from '../core/banner.ts';
  import { ownBanner, ownProfile, ownAvatar, OWN } from '../lib/banner.svelte.ts';
  import { OFFLINE_SESSION, offlineUser, offlineAvatar } from '../lib/offline-self.ts';
  import MediaFill from './MediaFill.svelte';
  import { confirmLinks } from '../lib/confirm-link.ts';
  import { bgPause } from '../lib/still.svelte.ts';
  import { imageEditor, EDITABLE_OR_GIF } from '../lib/image-editor.svelte.ts';

  // A person's card, next to what was clicked (a sheet at the bottom on phones)
  const open = $derived(ui.profile);
  // Opened from the start screen, before any server: your own card from what this device keeps
  const offline = $derived(open?.session === OFFLINE_SESSION && session.status !== 'connected');
  const user = $derived(offline ? offlineUser() : open ? session.user(open.session) : undefined);
  const isSelf = $derived(offline || (!!user && user.session === session.self?.session));
  const bannerOf = (slot: 'banner' | 'profile') => (!user ? null : offline ? OWN[slot].view() : session.banner(user.session, slot));
  const name = $derived(user ? store.displayName(user) : '');
  const talking = $derived(!!user && (voice.talking[user.session] || (isSelf && voice.transmitting)));
  const channelName = $derived(user ? session.channel(user.channelId)?.name || 'Root' : '');
  const sharing = $derived(user ? session.sharing[user.session] : undefined);
  const hue = $derived([...(user?.name ?? '')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 360);

  // The description comes later when the server only announced its hash
  // Yours is the one kept on this device (the same on every server, offline, and for friends); others' come from the server
  $effect(() => { if (!isSelf && user?.commentHash && !user.comment) session.loadComment(user.session); });
  const descText = $derived(isSelf ? p2p.description : user?.comment ?? '');
  const comment = $derived(descText ? renderIncoming(stripBanner(descText), store.trustedHosts).html : '');
  const pending = $derived(!isSelf && !!user?.commentHash && !user.comment);

  // A banner too big for a description is fetched from its owner (within the limit in Settings)
  $effect(() => {
    if (!user || isSelf) return;
    void user.comment; void user.commentHash; void user.name;
    untrack(() => session.ensureProfile(user));
  });

  // The banner behind the picture: theirs, or a color of their name until it arrives
  let previewColor = $state<string | null>(null);
  const banner = $derived<BannerView | null>(previewColor && isSelf ? { kind: 'color', color: previewColor } : user ? bannerOf('banner') : null);
  // Without a banner of one's own the banner area is left plain: the card's own background shows, as after removing the profile card
  const bannerStyle = $derived(banner?.kind === 'image' ? undefined : `background-color: ${banner?.kind === 'color' ? banner.color : 'transparent'}`);
  const still = $derived(!!user && bgPause.paused(user));

  // A card background picture that covers the card too: under the banner, or all of it (banner included)
  const skin = $derived.by(() => {
    const v = bannerOf('profile');
    return (v?.kind === 'image' || v?.kind === 'color') && v.scope ? v : null;
  });

  // Gone when the person left or the connection ended
  $effect(() => { if (open && (!user || (!offline && session.status !== 'connected'))) close(); });

  let el = $state<HTMLDivElement>();
  let pos = $state({ x: 0, y: 0 });
  let side = $state<'right' | 'left' | 'above'>('right');
  let sheet = $state(false);
  // Rows end a few pixels inside their list; the larger side gap keeps the card clear of the list's edge
  const GAP = 8, SIDE_GAP = 16, EDGE = 8;

  // What the card points at. A row as wide as the window leaves no room beside it,
  // so the card goes beside the name in it, level with the row.
  function anchorBox(o: NonNullable<typeof open>): { left: number; right: number; top: number; bottom: number } {
    if (!o.el?.isConnected) return o.anchor;
    const row = o.el.getBoundingClientRect();
    if (row.width <= 360) return row;
    const label = o.el.querySelector('.label, .name, .pname, strong')?.getBoundingClientRect();
    if (!label?.width) return row;
    // The name's own width, not its box, which may stretch over the row
    const text = Math.min(label.width, measure(o.el.querySelector('.label, .name, .pname, strong')!));
    return { left: label.left, right: label.left + text, top: row.top, bottom: row.bottom };
  }
  function measure(node: Element): number {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect().width;
  }

  // Like Discord: beside what was clicked, on the side toward the middle of the window, its top
  // level with the row and moved up only as far as the window needs. Your own panel at the bottom
  // opens it above, at the panel's left edge. It follows the row when the list scrolls.
  $effect(() => {
    const o = open;
    if (!o || !el) return;
    const place = () => {
      sheet = window.innerWidth < 560;
      if (sheet || !el) return;
      const a = anchorBox(o);
      const vw = window.innerWidth, vh = window.innerHeight, w = el.offsetWidth, h = el.offsetHeight;
      // The row scrolled out of sight: nothing left to point at
      if (o.el?.isConnected && (a.bottom < 0 || a.top > vh)) return close();
      let x: number, y: number;
      if (a.right - a.left >= 160 && a.top > vh * 0.6) {
        side = 'above';
        x = a.left;
        y = a.top - GAP - h;
      } else {
        const right = (a.left + a.right) / 2 < vw / 2;
        side = right ? 'right' : 'left';
        x = right ? a.right + SIDE_GAP : a.left - SIDE_GAP - w;
        if (right && x + w > vw - EDGE && a.left - SIDE_GAP - w >= EDGE) { x = a.left - SIDE_GAP - w; side = 'left'; }
        if (!right && x < EDGE && a.right + SIDE_GAP + w <= vw - EDGE) { x = a.right + SIDE_GAP; side = 'right'; }
        y = a.top;
      }
      pos = { x: Math.max(EDGE, Math.min(x, vw - w - EDGE)), y: Math.max(EDGE, Math.min(y, vh - h - EDGE)) };
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    // Scrolling anywhere but inside the card moves the row; follow it
    const scrolled = (e: Event) => { if (!el?.contains(e.target as Node)) place(); };
    document.addEventListener('scroll', scrolled, true);
    window.addEventListener('resize', place);
    return () => { ro.disconnect(); document.removeEventListener('scroll', scrolled, true); window.removeEventListener('resize', place); };
  });

  let error = $state('');
  let busy = $state(false);
  $effect(() => { void open?.session; error = ''; });

  function close() {
    ui.profile = null;
  }

  // Outside the card closes it; the click still reaches what is under the pointer
  function outside(e: MouseEvent) {
    if (editingDesc && !(e.target as Element).closest?.('.desc-area')) editingDesc = false;
    // The right-click menu (and the click that dismisses it) belongs to this card: its choices need the card to stay
    if (imageEditor.state || (e.target as Element).closest?.('[data-colorpicker], .menu[role="menu"], .catcher, .backdrop')) return;
    if (open && el && !el.contains(e.target as Node)) close();
    else if (bannerMenu && !(e.target as Element).closest?.('.bmenu, .banner-edit')) bannerMenu = false;
  }

  let picker = $state<HTMLInputElement>();
  // Pictures are cropped square first; a GIF or video is sent as it is
  async function pickPicture() {
    const file = picker?.files?.[0];
    if (picker) picker.value = '';
    if (!file) return;
    error = '';
    try {
      let picked: File = file;
      if (EDITABLE_OR_GIF.test(file.type)) {
        const r = await imageEditor.open(file, { effects: false, scopes: false, square: true, title: 'Crop picture' });
        if (!r) return;
        picked = r.file;
      }
      busy = true;
      error = await setBannerFromFile('avatar', picked, { keepShape: true });
    } catch {
      error = 'This file could not be read.';
    } finally {
      busy = false;
    }
  }

  // ─── Banner, half and full profile card: a color or a picture, GIF or video ───
  let bannerMenu = $state(false);
  let bannerPicker = $state<HTMLInputElement>();
  let bannerBusy = $state(false);
  // 'choose': the person picks where it goes in the editor (or in a menu, for a video)
  let target: 'banner' | 'under' | 'whole' | 'choose' = 'banner';

  async function chooseColor() {
    bannerMenu = false;
    // Starts on the current banner color, or on the color shown until there is one; shown live until Apply
    const start = banner?.kind === 'color' ? banner.color : hslToHex(hue, 0.38, 0.3);
    const c = await colorPicker.open(start, v => (previewColor = v));
    if (c) await commitColor(c); else previewColor = null;
  }
  function hslToHex(h: number, s: number, l: number): string {
    const a = s * Math.min(l, 1 - l);
    const f = (n: number) => {
      const k = (n + h / 30) % 12;
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
    };
    return `#${f(0)}${f(8)}${f(4)}`;
  }
  async function commitColor(value: string) {
    previewColor = null;
    await sessions.setBanner('banner', { kind: 'color', color: value.toLowerCase() });
  }

  function chooseFile(where: 'banner' | 'under' | 'whole') {
    bannerMenu = false;
    target = where;
    bannerPicker?.click();
  }
  async function pickBanner() {
    const file = bannerPicker?.files?.[0];
    if (bannerPicker) bannerPicker.value = '';
    if (!file) return;
    error = '';
    try {
      if (target === 'choose') {
        // A picture or GIF: the editor, where banner, lower half or whole card is chosen. A video: a menu asks.
        if (EDITABLE_OR_GIF.test(file.type)) error = await useAsProfileBackground(file);
        else askVideoPlace(file);
        return;
      }
      // A picture or GIF can be cropped, turned, darkened and blurred first. A video is used as it is.
      let use: File = file, keepShape = target !== 'banner';
      if (EDITABLE_OR_GIF.test(file.type)) {
        const r = await imageEditor.open(file, { effects: true, scopes: false, preview: target as 'banner' | 'under' | 'whole' });
        if (!r) return;
        use = r.file;
        // A picture the person did not change keeps the usual banner cut; a cropped one keeps its shape
        keepShape = target !== 'banner' || r.file !== file;
      }
      bannerBusy = true;
      error = target === 'banner' ? await setBannerFromFile('banner', use, { keepShape }) : await setBannerFromFile('profile', use, { keepShape, scope: target });
    } catch {
      error = 'This file could not be read.';
    } finally {
      bannerBusy = false;
    }
  }

  async function chooseCardColor(where: 'under' | 'whole') {
    const cur = ownProfile.value;
    const start = cur?.kind === 'color' && cur.scope === where ? cur.color : '#26282d';
    const c = await colorPicker.open(start);
    if (c) await sessions.setBanner('profile', { kind: 'color', color: c.toLowerCase(), scope: where });
  }
  // A video has no editor: a menu says where it goes
  function askVideoPlace(file: File) {
    const use = async (scope: 'banner' | 'under' | 'whole') => {
      error = scope === 'banner' ? await setBannerFromFile('banner', file, {}) : await setBannerFromFile('profile', file, { keepShape: true, scope });
    };
    menu.showAt(menu.last.x, menu.last.y, [
      { header: true, label: 'Use this video as' },
      { label: 'Banner', action: () => use('banner') },
      { label: 'Lower half', action: () => use('under') },
      { label: 'Whole profile card', action: () => use('whole') }
    ]);
  }
  // A color: for the banner, the lower half or the whole card
  function askColorPlace() {
    menu.showAt(menu.last.x, menu.last.y, [
      { header: true, label: 'Add a color' },
      { label: 'Banner', action: chooseColor },
      { label: 'Lower half', action: () => chooseCardColor('under') },
      { label: 'Whole profile card', action: () => chooseCardColor('whole') }
    ]);
  }

  // Right-click on this card: the choices for your own profile card (avatar, a background, a color)
  const cardChoices = {
    avatar: () => picker?.click(),
    // A picture, GIF or video: the editor (or a menu for a video) asks where it goes
    background: () => { bannerMenu = false; target = 'choose'; bannerPicker?.click(); },
    color: askColorPlace,
    // Save the profile as it is under a name, pick a saved one, rename, replace or delete one
    presets: () => menu.showAt(menu.last.x, menu.last.y, profilePresetItems()),
    removeAvatar: () => sessions.setBanner('avatar', null),
    // Read when the menu opens: only offered while there is a profile card to remove
    // It takes the banner (also its color) and the card picture away, so the card is plain again
    get remove() {
      return ownProfile.value || ownBanner.value ? () => sessions.clearProfileCard() : undefined;
    }
  };

  // Without a server the menu has only what works here
  function offlineMenu() {
    return [
      { header: true, label: user?.name ?? '' },
      { label: 'Change avatar...', action: cardChoices.avatar },
      { label: 'Add a background', action: cardChoices.background },
      { label: 'Add a color', action: cardChoices.color },
      { label: 'Profile presets', action: cardChoices.presets },
      ...(ownAvatar.value ? [{ label: 'Remove avatar', action: cardChoices.removeAvatar }] : []),
      ...(cardChoices.remove ? [{ label: 'Remove profile card', danger: true, action: cardChoices.remove }] : [])
    ];
  }

  async function removeBanner() {
    bannerMenu = false;
    previewColor = null;
    await sessions.setBanner('banner', null);
  }

  // Only for someone who is not a friend yet; sending is a private message with my friend code, nothing else
  const canAddFriend = $derived(!!user && !isSelf && p2p.supported && !p2p.isFriend(user.hash));
  const requested = $derived(!!user && p2p.isRequested(user.hash));
  let friendBusy = $state(false);
  // Asks first: the request goes through the server, so the server's operator can read it
  function addFriend() {
    if (!user || friendBusy) return;
    const target = user.session;
    ui.prompt = {
      title: 'Send friend request?', label: '', input: 'none', confirm: 'Yes', cancel: 'No',
      text: 'The request goes through this Mumble server, so its operator can see your friend code and who you are adding. If the operator is malicious, they could link your identity across servers, or swap the code and sit between you and this person. Safer: send your friend code to them privately, some other way you trust (Friends > View Code), and let them add you with it. Send the request through this server anyway?',
      onsubmit: async () => {
        friendBusy = true;
        error = await session.sendFriendRequest(target);
        friendBusy = false;
      }
    };
  }

  function message() {
    if (!user) return;
    session.selectView(`dm:${user.session}`);
    close();
  }

  // Editing your own description in place: Enter or the check saves, clicking elsewhere discards
  let editingDesc = $state(false);
  let draftDesc = $state('');
  $effect(() => { void open; editingDesc = false; });
  function startDescEdit() {
    const doc = new DOMParser().parseFromString(stripBanner(descText).replace(/<br\s*\/?>/gi, '\n'), 'text/html');
    draftDesc = (doc.body.textContent ?? '').trim();
    editingDesc = true;
  }
  function saveDesc() {
    if (!editingDesc) return;
    session.setComment(draftDesc.trim() ? textToHtml(draftDesc.trim()) : '');
    editingDesc = false;
  }
  const focusNow = (node: HTMLElement) => node.focus();
</script>

<svelte:window onmousedowncapture={outside} onkeydown={e => { if (open && !imageEditor.state && e.key === 'Escape') { if (editingDesc) editingDesc = false; else if (bannerMenu) bannerMenu = false; else close(); } }} />

{#if open && user}
  {#if sheet}<button class="scrim" aria-label="Close" onclick={close}></button>{/if}
  <div class="card {side}" class:sheet class:skinned={skin?.scope === 'whole'} role="dialog" tabindex="-1" aria-label="Profile of {name}" bind:this={el}
    style:left={sheet ? undefined : `${pos.x}px`} style:top={sheet ? undefined : `${pos.y}px`}
    oncontextmenu={e => menu.show(e, offline ? offlineMenu() : userMenu(user, cardChoices))}>
    {#if skin?.scope === 'whole'}{#if skin.kind === 'color'}<div class="fill" style:background-color={skin.color}></div>{:else}<MediaFill class="fill" view={skin} paused={still} />{/if}{/if}
    <div class="banner" style={skin?.scope === 'whole' ? undefined : bannerStyle}>
      {#if skin?.scope !== 'whole' && banner?.kind === 'image'}<MediaFill class="fill" view={banner} paused={still} />{/if}
    </div>
    {#if isSelf}
      <input bind:this={bannerPicker} type="file" accept="image/*,video/mp4,video/webm" hidden onchange={pickBanner} />
    {/if}
    <div class="lower" class:skinned={skin?.scope === 'under'}>
    {#if skin?.scope === 'under'}{#if skin.kind === 'color'}<div class="fill" style:background-color={skin.color}></div>{:else}<MediaFill class="fill" view={skin} paused={still} />{/if}{/if}
    <div class="top">
      <span class="pic"><Avatar name={user.name} size={80} speaking={talking} src={offline ? offlineAvatar() : session.avatar(user.session)} /></span>
      {#if isSelf}
        <input bind:this={picker} type="file" accept="image/*,video/mp4,video/webm" hidden onchange={pickPicture} />
      {/if}
    </div>
    <div class="body">
      <h3>{name}</h3>
      <p class="sub">
        {#if name !== user.name}<span>{user.name}</span>{/if}
        {#if offline}<span>Not connected</span>
        {:else}<span>{user.userId != null ? 'Registered' : 'Guest'}</span>{/if}
        {#if isSelf}<span>You</span>{/if}
      </p>
      {#if user.selfMute || user.mute || user.selfDeaf || user.deaf || user.prioritySpeaker || user.recording}
        <p class="flags">
          {#if user.selfDeaf || user.deaf}<span>{user.deaf ? 'Server deafened' : 'Deafened'}</span>
          {:else if user.selfMute || user.mute}<span>{user.mute ? 'Server muted' : 'Muted'}</span>{/if}
          {#if user.prioritySpeaker}<span>Priority speaker</span>{/if}
          {#if user.recording}<span class="bad">Recording</span>{/if}
        </p>
      {/if}

      <div class="box">
        {#if !offline}
        <h4>In channel</h4>
        <p class="where"><Icon name="channel" size={14} /><span>{channelName}</span></p>
        {#if sharing}
          <p class="where live"><Icon name={sharing} size={14} /><span>{isSelf ? `Sharing your ${sharing}` : `Sharing their ${sharing}`}</span></p>
        {/if}
        {#if user && session.watchTogether[user.session]}
          <p class="where live"><Icon name="watch" size={14} /><span>Hosting watch together: {session.watchTogether[user.session].title}</span></p>
        {/if}
        {/if}
        <div class="desc-area">
          <div class="dhead">
            <h4>Description</h4>
            {#if isSelf}
              {#if editingDesc}
                <button class="desc-btn" title="Save" aria-label="Save description" onclick={saveDesc}><Icon name="check" size={14} /></button>
              {:else}
                <button class="desc-btn" title="Edit description" aria-label="Edit description" disabled={pending} onclick={startDescEdit}><Icon name="pen" size={14} /></button>
              {/if}
            {/if}
          </div>
          {#if editingDesc}
            <textarea class="desc-input" rows="3" bind:value={draftDesc} use:focusNow maxlength="2000" placeholder="Tell people about yourself"
              onkeydown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveDesc(); } }}></textarea>
          {:else if comment}
            {#if isSelf}
              <div class="html editable" use:confirmLinks role="button" tabindex="0" title="Click to edit" onclick={e => { if (!(e.target as Element).closest('a')) startDescEdit(); }}
                onkeydown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) startDescEdit(); }}>{@html comment}</div>
            {:else}
              <div class="html" use:confirmLinks>{@html comment}</div>
            {/if}
          {:else if pending}
            <p class="dim">Loading...</p>
          {:else}
            <p class="dim">{isSelf ? 'You have no description yet. Click the pen to write one.' : 'No description.'}</p>
          {/if}
          {#if isSelf && editingDesc}
            <p class="dim keep">Saved on this device. It is shown to friends, in groups and calls, and put on every server you join.</p>
          {/if}
        </div>
      </div>

      {#if error}<p class="error">{error}</p>{/if}

      {#if !offline}
      <div class="actions">
        {#if isSelf}
          {#if !offline}<button class="btn" onclick={() => { const u = user; close(); changeNamePrompt(u); }}>Change name</button>{/if}
        {:else}
          <button class="btn primary" onclick={message}>Send message</button>
          {#if canAddFriend}
            <button class="btn" disabled={requested || friendBusy} title={requested ? 'Waiting for them to accept in their Friends window' : 'Send a friend request'} onclick={addFriend}>{requested ? 'Request sent' : 'Add Friend'}</button>
          {/if}
          {#if sharing}
            {#if share.watchOf(user.session)}<button class="btn" onclick={() => share.unwatch(user.session)}>Stop watching</button>
            {:else}<button class="btn" onclick={() => share.watch(sessions.active, user.session)}>Watch</button>{/if}
          {/if}
          <button class="btn icon" title="More" aria-label="More" onclick={e => menu.show(e, userMenu(user))}><Icon name="more" size={16} /></button>
        {/if}
      </div>
      {/if}
    </div>
    </div>
  </div>
{/if}

<style>
  .dhead { display: flex; align-items: center; justify-content: space-between; }
  .desc-btn { background: none; border: 0; padding: 2px 4px; color: var(--text-dim); cursor: pointer; display: inline-flex; }
  .desc-btn:hover:not(:disabled) { color: var(--text); }
  .desc-input { width: 100%; box-sizing: border-box; resize: vertical; padding: 6px 8px; font: inherit; font-size: 13px; background: var(--bg-0); color: var(--text); border: 1px solid var(--line); }
  .desc-input:focus { outline: none; border-color: var(--accent); }
  .scrim { position: fixed; inset: 0; z-index: 90; background: rgb(0 0 0 / 0.5); }
  .card {
    position: fixed; z-index: 91; width: 320px; max-height: calc(100vh - 16px); overflow-y: auto;
    background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-modal);
    animation: pop 60ms var(--ease);
  }
  /* Slides in from the side of what was clicked */
  .card.right { --from: translateX(-6px); }
  .card.left { --from: translateX(6px); }
  .card.above { --from: translateY(6px); }
  .card.sheet { left: 0; right: 0; bottom: 0; width: auto; max-height: 85vh; border-bottom: 0; padding-bottom: env(safe-area-inset-bottom); animation: up 160ms var(--ease); }
  /* The banner runs behind the whole picture: as much of it below the picture as above it */
  /* A picture over the whole card, or only under the banner */
  .card.skinned, .lower.skinned { isolation: isolate; }
  .lower { position: relative; }
  :global(.fill) { position: absolute; inset: 0; z-index: -1; }
  .card.skinned .banner { background: none; }
  .card.skinned h3, .card.skinned .sub, .lower.skinned h3, .lower.skinned .sub { text-shadow: 0 1px 3px rgb(0 0 0 / 0.75); color: #fff; }
  .card.skinned .sub, .lower.skinned .sub { color: rgb(255 255 255 / 0.8); }
  .banner { position: relative; height: 128px; overflow: hidden; isolation: isolate; }
  .banner-edit { position: absolute; top: 8px; right: 8px; width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;
    background: rgb(0 0 0 / 0.55); color: #fff; border: 0; }
  .banner-edit:hover:not(:disabled) { background: var(--accent); color: var(--accent-text); }
  .bmenu { position: absolute; z-index: 3; top: 40px; right: 8px; min-width: 190px; padding: 5px;
    background: var(--bg-1); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); }
  .bmenu button { display: block; width: 100%; padding: 6px 10px; line-height: 20px; text-align: left; color: var(--text); }
  .bmenu button:hover, .bmenu button:focus-visible { background: var(--accent); color: var(--accent-text); outline: none; }
  .top { position: relative; height: 0; padding: 0 16px; }
  /* The picture sits over the edge of the banner, framed in the card's color */
  .pic { position: absolute; left: 14px; top: -108px; display: flex; border: 4px solid var(--bg-1); background: var(--bg-1); }
  .pic-edit { position: absolute; left: 76px; top: -46px; width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;
    background: var(--bg-3); color: var(--text); border: 2px solid var(--bg-1); transition: background 120ms var(--ease); }
  .pic-edit:hover:not(:disabled) { background: var(--accent); color: var(--accent-text); }
  .body { padding: 16px 16px 16px; }
  h3 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.015em; overflow-wrap: anywhere; }
  .sub { display: flex; flex-wrap: wrap; gap: 0 10px; margin: 2px 0 0; font-size: 13px; color: var(--text-dim); }
  .sub span + span::before { content: ''; display: inline-block; width: 3px; height: 3px; margin: 0 10px 3px 0; background: var(--text-faint); }
  .flags { display: flex; flex-wrap: wrap; gap: 4px; margin: 10px 0 0; }
  .flags span { font-size: 11px; font-weight: 500; padding: 0 6px; line-height: 20px; background: var(--bg-3); color: var(--text-dim); }
  .flags .bad { background: color-mix(in srgb, var(--danger) 16%, transparent); color: var(--danger); }
  .box { margin-top: 14px; padding: 10px 12px 12px; background: var(--bg-0); border: 1px solid var(--line); }
  h4 { margin: 10px 0 4px; font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-faint); }
  h4:first-child { margin-top: 0; }
  .where { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 14px; min-width: 0; }
  .where :global(svg) { flex: none; color: var(--text-faint); }
  .where span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .where.live, .where.live :global(svg) { color: var(--speaking); }
  .html { max-height: 220px; overflow-y: auto; font-size: 14px; overflow-wrap: anywhere; user-select: text; }
  .html :global(p) { margin: 0 0 6px; }
  .html :global(img) { max-width: 100%; }
  .dim { margin: 0; font-size: 14px; color: var(--text-dim); }
  .error { margin: 10px 0 0; font-size: 13px; color: var(--danger); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  .actions .primary { flex: 1; }
  .btn.icon { padding: 8px 10px; }
  @keyframes pop { from { opacity: 0; transform: var(--from, none); } }
  @keyframes up { from { transform: translateY(24px); opacity: 0; } }
  .html.editable { cursor: text; }
  .keep { margin: 4px 0 0; font-size: 12px; }
</style>
