<script lang="ts">
  import { untrack } from 'svelte';
  import Modal from './Modal.svelte';
  import Help from './Help.svelte';
  import { groups } from '../lib/groups.svelte.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { mayDo, canOpenRoles, chatUnder } from '../lib/group-helpers.ts';
  import { EVERYONE, viewRulesKey, viewRules, viewAllRows, wireChannel } from '../core/group-roles.ts';
  import { DENIABLE, MAX_SLOW_S, sameRules, type ChannelDeny, type ChannelRules } from '../core/channel-rules.ts';

  // The settings of one channel (the rules in src/core/channel-rules.ts): who may see it, what may be done in it, the time between messages.
  // Everybody can read them; the owner and those who may edit channels can change them. A chat made for a voice channel has no settings of its
  // own: this window then shows, and changes, the voice channel's.
  // channel: the id the group's rules know the channel by (GroupChannel.id)
  let { gid, channel, onclose }: { gid: string; channel: string; onclose: () => void } = $props();

  const g = $derived(groups.byId(gid));
  const r = $derived(g?.roles);
  $effect(() => { if (!g || !r) onclose(); });

  // The channel whose settings these are
  const key = $derived(viewRulesKey(r, channel));
  const target = $derived([...(r ? viewAllRows(r) : []), ...(r?.channels ?? [])].find(c => c.id === key));
  const followed = $derived(key !== channel);
  // A voice channel with a chat made for it has two tabs: the voice channel (who may see it, which covers its chat too) and the chat (what may be written in it).
  // Without a chat, a voice channel has only the first; a chat channel on its own has one page with both.
  const voice = $derived(target?.kind === 'voice');
  const chat = $derived(voice ? chatUnder(g, wireChannel(key)) : undefined);
  const tabbed = $derived(voice && !!chat);
  // The window opens on the chat when it was opened from the chat
  let tab = $state<'voice' | 'chat'>(untrack(() => (key !== channel ? 'chat' : 'voice')));
  const showAccess = $derived(!tabbed || tab === 'voice');
  const showChat = $derived(!voice || (tabbed && tab === 'chat'));
  const roles = $derived((r?.roles ?? []).filter(x => x.id !== EVERYONE));
  const canEdit = $derived(!!g && !!r?.owner && mayDo(g, 'editChannels'));
  const current = $derived<ChannelRules>(viewRules(r, key));

  const WHAT: Record<ChannelDeny, { name: string; note: string }> = {
    send: { name: 'Send messages', note: 'Off: the channel can be read, and only the owner and those who edit channels write in it.' },
    images: { name: 'Send pictures', note: 'Pictures that are pasted, dropped or picked from the computer.' },
    files: { name: 'Send files', note: 'Any other file that is attached.' },
    links: { name: 'Send links', note: 'Web addresses in a message.' },
    gifs: { name: 'Send GIFs', note: 'From the GIF picker, or a link to a GIF.' },
    mentions: { name: 'Use mentions', note: 'Writing @Name or @Role in a message.' },
    replies: { name: 'Reply to messages', note: 'Answering a message in particular.' }
  };

  // The time between messages is typed: 30, 30s, 5m, 2h, 1d (a number alone is seconds; s seconds, m minutes, h hours, d days; upper case works too; 0 or Off: none; more than 10 days becomes 10d)
  const UNITS: Record<string, number> = { s: 1, sec: 1, secs: 1, second: 1, seconds: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400 };
  // The seconds a text means, or null when it means nothing (or more than a channel allows)
  function parseSlow(text: string): number | null {
    const t = text.trim().toLowerCase();
    if (t === '' || t === 'off' || t === 'none') return 0;
    const m = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/.exec(t);
    if (!m) return null;
    const unit = m[2] === '' ? 1 : UNITS[m[2]];
    if (!unit) return null;
    const secs = Math.round(Number(m[1]) * unit);
    return Math.min(secs, MAX_SLOW_S); // more than the most a channel takes is rounded down to it (10 days)
  }
  // Seconds written the short way: 90 -> 90s, 120 -> 2m, 3600 -> 1h, 86400 -> 1d
  const slowShort = (s: number): string => s === 0 ? '' : s % 86400 === 0 ? `${s / 86400}d` : s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`;

  // What is being changed here, until it is saved
  let priv = $state(untrack(() => current.private));
  let picked = $state<string[]>(untrack(() => [...current.roles]));
  let denied = $state<ChannelDeny[]>(untrack(() => [...current.deny]));
  let slowText = $state(untrack(() => slowShort(current.slow)));
  const parsedSlow = $derived(parseSlow(slowText));
  const slow = $derived(parsedSlow ?? current.slow);
  let busy = $state(false);
  let error = $state('');

  const draft = $derived<ChannelRules>({ private: priv, roles: priv ? picked : [], deny: DENIABLE.filter(d => denied.includes(d)), slow });
  const changed = $derived(!sameRules(draft, current));

  const allowed = (d: ChannelDeny): boolean => !denied.includes(d);
  const flip = (d: ChannelDeny): void => { denied = denied.includes(d) ? denied.filter(x => x !== d) : [...denied, d]; };
  const pick = (id: string): void => { picked = picked.includes(id) ? picked.filter(x => x !== id) : [...picked, id]; };

  async function save(): Promise<void> {
    if (!canEdit || busy || !changed) return;
    busy = true; error = '';
    const err = await p2p.groupRoles(gid, { t: 'channelRules', id: key, private: draft.private, roles: draft.roles, deny: draft.deny, slow: draft.slow });
    busy = false;
    if (err) error = err; else onclose();
  }
</script>

{#if g && r}
  <Modal title="Settings: {target?.name ?? 'channel'}" {onclose} width={520}>
    {#if tabbed}
      <div class="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'voice'} class:on={tab === 'voice'} onclick={() => (tab = 'voice')}>Voice</button>
        <button role="tab" aria-selected={tab === 'chat'} class:on={tab === 'chat'} onclick={() => (tab = 'chat')}>Chat</button>
      </div>
    {/if}
    {#if !canEdit}
      <p class="note">Only the owner and people who may edit channels can change these settings.</p>
    {/if}

    {#if showAccess}
    <h4>Access</h4>
    <div class="line">
      <div class="what">
        <strong>Private channel</strong>
        <span>Only the roles you choose see it. For everyone else it is not in the list at all.{tabbed ? ' This covers the call and its chat.' : ''}</span>
      </div>
      <button class="switch" class:on={priv} role="switch" aria-checked={priv} aria-label="Private channel" disabled={!canEdit} onclick={() => (priv = !priv)}><span></span></button>
    </div>
    {#if priv}
      <div class="roles">
        <span class="lead">Who can see this channel</span>
        {#if roles.length}
          <ul>
            {#each roles as role (role.id)}
              <li>
                <label class="check">
                  <input type="checkbox" checked={picked.includes(role.id)} disabled={!canEdit} onchange={() => pick(role.id)} />
                  <span class="dot" style:background={role.color}></span>
                  <span class="nm">{role.name}</span>
                </label>
              </li>
            {/each}
          </ul>
          {#if !picked.length}<p class="warn">Pick at least one role.</p>{/if}
        {:else}
          <p class="note">There are no roles to choose from yet.{#if canOpenRoles(g)} <button class="link" onclick={() => (ui.groupRoles = gid)}>Make roles</button>{/if}</p>
        {/if}
        <p class="help">The owner and people who may edit channels always see every channel. Someone who holds none of the chosen roles does not see the channel, cannot write in it and is not rung into its call.</p>
      </div>
    {/if}

    {/if}

    {#if showChat}
    <h4>What members can write here</h4>
    <ul class="perms">
      {#each DENIABLE as d (d)}
        <li class="line">
          <div class="what"><strong>{WHAT[d].name}</strong><span>{WHAT[d].note}</span></div>
          <button class="switch" class:on={allowed(d)} role="switch" aria-checked={allowed(d)} aria-label={WHAT[d].name} disabled={!canEdit} onclick={() => flip(d)}><span></span></button>
        </li>
      {/each}
    </ul>

    <h4>Time between messages</h4>
    <div class="line">
      <div class="what"><strong>Slow mode</strong></div>
      <div class="slowbox">
        <input class="slow" type="text" bind:value={slowText} onblur={() => { if (parsedSlow !== null) slowText = slowShort(parsedSlow); }} disabled={!canEdit} placeholder="Off" aria-label="Time between messages" aria-invalid={parsedSlow === null} spellcheck="false" autocomplete="off" />
        <Help label="How to write the time">
          <p>The least time one person waits before writing again in this channel. The owner and those who edit channels are not held to it.</p>
          <p>Write a number and a letter: <strong>s</strong> seconds, <strong>m</strong> minutes, <strong>h</strong> hours, <strong>d</strong> days (<code>30s</code>, <code>5m</code>, <code>2h</code>, <code>1d</code>). Capitals work too. A number alone is seconds. Leave it empty or write <code>0</code> for no limit. The most is 10 days.</p>
        </Help>
      </div>
    </div>
    {#if parsedSlow === null}<p class="err">Write a time like 30s, 5m, 2h or 1d (up to 10 days). A number alone is seconds.</p>{/if}

    {/if}

    {#if error}<p class="err" role="alert">{error}</p>{/if}

    {#snippet footer()}
      <button class="btn" onclick={onclose}>{canEdit ? 'Cancel' : 'Close'}</button>
      {#if canEdit}<button class="btn primary" disabled={!changed || busy || (priv && !picked.length) || parsedSlow === null} onclick={save}>Save</button>{/if}
    {/snippet}
  </Modal>
{/if}

<style>
  h4 { margin: 14px 0 6px; font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-faint); }
  h4:first-of-type { margin-top: 4px; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 12px; }
  .tabs button { background: none; border: 0; border-bottom: 2px solid transparent; padding: 8px 12px; color: var(--text-dim); cursor: pointer; font: inherit; }
  .tabs button.on { color: var(--text); border-bottom-color: var(--accent); }
  .note, .help { margin: 0 0 8px; font-size: 12px; color: var(--text-dim); }
  .warn { margin: 4px 0 0; font-size: 12px; color: var(--danger, #e5484d); }
  .err { margin: 8px 0 0; font-size: 13px; color: var(--danger, #e5484d); }
  .line { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 6px 0; }
  .what { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .what strong { font-size: 14px; font-weight: 600; }
  .what span { font-size: 12px; color: var(--text-dim); }
  .perms { list-style: none; margin: 0; padding: 0; }
  .roles { margin: 2px 0 6px; padding: 8px 10px; border: 1px solid var(--line); display: flex; flex-direction: column; gap: 6px; }
  .roles .lead { font-size: 12px; color: var(--text-dim); }
  .roles ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto; }
  .check { display: flex; align-items: center; gap: 8px; cursor: pointer; }
  .dot { flex: none; width: 12px; height: 12px; border-radius: 50%; }
  .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .link { background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; font: inherit; text-decoration: underline; }
  .slowbox { display: flex; align-items: center; gap: 8px; flex: none; }
  .slow { flex: none; width: 160px; padding: 6px 8px; background: var(--bg-0); color: var(--text); border: 1px solid var(--line-strong); font: inherit; }
  .slow[aria-invalid='true'] { border-color: var(--danger); }
  /* The same switch as the one of the call choice (rounded.css rounds it with the roundness setting) */
  .switch { flex: none; align-self: center; position: relative; width: 40px; height: 22px; padding: 0; border-radius: 11px; background: var(--bg-3); border: 1px solid var(--line-strong); cursor: pointer; }
  .switch span { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--text-dim); transition: transform 120ms; }
  .switch.on { background: var(--accent); border-color: var(--accent); }
  .switch.on span { transform: translateX(18px); background: var(--accent-text, #fff); }
  .switch:disabled { opacity: 0.55; cursor: default; }
  .switch:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
