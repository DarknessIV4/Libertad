<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { Snippet } from 'svelte';
  import { groups } from '../lib/groups.svelte.ts';
  import Avatar from './Avatar.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { clockOf, dayOf, dayLabel, fullTime } from '../lib/time.ts';
  import GroupPicture from './GroupPicture.svelte';
  import GroupFile from './GroupFile.svelte';
  import { groupFiles } from '../lib/group-files.svelte.ts';
  import { gifs } from '../lib/gifs.svelte.ts';
  import { stickers, stickerId, isStickerText } from '../lib/stickers.svelte.ts';
  import PollCard from './PollCard.svelte';
  import { offlineAvatar } from '../lib/offline-self.ts';
  import { menu, type MenuItem } from '../lib/menu.svelte.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { store } from '../lib/settings.svelte.ts';
  import { MAX_GROUP_TEXT } from '../core/group-wire.ts';
  import type { P2pGroupMessage } from '../core/p2p-wire.ts';
  import { segments, mentionColor, type MentionContext } from '../lib/group-mentions.ts';

  // The messages of one group: the name of whoever wrote, then what they wrote; lines in a row from one person share the name
  let { id, empty }: { id: string; empty: Snippet } = $props();

  // The messages of the chat channel on screen (the group's own Chat has the ones written without a channel)
  const channel = $derived(groups.textChannel(id));
  const raw = $derived(groups.logs[id] ?? []);
  // Votes are not messages of the chat: each one is counted in its poll
  const all = $derived(raw.filter(m => !m.vote && (m.ch ?? '') === channel));
  const votesOf = $derived.by(() => {
    const by = new Map<string, P2pGroupMessage[]>();
    for (const m of raw) if (m.vote && m.re) { const l = by.get(m.re); if (l) l.push(m); else by.set(m.re, [m]); }
    return by;
  });
  // Only the newest messages are drawn (Settings, Groups); going up to the top loads as many older ones, and so on
  const perLoad = $derived(store.settings.groupShowLimit !== false ? Math.max(1, Math.round(Number(store.settings.groupShowCount)) || 30) : 0);
  let visible = $state(0);
  // True once older messages were loaded: that is when the arrow down is offered
  let expanded = $state(false);
  let seenId = '';
  let seenPer = -1;
  let seenLen = 0;
  // A group (or the setting) changed: start again from the newest. New messages while reading older ones do not move what is on screen.
  $effect(() => {
    const n = all.length, per = perLoad, gid = `${id}/${channel}`;
    untrack(() => {
      if (seenId !== gid || seenPer !== per || visible === 0 || !per) {
        visible = per; expanded = false; pinned = true; seenId = gid; seenPer = per;
      } else if ((!pinned || expanded) && n > seenLen) visible += n - seenLen;
      seenLen = n;
    });
  });
  const entries = $derived(perLoad && visible ? all.slice(-visible) : all);
  const hidden = $derived(all.length - entries.length);

  // The browser keeps the person's place: the list is an ordinary scrolling column with native scroll anchoring (overflow-anchor: auto), so
  // messages added or removed ABOVE what is on screen (older ones loaded, or hidden again) do not move it. Nothing here sets the scroll position
  // while the person scrolls (setting it by hand stops a scroll that is still going); it is only set to go to the newest messages.
  let list: HTMLDivElement;
  let inner: HTMLDivElement;
  let pinned = true;           // at the bottom: the newest messages are in view (kept there while messages or pictures arrive)
  let lastTop = 0;
  const LOAD_AT = 500;         // px from the top: the next older messages are loaded (well before the top, so a scroll goes on through them)
  const UNLOAD_MARGIN = LOAD_AT + 400; // px: loaded older messages this far above the screen are hidden again (more than LOAD_AT, so it does not flip back)
  const fromBottom = () => list.scrollHeight - list.clientHeight - list.scrollTop;
  const toBottom = () => { if (list) { list.scrollTop = list.scrollHeight; lastTop = list.scrollTop; } };

  // Going up: load the next perLoad older messages
  function older() {
    if (!hidden || !perLoad) return;
    // At the very top the browser does not anchor (the new messages would push into view), so the place is kept by hand there
    const first = list && list.scrollTop < 1 ? list.querySelector<HTMLElement>('.msg') : null;
    const was = first?.getBoundingClientRect().top ?? 0;
    visible += perLoad;
    expanded = true;
    if (first) void tick().then(() => { if (list.scrollTop < 1) list.scrollTop += first.getBoundingClientRect().top - was; });
  }
  // Going down: once a whole batch of the loaded older messages is far above the screen, it is hidden again
  function unload() {
    if (!list || !expanded || visible <= perLoad) return;
    const drop = Math.min(perLoad, visible - perLoad);
    const anchor = list.querySelectorAll<HTMLElement>('.msg')[drop];
    if (!anchor || anchor.getBoundingClientRect().top - list.getBoundingClientRect().top > -UNLOAD_MARGIN) return;
    visible -= drop;
    if (visible <= perLoad) expanded = false;
  }
  // The newest messages again, with every older one that was loaded hidden
  async function toNewest() {
    pinned = true;
    expanded = false;
    visible = perLoad;
    await tick();
    toBottom();
  }
  const onScroll = () => {
    const top = list.scrollTop, delta = top - lastTop;
    lastTop = top;
    pinned = fromBottom() < 40;
    if (!delta) return;
    if (delta < 0) { if (top < LOAD_AT) older(); }
    else if (pinned) { if (expanded) void toNewest(); }
    else unload();
  };
  // At the very top (or in a list not tall enough to scroll) there is no scroll to follow: the wheel going up loads older messages
  const onWheel = (e: WheelEvent) => { if (e.deltaY < 0 && list && list.scrollTop <= 1) older(); };
  // Messages or pictures that make the list taller while at the bottom: stay at the bottom
  $effect(() => {
    if (!inner) return;
    const ro = new ResizeObserver(() => { if (pinned) toBottom(); });
    ro.observe(inner);
    return () => ro.disconnect();
  });
  const group = $derived(groups.byId(id));
  // A member who is my friend is shown with the name I gave them and their picture
  const memberOf = (key: string) => group?.members.find(m => m.key === key);
  const nameOf = (key: string, fallback: string) => { const m = memberOf(key); return (m?.friend ? p2p.nameOf(m.friend) : '') || m?.name || fallback || `${key.slice(0, 8)}…`; };
  // Who a mention can mean here: the members (by their own name, and by the name I gave them), and the group's roles
  const selfKey = $derived(group?.members.find(m => m.self)?.key ?? '');
  const mctx = $derived<MentionContext>({
    people: (group?.members ?? []).map(m => ({ key: m.key, names: [m.name, nameOf(m.key, m.name)] })),
    roles: group?.roles
  });
  const pictureOf = (key: string) => { const m = memberOf(key); return m?.self ? offlineAvatar() : m?.friend ? p2p.avatarOf(m.friend) : null; };

  // Another group or chat channel, or another number to show: back at the newest messages. Through a derived value, so that only a real
  // change does it: reading the `id` prop here would also run this on every news about the group (someone online, a call), and pull the chat down
  const view = $derived(`${id}/${channel}/${perLoad}`);
  $effect(() => {
    void view;
    pinned = true;
    tick().then(toBottom);
  });

  const grouped = (i: number) => {
    const a = entries[i - 1], b = entries[i];
    return !!a && a.author === b.author && b.at - a.at < 5 * 60000 && !b.re;
  };
  // A reply shows the message it answers; that message is looked up among those held (it may be gone, or older than what is kept)
  const byId = $derived(new Map(all.map(x => [x.id, x])));
  // The messages this one answers, from the one just above it back to the first of the thread (at most MAX_THREAD); a missing one ends it
  const MAX_THREAD = 6;
  function chain(m: P2pGroupMessage): { msg?: P2pGroupMessage }[] {
    const out: { msg?: P2pGroupMessage }[] = [];
    const seen = new Set<string>([m.id]);
    let cur = m.re;
    while (cur && out.length < MAX_THREAD && !seen.has(cur)) {
      seen.add(cur);
      const q = byId.get(cur);
      out.push({ msg: q });
      cur = q?.re;
    }
    return out.reverse();
  }
  async function vote(pollId: string, picks: number[]) {
    if (!(await p2p.voteGroup(id, pollId, picks))) say(p2p.state.running ? 'The vote could not be sent.' : 'You are offline: go online in Friends to vote.');
  }
  const snippet = (q: P2pGroupMessage) => (q.poll ? `Poll: ${q.text.replace(/\s+/g, ' ').slice(0, 130)}` : q.text && !isStickerText(q.text) ? q.text.replace(/\s+/g, ' ').slice(0, 140) : q.file ? q.file.name : isStickerText(q.text) ? 'Sticker' : 'Picture');
  let flash = $state('');
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  // Clicking the quote goes to the original message, loading older ones first when it is above what is drawn
  async function jump(msgId: string) {
    const at = all.findIndex(x => x.id === msgId);
    if (at < 0 || !list) return;
    const need = all.length - at;
    if (perLoad && need > visible) { visible = need + Math.ceil(perLoad / 2); expanded = true; await tick(); }
    const el = list.querySelector<HTMLElement>(`[data-id="${msgId}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    flash = msgId;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => (flash = ''), 1600);
  }
  // Coming from a mention in the bell: go to that message once this group's messages are here
  $effect(() => {
    const j = groups.jumpTo;
    if (!j || j.group !== id || !all.some(x => x.id === j.msg)) return;
    untrack(async () => {
      await tick(); await tick();
      if (!list || groups.jumpTo !== j) return;
      groups.jumpTo = null;
      await jump(j.msg);
    });
  });
  // Times are the moment of sending in UTC, shown in this computer's own time zone; a new calendar day (here) starts with its date
  const newDay = (i: number) => i === 0 || dayOf(entries[i - 1].at) !== dayOf(entries[i].at);

  // Right-click on a message: Reply and Copy Message for every message; Edit (the others get the new text; the message says it was edited) and Delete (removed for everybody who is
  // online now, and later for the others when histories are compared, while both share history; a deletion tag is kept so that nobody's shared
  // history brings it back)
  let note = $state('');
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  function say(text: string) { note = text; clearTimeout(noteTimer); noteTimer = setTimeout(() => (note = ''), 5000); }
  async function edit(m: P2pGroupMessage, text: string) {
    if (text.trim() === m.text) return;
    if (!(await p2p.editGroupMessage(id, m.id, text))) say(p2p.state.running ? 'The message could not be changed.' : 'You are offline: go online in Friends to edit a message.');
  }
  async function remove(m: P2pGroupMessage) {
    if (await p2p.deleteGroupMessage(id, m.id)) groups.remove(id, m.id);
    else say('The message could not be deleted.');
  }
  // The id of each picture on screen (made from its bytes, see stickerId), worked out when the pointer comes over it, so its menu can say
  // whether it is one of my favourites already
  const picIds = new Map<string, string>();
  function warmPicture(m: P2pGroupMessage) {
    const img = m.img;
    const k = `${id}:${img?.h}`;
    if (!img?.have || picIds.has(k)) return;
    picIds.set(k, '');
    void p2p.groupImage(id, img.h).then(b => (b ? stickerId(b) : '')).then(sid => { if (sid) picIds.set(k, sid); else picIds.delete(k); }, () => picIds.delete(k));
  }
  function messageMenu(e: MouseEvent, m: P2pGroupMessage) {
    // A picture of a person has no menu of its own here (not the picture menu of the app)
    if (!m.mine && (e.target as Element | null)?.closest?.('.avatar')) { e.preventDefault(); return; }
    // A link or another menu of its own has the click
    if (e.defaultPrevented || (e.target as Element | null)?.closest?.('a')) return;
    // Every message can be answered; only my own can be edited or deleted
    const items: MenuItem[] = [{ label: 'Reply', action: () => groups.reply(id, m, m.mine ? 'You' : nameOf(m.author, m.name)) }];
    // A picture (a sticker) or a GIF that was sent can be kept in my own favourites, in the Stickers and GIFs menu of this computer
    if (m.img?.have) {
      const img = m.img;
      // Known once the pointer has been over the picture (warmPicture); a picture that was not hovered first (a long press) says Add
      const sid = picIds.get(`${id}:${img.h}`);
      const kept = !!sid && stickers.isFav(sid);
      items.push({ label: kept ? 'Remove from favourites' : 'Add to favourites', action: () => void (async () => {
        const bytes = await p2p.groupImage(id, img.h);
        if (!bytes) { say('The picture could not be added.'); return; }
        const now = await stickerId(bytes);
        picIds.set(`${id}:${img.h}`, now);
        if (stickers.isFav(now)) { stickers.toggleFav(now); say('Removed from your favourites.'); return; }
        const s = await stickers.addBytes(bytes, img.mime, 'sticker', true).catch(() => null);
        say(s ? 'Added to your favourites.' : 'The picture could not be added.');
      })() });
    } else if (GIF.test(m.text.trim())) {
      const url = m.text.trim();
      const gif = { id: url.split('/').at(-2) ?? url, preview: url, url };
      items.push(gifs.isFav(gif)
        ? { label: 'Remove from favourites', action: () => gifs.toggleFav(gif) }
        : { label: 'Add to favourites', action: () => { gifs.toggleFav(gif); say('Added to your favourites.'); } });
    }
    // A voice message is saved from its menu
    if (m.file?.have && m.file.mime.startsWith('audio/')) { const f = m.file; items.push({ label: 'Save', action: () => void groupFiles.save(id, f) }); }
    // Copy Message: the whole text of the message as it was written (a picture or file alone has no text to copy)
    if (m.text.trim()) items.push({ label: 'Copy Message', action: () => { navigator.clipboard.writeText(m.text).catch(() => say('The message could not be copied.')); } });
    if (m.mine && !m.poll) items.push(
      { label: 'Edit', action: () => (ui.prompt = {
        title: 'Edit message', label: 'The others in the group get the new text', confirm: 'Save', initial: m.text,
        input: 'multiline', maxlength: MAX_GROUP_TEXT, onsubmit: v => { void edit(m, v); }
      }) }
    );
    if (m.mine) items.push(
      { label: 'Delete', danger: true, action: () => (ui.prompt = {
        title: 'Delete message?', label: '', confirm: 'Delete', danger: true, input: 'none',
        text: p2p.state.running
          ? 'It is deleted for everybody in the group who is online now. The others lose it when they next share history with you, if you both have Share history on; until then they keep their copy.'
          : 'You are offline, so it is deleted from this computer only. The others in the group keep their copy.',
        onsubmit: () => { void remove(m); }
      }) }
    );
    menu.show(e, items);
  }

  // Right-click on empty space in the chat (not on a message): Clear chat removes every saved message of this group from this device
  function chatMenu(e: MouseEvent) {
    if ((e.target as Element | null)?.closest?.('.msg, a, button')) return;
    menu.show(e, [{ label: 'Clear chat', danger: true, action: () => (ui.prompt = {
      title: 'Clear chat?', label: '', confirm: 'Clear', danger: true, input: 'none',
      text: 'Every saved message of this group, yours and the others\', is deleted from this device only. The others keep theirs, and nothing you clear is synced back to you, even with Share history on.',
      onsubmit: () => { void clearAll(); }
    }) }]);
  }
  async function clearAll() {
    if (await p2p.clearGroupMessages(id)) groups.clear(id);
    else say('The chat could not be cleared.');
  }

  // Text with its links and mentions: a link is a link, a mention is a tag, everything else stays text (nothing here is HTML)
  const GIF = /^https:\/\/media\.giphy\.com\/media\/[A-Za-z0-9]+\/giphy\.gif$/;
</script>

<div class="wrap" role="log" aria-label="Messages">
  <div class="list" bind:this={list} onscroll={onScroll} onwheel={onWheel} oncontextmenu={chatMenu}>
    <div class="inner" class:top={!entries.length} bind:this={inner}>
    {#if hidden > 0}<button class="older" onclick={older}>Show older messages ({hidden} more)</button>{/if}
    {#if !entries.length}{@render empty()}{/if}
    {#each entries as m, i (m.id)}
      {@const day = newDay(i)}
      {@const same = !day && grouped(i)}
      {#if day}<div class="day" role="separator"><span>{dayLabel(m.at)}</span></div>{/if}
      {@const segs = m.text && !m.poll && !GIF.test(m.text) && !isStickerText(m.text) ? segments(m.text, m.author, mctx) : []}
      {@const called = !m.mine && m.text && !m.poll ? mentionColor(m.text, m.author, mctx, selfKey) : null}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="msg" class:same class:mine={m.mine} class:flash={flash === m.id} class:mention={called !== null} style:--mc={called || undefined} data-id={m.id} oncontextmenu={e => messageMenu(e, m)} onpointerenter={() => warmPicture(m)}>
        <span class="face">{#if !same}<Avatar name={nameOf(m.author, m.name)} size={36} src={m.mine ? offlineAvatar() : pictureOf(m.author)} />{/if}</span>
        <div class="body">
          {#if !same}<div class="meta"><strong>{m.mine ? 'You' : nameOf(m.author, m.name)}</strong><time datetime={new Date(m.at).toISOString()} title={fullTime(m.at)}>{clockOf(m.at)}</time></div>{/if}
          {#if m.re}
            <!-- the whole thread this answers, the oldest message first, each step set in a little further -->
            <div class="thread">
              {#each chain(m) as q, k (k)}
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                <div class="quote" class:gone={!q.msg} style:margin-left="{k * 12}px" onclick={() => q.msg && void jump(q.msg.id)}>
                  {#if q.msg}<strong>{q.msg.mine ? 'You' : nameOf(q.msg.author, q.msg.name)}</strong><span>{snippet(q.msg)}</span>{:else}<span>The original message is not available</span>{/if}
                </div>
              {/each}
            </div>
          {/if}
          {#if m.img}<GroupPicture {id} img={m.img} sticker={isStickerText(m.text)} />{/if}
          {#if m.file}<GroupFile {id} file={m.file} />{/if}
          {#if m.poll}
            <PollCard question={m.text} poll={m.poll} votes={votesOf.get(m.id) ?? []} {selfKey} nameOf={k => nameOf(k, '')} onvote={picks => vote(m.id, picks)} />
          {:else if !m.text || (m.img && isStickerText(m.text))}
            <!-- a picture, a sticker or a file alone -->
          {:else if GIF.test(m.text)}
            <img class="gif" src={m.text} alt="GIF" loading="lazy" referrerpolicy="no-referrer" />
          {:else}
            <p>{#each segs as p, k (k)}{#if p.t === 'link'}<a href={p.s} target="_blank" rel="noopener noreferrer">{p.s}</a>{:else if p.t === 'role'}<span class="mtag role" style:--c={p.color} title={p.role === 'everyone' ? 'Everybody in the group' : 'Everybody with this role'}>{p.s}</span>{:else if p.t === 'person'}<span class="mtag">{p.s}</span>{:else}{p.s}{/if}{/each}{#if m.edited}<span class="edited" title="Edited {fullTime(m.edited)}">(edited)</span>{/if}</p>
          {/if}
          {#if m.edited && (!m.text || isStickerText(m.text))}<p class="edited-only"><span class="edited" title="Edited {fullTime(m.edited)}">(edited)</span></p>{/if}
        </div>
      </div>
    {/each}
    <div class="end"></div>
    </div>
  </div>
  {#if expanded}
    <button class="down" onclick={() => void toNewest()} title="Back to the newest messages" aria-label="Back to the newest messages"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
  {/if}
  {#if note}<p class="note" role="status">{note}</p>{/if}
</div>

<style>
  .wrap { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
  /* An ordinary column with the messages at the bottom; native scroll anchoring keeps what is on screen where it is when messages are added or removed above it */
  .list { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; overflow-anchor: auto; }
  .inner { flex: none; margin-top: auto; padding: 8px 0 12px; }
  .inner.top { margin-top: 0; }
  .end { height: 4px; overflow-anchor: none; }
  .down { position: absolute; right: 18px; bottom: 12px; z-index: 3; width: 36px; height: 36px; display: flex; align-items: center; justify-content: center; border-radius: 50%; color: var(--text); background: var(--bg-2); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop, 0 4px 14px rgb(0 0 0 / 0.4)); }
  .down:hover { background: var(--bg-hover); }
  .older { overflow-anchor: none; display: block; margin: 4px auto 8px; padding: 4px 12px; font-size: 12px; color: var(--text-dim); background: var(--bg-3, transparent); border: 1px solid var(--line); }
  .older:hover { color: var(--text); background: var(--bg-hover); }
  .msg { display: flex; gap: 12px; padding: 4px 16px; }
  .msg.same { padding-top: 0; }
  /* A message that calls me (my name, a role I have, or everyone): a blue tint and a glowing bar on its left edge, as on a server */
  /* The light follows the colour of the role that called me (--mc); called by my name it is the usual blue */
  .msg.mention { --mention: var(--mc, #4aa8ff); background: linear-gradient(90deg, color-mix(in srgb, var(--mention) 14%, transparent), color-mix(in srgb, var(--mention) 4%, transparent)); box-shadow: inset 3px 0 0 var(--mention), inset 14px 0 18px -12px color-mix(in srgb, var(--mention) 55%, transparent); }
  .mtag { color: #5db2ff; font-weight: 600; padding: 0 3px; border-radius: 4px; background: rgb(74 168 255 / 0.16); text-shadow: 0 0 8px rgb(74 168 255 / 0.9), 0 0 16px rgb(74 168 255 / 0.5); box-shadow: 0 0 10px rgb(74 168 255 / 0.35); }
  /* A role is shown in its own colour */
  .mtag.role { color: color-mix(in srgb, var(--c, #5db2ff) 75%, white); background: color-mix(in srgb, var(--c, #5db2ff) 22%, transparent); text-shadow: 0 0 8px color-mix(in srgb, var(--c, #5db2ff) 80%, transparent); box-shadow: 0 0 10px color-mix(in srgb, var(--c, #5db2ff) 35%, transparent); }
  .msg.flash { background: color-mix(in srgb, var(--accent) 22%, transparent); }
  .thread { margin: 2px 0 4px; }
  .quote { display: flex; align-items: baseline; gap: 6px; margin: 0 0 2px; padding: 2px 8px; border-left: 3px solid var(--accent); font-size: 12px; color: var(--text-dim); cursor: pointer; min-width: 0; max-width: 100%; }
  .quote.gone { cursor: default; font-style: italic; }
  .quote strong { flex: none; font-size: 12px; font-weight: 650; color: var(--text); }
  .quote span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .msg:hover { background: var(--bg-hover); }
  .face { flex: none; width: 36px; display: flex; }
  .body { min-width: 0; flex: 1; }
  .meta { display: flex; align-items: baseline; gap: 8px; }
  .meta strong { font-weight: 650; font-size: 14px; }
  .mine .meta strong { color: var(--accent); }
  .day { display: flex; align-items: center; gap: 10px; padding: 10px 16px 4px; color: var(--text-faint); font-size: 11px; }
  .day::before, .day::after { content: ''; flex: 1; height: 1px; background: var(--border, currentColor); opacity: 0.35; }
  time { font-size: 11px; color: var(--text-faint); }
  p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; line-height: 1.4; }
  a { color: var(--accent); }
  .edited { margin-left: 6px; font-size: 11px; color: var(--text-faint); user-select: none; }
  .edited-only { margin: 0; }
  .note { flex: none; margin: 0; padding: 6px 16px; font-size: 12px; color: var(--danger); }
  .gif { display: block; max-width: min(100%, 320px); max-height: 220px; background: var(--bg-0); }
</style>
