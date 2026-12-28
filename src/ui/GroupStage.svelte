<script lang="ts">
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import MediaFill from './MediaFill.svelte';
  import VoiceStage from './VoiceStage.svelte';
  import { groupMedia } from '../lib/group-media.svelte.ts';
  import CallTimer from './CallTimer.svelte';
  import type { StageView } from '../lib/stage-view.ts';
  import ResizeHandle from './ResizeHandle.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { menu, type MenuItem } from '../lib/menu.svelte.ts';
  import { cardBackgroundMenu } from '../lib/actions.ts';
  import { ownCard, ownBanner, cardSource } from '../lib/banner.svelte.ts';
  import { bgPause, stills } from '../lib/still.svelte.ts';
  import { callOrJoin, callLabel, askCall, callTitle, SELF_BG } from '../lib/group-actions.ts';
  import { hiddenCards } from '../lib/hidden-cards.svelte.ts';
  import { memberLabel, memberPicture, myCallIn, friendCardBackground } from '../lib/group-helpers.ts';
  import { offlineAvatar } from '../lib/offline-self.ts';
  import type { P2pSavedGroup } from '../core/p2p-wire.ts';
  import { summary, endText } from '../lib/group-ui.ts';

  // The people of the group's call in the middle, above the messages, laid out like the people of a voice channel in a server: a bar with
  // the name and the call's buttons, and cards that fill the room, as tall as the stage was dragged (the handle under it; the size is the
  // same as the server's). Right-click a card: your own opens its card background (like in a server), another person's their volume.
  // Without a call here, one line that says so and offers to start or join it.
  let { group, onmembers, fill = false, callTimer = false }: { group: P2pSavedGroup; onmembers?: () => void; fill?: boolean; callTimer?: boolean } = $props();
  // The phone's layout has no channel list to show the counter in, so the call's bar does
  const since = $derived(callTimer ? group.call?.since : undefined);

  const call = $derived(myCallIn(group));
  const active = $derived(call?.state === 'active');
  const blocked = $derived(!!p2p.call || (!!p2p.state.group && !call));
  // Who is in the call, as members of the group where they are one (a person who was just called in is not listed yet)
  const cards = $derived.by(() => {
    if (!call) return [];
    return call.members.filter(m => m.id === call.me || !hiddenCards.has({ hash: m.key, name: m.name })).map(m => {
      const g = group.members.find(x => x.key === m.key);
      const self = m.id === call.me;
      const name = g ? memberLabel(g) : m.friend ? p2p.nameOf(m.friend) : m.name || 'Member';
      return { id: m.id, key: m.key, friend: m.friend ?? g?.friend, name, self, muted: m.muted, deafened: m.deafened, src: self ? offlineAvatar() : g ? memberPicture(g) : m.friend ? p2p.avatarOf(m.friend) : null };
    }).sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
  });
  const ended = $derived(p2p.state.groupEnd?.callId && !p2p.state.group && !group.call ? p2p.state.groupEnd : null);
  const note = $derived(ended && group.name === ended.name ? endText(ended.reason, '') : '');

  // The same height and fold as the voice channel of a server (one setting for both)
  const stored = (key: string, fallback: number) => { try { return Number(localStorage.getItem(key)) || fallback; } catch { return fallback; } };
  let tilesHeight = $state(stored('libertad.stageHeight', 210));
  const maxHeight = () => Math.max(160, window.innerHeight - 220);
  let folded = $state((() => { try { return localStorage.getItem('libertad.stageCollapsed') === '1'; } catch { return false; } })());
  function toggle() {
    folded = !folded;
    try { localStorage.setItem('libertad.stageCollapsed', folded ? '1' : '0'); } catch { /* storage unavailable */ }
  }

  // The cards fill the stage completely: rows of equal tiles, with the number of columns chosen so the tiles come closest to a 16:9 shape
  let gridW = $state(0), gridH = $state(0);
  const GAP = 8, PAD = 8;
  const cols = $derived.by(() => {
    const n = cards.length;
    const w = gridW - PAD * 2, h = gridH - PAD * 2;
    if (n < 2 || w <= 0 || h <= 0) return 1;
    let best = 1, bestSize = 0;
    for (let c = 1; c <= n; c++) {
      const r = Math.ceil(n / c);
      const size = Math.min((w - GAP * (c - 1)) / c, ((h - GAP * (r - 1)) / r) * 16 / 9);
      if (size > bestSize + 0.5) { best = c; bestSize = size; }
    }
    return best;
  });
  const rows = $derived.by(() => {
    const out: (typeof cards)[] = [];
    for (let i = 0; i < cards.length; i += cols) out.push(cards.slice(i, i + cols));
    return out;
  });
  const avatar = $derived.by(() => {
    const cellW = (gridW - PAD * 2 - GAP * (cols - 1)) / cols;
    const cellH = (gridH - PAD * 2 - GAP * (rows.length - 1)) / Math.max(1, rows.length);
    return Math.max(24, Math.min(128, Math.round(Math.min(cellH * 0.5, cellW * 0.34))));
  });

  const talking = (c: { id: number; self: boolean }) => voice.groupTalking(c.id) || (c.self && voice.transmitting && !p2p.muted);

  // My own card's background (the same as in the servers: a card background of my own, else my banner); a friend's comes from the profile they sent (friendCardBackground), other members send none
  const myBg = $derived(ownCard.view() ?? cardSource.view() ?? ownBanner.view());

  // The stage of a server's voice channel (VoiceStage) over this call, once its stand-in session is there (from then on the screen,
  // the camera and Watch Together are shown the way they are on a server: the picture large above the people, with its bar and player).
  // Until then, and while the call is only being set up, the plain cards below are shown.
  const byNumber = $derived(new Map(cards.map(c => [groupMedia.sessionOf(c.id), c])));
  const stage = $derived.by<StageView | null>(() => {
    const s = groupMedia.session;
    if (!call || !active || !s) return null;
    return {
      session: s,
      title: group.name,
      name: u => byNumber.get(u.session)?.name ?? u.name,
      avatar: n => byNumber.get(n)?.src ?? null,
      talking: n => { const c = byNumber.get(n); return !!c && talking(c); },
      background: n => (n === groupMedia.me ? myBg : friendCardBackground(byNumber.get(n)?.friend)),
      backgroundKey: SELF_BG,
      menu: (e, u) => { const c = byNumber.get(u.session); if (c) cardMenu(e, c); }
    };
  });

  function cardMenu(e: MouseEvent, c: (typeof cards)[number]) {
    const items: MenuItem[] = [{ header: true, label: c.name }];
    if (c.self) {
      const paused = bgPause.paused(SELF_BG);
      items.push(
        { label: 'Change Card Background', action: () => menu.showAt(menu.last.x, menu.last.y, cardBackgroundMenu()) },
        {
          label: 'Pause Background', checked: paused,
          action: () => {
            if (paused) { bgPause.setUser(SELF_BG, false); bgPause.setAll(false); return; }
            menu.showAt(menu.last.x, menu.last.y, [
              { header: true, label: 'Pause Background' },
              { label: 'Stop for this user', action: () => bgPause.setUser(SELF_BG, true) },
              { label: 'Stop for all users', action: () => bgPause.setAll(true) }
            ]);
          }
        },
        { label: 'Mute', checked: p2p.muted, action: () => p2p.setMuted(!p2p.muted) },
        { label: 'Deafen', checked: p2p.deafened, action: () => p2p.setDeafened(!p2p.deafened) }
      );
    } else {
      items.push(
        { label: 'Mute for me', checked: voice.memberMuted(c.key), action: () => voice.setMemberMute(c.id, c.key, !voice.memberMuted(c.key)) },
        {
          label: 'Volume',
          slider: { value: voice.memberVolume(c.key), min: 0, max: 2, step: 0.05, reset: 1, format: v => `${Math.round(v * 100)}%`, oninput: v => voice.setMemberVolume(c.id, c.key, v) }
        }
      );
    }
    menu.show(e, items);
  }
</script>

{#if call && stage}
  <VoiceStage group={stage} {fill} {since}>
    {#snippet actions()}
      {#if onmembers}<button class="icon-btn" title="People" aria-label="People" onclick={onmembers}><Icon name="users" size={18} /></button>{/if}
    {/snippet}
  </VoiceStage>
{:else if call}
  <section class="stage" class:collapsed={folded} class:fill aria-label="Call" style:height={folded || fill ? undefined : `${tilesHeight}px`}>
    <header class="top">
      <button class="title" onclick={toggle} aria-expanded={!folded}>
        <svg class="caret" class:collapsed={folded} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3l3 4 3-4" fill="none" stroke="currentColor" stroke-width="1.6" /></svg>
        <span class="name">{group.name}</span>
        {#if since !== undefined}<CallTimer {since} />{/if}
        <span class="count">{cards.length}</span>
        <span class="live"><Icon name="channel" size={14} /> {active ? summary(call) : 'Joining…'}</span>
        {#if folded}
          <span class="mini" aria-hidden="true">
            {#each cards.slice(0, 8) as c (c.id)}<Avatar name={c.name} size={18} speaking={talking(c)} src={c.src} />{/each}
          </span>
        {/if}
      </button>
      <button class="icon-btn" class:on={p2p.muted} aria-pressed={p2p.muted} title={p2p.muted ? 'Unmute' : 'Mute'} aria-label={p2p.muted ? 'Unmute' : 'Mute'} onclick={() => p2p.setMuted(!p2p.muted)}><Icon name={p2p.muted ? 'mic-off' : 'mic'} size={18} /></button>
      <button class="icon-btn" class:on={p2p.deafened} aria-pressed={p2p.deafened} title={p2p.deafened ? 'Undeafen' : 'Deafen'} aria-label={p2p.deafened ? 'Undeafen' : 'Deafen'} onclick={() => p2p.setDeafened(!p2p.deafened)}><Icon name={p2p.deafened ? 'headphones-off' : 'headphones'} size={18} /></button>
      {#if onmembers}<button class="icon-btn" title="People" aria-label="People" onclick={onmembers}><Icon name="users" size={18} /></button>{/if}
      <button class="btn danger" onclick={() => p2p.leaveGroup()}><Icon name="phone-off" size={16} />{call.role === 'admin' ? 'End call' : 'Leave'}</button>
    </header>
    {#if !folded}
      <ResizeHandle bind:width={tilesHeight} edge="bottom" min={110} max={maxHeight} initial={210} storageKey="libertad.stageHeight" label="Resize the tiles" />
      {#if !call.keyed && active}<p class="keys">Setting up the keys of this call…</p>{/if}
      <div class="tiles" role="group" aria-label="People in this call" bind:clientWidth={gridW} bind:clientHeight={gridH}>
        {#each rows as row, r (r)}
          <div class="row" role="presentation">
            {#each row as c (c.id)}
              {@const bg = c.self ? myBg : friendCardBackground(c.friend)}
              <div class="tile" class:talking={talking(c)} class:self={c.self} role="presentation" title={c.name} oncontextmenu={e => cardMenu(e, c)}>
                {#if bg}
                  {#if bg.kind === 'color'}<span class="card-bg" style="background-color:{bg.color}" aria-hidden="true"></span>
                  {:else if bg.kind === 'image'}<MediaFill class="card-bg" view={bg} paused={bgPause.paused(c.self ? SELF_BG : { hash: c.key, name: c.name })} crop={bg.mime.startsWith('video/') ? null : stills.crop(bg)} />{/if}
                {/if}
                <Avatar name={c.name} size={avatar} speaking={talking(c)} src={c.src} />
                <span class="who">{c.name}{c.self ? ' (you)' : ''}</span>
                {#if c.deafened}<span class="badge admin" title="Deafened"><Icon name="headphones-off" size={13} /></span>
                {:else if c.muted}<span class="badge admin" title="Muted"><Icon name="mic-off" size={13} /></span>{/if}
              </div>
            {/each}
          </div>
        {/each}
      </div>
    {/if}
  </section>
{:else}
  <div class="stage idle" aria-label="Call">
    <header class="top">
      {#if group.call}
        <span class="liner"><span class="live"><Icon name="channel" size={14} /> Call in progress, {group.call.size} {group.call.size === 1 ? 'person' : 'people'}</span>{#if since !== undefined} <CallTimer {since} />{/if}</span>
        <button class="btn primary" disabled={blocked} onclick={() => callOrJoin(group)}><Icon name="phone" size={16} />{callLabel(group)}</button>
      {:else}
        <span class="liner dim">{note || 'No call right now. Starting one rings the members who are online.'}</span>
        <button class="btn primary" disabled={blocked} title={callTitle(group)} onclick={() => callOrJoin(group)} oncontextmenu={e => askCall(e, group)}><Icon name="phone" size={16} />Start call</button>
      {/if}
    </header>
  </div>
{/if}

<style>
  .stage { position: relative; flex: 0 1 auto; display: flex; flex-direction: column; min-height: 0; border-bottom: 5px solid transparent; background: transparent; --rh-shift: 2.5px; z-index: 1; }
  /* The divider under the cards: 5px, dark and blurred like the others; the resize handle is centered on it */
  .stage::after { content: ''; position: absolute; left: 0; right: 0; bottom: -5px; height: 5px; background: var(--panel-divider, rgb(0 0 0 / 0.4)); backdrop-filter: blur(var(--panel-blur, 10px)); pointer-events: none; }
  .stage.fill { flex: 1; border-bottom: 0; }
  header { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 4px 8px 4px 4px; background-color: var(--glass-1, transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0.4)), rgb(0 0 0 / var(--panel-shade, 0.4))); backdrop-filter: blur(var(--panel-blur, 10px)); }
  .idle header { padding: 6px 12px; gap: 8px; min-height: 44px; }
  .liner { flex: 1; min-width: 0; }
  .dim { color: var(--text-dim); font-size: 13px; }
  .title { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; padding: 6px 8px; text-align: left; }
  .title:hover { background: var(--bg-hover); }
  .caret { flex: none; color: var(--text-faint); }
  .caret.collapsed { transform: rotate(-90deg); }
  .name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .count { font-size: 12px; color: var(--text-faint); }
  .live { display: inline-flex; align-items: center; gap: 6px; color: var(--speaking); font-weight: 600; font-size: 13px; white-space: nowrap; }
  .mini { display: flex; gap: 3px; min-width: 0; overflow: hidden; margin-left: 4px; }
  .icon-btn.on { color: var(--danger); }
  .keys { margin: 0; padding: 4px 12px 0; font-size: 12px; color: var(--text-dim); }

  /* Cards: equal 16:9 tiles, sized by the script to fill the stage (the same as a server's voice channel) */
  .tiles { flex: 1; min-height: 0; padding: 8px; display: flex; flex-direction: column; gap: 8px; overflow: hidden; }
  .row { flex: 1 1 0; min-height: 0; display: flex; gap: 8px; }
  .tile { position: relative; flex: 1 1 0; min-width: 0; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden;
    background: var(--bg-2); border: 2px solid transparent; transition: border-color 80ms; }
  .tile:hover { background: var(--bg-hover); }
  .tile.talking { border-color: var(--speaking); box-shadow: 0 0 0 1px var(--speaking), 0 0 18px -4px var(--speaking); }
  .tile :global(.card-bg) { position: absolute; inset: 0; background-size: cover; background-position: center; background-repeat: no-repeat; pointer-events: none; }
  .tile :global(.avatar) { position: relative; }
  .who { position: absolute; left: 4px; bottom: 4px; max-width: calc(100% - 8px); padding: 1px 6px; font-size: 12px; color: #fff; background: rgb(0 0 0 / 0.6); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tile.self .who { font-weight: 600; }
  .badge { position: absolute; top: 4px; right: 4px; display: inline-flex; padding: 2px; color: #fff; background: rgb(0 0 0 / 0.6); }
  .badge.admin { color: var(--danger); }
</style>
