<script lang="ts">
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { notifications, type MentionItem } from '../lib/notifications.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import { sessions } from '../lib/session.svelte.ts';
  import { replies } from '../lib/server-reply.svelte.ts';
  import ReleaseNotes from './ReleaseNotes.svelte';

  const n = notifications;
  let gone = $state('');

  // Opening what someone told you: that group, at that message
  function go(m: MentionItem) {
    if (m.server) {
      const at = m.server, s = sessions.list.find(x => x.server?.id === at.id);
      if (!s) { gone = `Connect to the server to see this message (${m.group}).`; return; }
      groups.close();
      sessions.select(at.id);
      s.selectView(at.key as typeof s.view);
      n.readMention(m.id);
      n.open = false;
      // The reply itself when it has an id, otherwise the message it answered
      const log = s.logs[at.key] ?? [];
      replies.jump = (log.find(e => !!at.from && e.msgId === at.from) ?? replies.find(log, at.ref))?.id ?? null;
      return;
    }
    if (!groups.byId(m.groupId)) { gone = `You are no longer in ${m.group}.`; return; }
    n.readMention(m.id);
    n.open = false;
    groups.goTo(m.groupId, m.msgId);
  }

  const when = (at: number) => {
    const d = new Date(at), now = new Date();
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })}, ${time}`;
  };
  const snippet = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 220);

  // The announcements are seen once their tab is open
  $effect(() => { if (n.tab === 'announcements') n.readAnnouncements(); });
</script>

<Modal title="Notifications" width={560} onclose={() => (n.open = false)}>
  <div class="tabs" role="tablist">
    <button role="tab" aria-selected={n.tab === 'mentions'} class:active={n.tab === 'mentions'} onclick={() => { n.tab = 'mentions'; gone = ''; }}>
      Mentions{#if n.unreadMentions}<span class="count">{n.unreadMentions}</span>{/if}
    </button>
    <button role="tab" aria-selected={n.tab === 'announcements'} class:active={n.tab === 'announcements'} onclick={() => { n.tab = 'announcements'; gone = ''; }}>
      Announcements{#if n.unreadAnnouncements}<span class="count">{n.unreadAnnouncements}</span>{/if}
    </button>
  </div>

  {#if n.tab === 'mentions'}
    {#if n.mentions.length}
      <div class="bar">
        <button class="link" disabled={!n.unreadMentions} onclick={() => n.readAllMentions()}>Mark all as read</button>
        <button class="link" onclick={() => n.clearMentions()}>Clear all</button>
      </div>
      {#if gone}<p class="note" role="alert">{gone}</p>{/if}
      <ul class="list">
        {#each n.mentions as m (m.id)}
          <li>
            <button class="item" class:unread={!m.read} onclick={() => go(m)} title="Go to this message">
              <span class="ico"><Icon name="at" size={16} /></span>
              <span class="main">
                <span class="head"><b>{m.from}</b> mentioned you in <b>{m.group}</b><span class="time">{when(m.at)}</span></span>
                <span class="text">{snippet(m.text)}</span>
              </span>
              {#if !m.read}<span class="pip" aria-label="Unread"></span>{/if}
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="empty">Nobody has mentioned you in a group yet. When someone writes your name, a role you have or @everyone, it shows up here.</p>
    {/if}
  {:else}
    {#if n.announcements.length}
      <div class="bar"><button class="link" onclick={() => n.clearAnnouncements()}>Clear all</button></div>
      {#each n.announcements as a (a.id)}
        <article class="ann">
          <header><h3>{a.title}</h3><span class="time">{when(a.at)}</span></header>
          <ReleaseNotes body={a.body} />
        </article>
      {/each}
    {:else}
      <p class="empty">After Libertad updates, what changed in that version is shown here.</p>
    {/if}
  {/if}
</Modal>

<style>
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin: -4px 0 10px; }
  .tabs button { position: relative; display: inline-flex; align-items: center; gap: 6px; padding: 8px 12px; font-size: 14px; font-weight: 600; color: var(--text-dim); background: transparent; border: 0; border-bottom: 2px solid transparent; margin-bottom: -1px; }
  .tabs button:hover { color: var(--text); }
  .tabs button.active { color: var(--text); border-bottom-color: var(--accent); }
  .count { min-width: 18px; padding: 0 5px; font-size: 11px; line-height: 17px; text-align: center; background: var(--danger); color: #fff; }
  .bar { display: flex; justify-content: flex-end; gap: 14px; margin-bottom: 6px; }
  .link { color: var(--link); font-size: 13px; background: transparent; border: 0; padding: 0; }
  .link:disabled { color: var(--text-faint); }
  .note { margin: 0 0 8px; font-size: 13px; color: var(--danger); }
  .list { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); max-height: min(60vh, 520px); overflow-y: auto; }
  .list li { border-bottom: 1px solid var(--line); }
  .item { display: flex; align-items: flex-start; gap: 10px; width: 100%; padding: 10px 8px; text-align: left; background: transparent; border: 0; color: var(--text); }
  .item:hover { background: var(--bg-hover); }
  .item.unread { background: color-mix(in srgb, var(--accent) 10%, transparent); }
  .ico { flex: none; display: flex; align-items: center; justify-content: center; width: 30px; height: 30px; background: var(--bg-3); color: var(--accent); }
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .head { font-size: 13px; color: var(--text-dim); overflow-wrap: anywhere; }
  .head b { color: var(--text); font-weight: 650; }
  .time { margin-left: 8px; font-size: 11px; color: var(--text-faint); white-space: nowrap; }
  .text { font-size: 14px; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .pip { flex: none; width: 9px; height: 9px; margin-top: 6px; background: var(--accent); }
  .empty { margin: 18px 4px; font-size: 14px; color: var(--text-dim); }
  .ann { padding: 4px 0 14px; border-bottom: 1px solid var(--line); margin-bottom: 12px; }
  .ann:last-child { border-bottom: 0; }
  .ann header { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
  .ann h3 { margin: 0; font-size: 16px; font-weight: 700; }
</style>
