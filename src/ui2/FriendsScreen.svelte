<script lang="ts">
  import Icon from '../ui/Icon.svelte';
  import Avatar from '../ui/Avatar.svelte';
  import FriendCard from '../ui/FriendCard.svelte';
  import People from './People.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { session, sessions } from '../lib/session.svelte.ts';
  import { menu } from '../lib/menu.svelte.ts';
  import { ui } from '../lib/ui.svelte.ts';
  import { groupKey, friendLink } from '../core/p2p-wire.ts';

  // Friends: the people you can call with no server (HyperDHT), and, next to them, who is on the server you are on.
  // Same state as the desktop Friends window (lib/p2p.svelte.ts); only the arrangement for a phone differs.
  let { onchat }: { onchat: () => void } = $props();

  type Part = 'friends' | 'server';
  let part = $state<Part>('friends');
  // Inside Friends: the list, your code, or adding someone
  let view = $state<'list' | 'code' | 'add'>('list');

  const s = $derived(p2p.state);
  const self = $derived(s.self);
  const inCall = $derived(!!s.call || !!s.group);

  // Group call: pick online friends, then Start. The first start shows the one-time notice (p2p.startGroup).
  let picking = $state(false);
  let picked = $state<string[]>([]);
  const canPick = (f: { status: string; online: boolean }) => f.status === 'friend' && f.online;
  $effect(() => { if (inCall) { picking = false; picked = []; } });
  // A friend who went offline drops out of the picks; nothing is assigned when nobody did (this runs on every presence change)
  $effect(() => {
    const keep = picked.filter(k => s.friends.some(f => f.key === k && canPick(f)));
    if (keep.length !== picked.length) picked = keep;
  });
  async function startGroup() {
    if (await p2p.startGroup(picked)) { picking = false; picked = []; }
  }
  const serverCount = $derived(session.status === 'connected' ? session.allUsers().length : 0);

  let query = $state('');
  let code = $state('');
  let name = $state('');
  let problem = $state('');
  let copied = $state('');

  const label = (f: { name: string; key: string }) => f.name || `${f.key.slice(0, 8)}…`;
  const sorted = $derived([...s.friends].sort((a, b) => Number(b.online) - Number(a.online) || label(a).localeCompare(label(b))));
  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? sorted.filter(f => label(f).toLowerCase().includes(q)) : sorted;
  });
  const online = $derived(s.friends.filter(f => f.status === 'friend' && f.online).length);

  // The friend's own picture comes over the friend network; one who runs an older version sends none, and the picture is then
  // taken from a server we are both on, found by the certificate hash
  function serverPicture(hash?: string): string | null {
    const h = hash?.toLowerCase();
    if (!h) return null;
    for (const x of sessions.list) {
      if (x.status !== 'connected') continue;
      const user = x.allUsers().find(u => u.hash.toLowerCase() === h);
      if (user) return x.avatar(user.session);
    }
    return null;
  }
  const pictureOf = (key: string, hash?: string): string | null => p2p.avatarOf(key) ?? serverPicture(hash);

  let card = $state<string | null>(null);

  const rename = (key: string, current: string) => (ui.prompt = {
    title: 'Rename friend', label: 'Name', confirm: 'Save', initial: current, onsubmit: v => { p2p.rename(key, v); }
  });
  const remove = (key: string, who: string) => (ui.prompt = {
    title: 'Remove friend', label: '', input: 'none', confirm: 'Remove', danger: true,
    text: `Remove ${who} from your friends? They stay able to ask again.`, onsubmit: () => { p2p.remove(key); }
  });
  function more(e: MouseEvent, f: { key: string; name: string; status: string }) {
    menu.show(e, [
      { header: true, label: label(f) },
      { label: 'Profile', action: () => (card = f.key) },
      { label: 'Rename...', action: () => rename(f.key, f.name) },
      { label: 'Remove', danger: true, action: () => remove(f.key, label(f)) }
    ]);
  }

  async function add(e: Event) {
    e.preventDefault();
    problem = await p2p.add(code, name);
    if (!problem) { code = ''; name = ''; view = 'list'; }
  }
  async function paste() {
    try { code = (await navigator.clipboard.readText()).trim(); } catch { problem = 'Paste is blocked here: long-press the box and paste.'; }
  }
  async function copy(text: string, what: string) {
    try { await navigator.clipboard.writeText(text); copied = what; setTimeout(() => { if (copied === what) copied = ''; }, 1800); } catch { /* clipboard blocked */ }
  }
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  async function share(key: string) {
    try { await navigator.share({ title: 'Add me on Libertad', text: friendLink(key) }); } catch { /* cancelled */ }
  }
</script>

<section class="friends" aria-label="Friends">
  <header>
    <h1>Friends</h1>
    <span class="status"><span class="dot" class:on={s.running}></span>{s.running ? (online ? `${online} online` : 'You are online') : 'You are offline'}</span>
  </header>

  <div class="seg" role="tablist" aria-label="Friends or the server">
    <button role="tab" aria-selected={part === 'friends'} class:on={part === 'friends'} onclick={() => (part = 'friends')}>
      Friends{s.friends.length ? ` (${s.friends.length})` : ''}{#if s.requests.length}<span class="badge">{s.requests.length}</span>{/if}
    </button>
    <button role="tab" aria-selected={part === 'server'} class:on={part === 'server'} onclick={() => (part = 'server')}>
      On server{serverCount ? ` (${serverCount})` : ''}
    </button>
  </div>

  {#if part === 'server'}
    <div class="embed"><People onchat={onchat} embedded /></div>
  {:else if view === 'code'}
    <div class="scroll">
      <button class="btn back" onclick={() => (view = 'list')}><Icon name="back" size={16} />Back</button>
      {#if self}
        <h2>Your friend code</h2>
        <div class="code" title="Send this to a friend so they can add you">{groupKey(self.key)}</div>
        <div class="row">
          <button class="btn" onclick={() => copy(self.key, 'code')}>{copied === 'code' ? 'Copied' : 'Copy code'}</button>
          <button class="btn" onclick={() => copy(friendLink(self.key), 'link')}>{copied === 'link' ? 'Copied' : 'Copy link'}</button>
          {#if canShare}<button class="btn primary" onclick={() => share(self.key)}>Share</button>{/if}
        </div>
        <p class="hint">The same identity gives the same code on any device, so back it up in You &gt; Identities. Whoever holds the code can ask to be your friend; they can do nothing else until you accept.</p>
      {:else}
        <p class="hint">No identity is selected yet, so there is no friend code.</p>
      {/if}
    </div>
  {:else if view === 'add'}
    <div class="scroll">
      <button class="btn back" onclick={() => (view = 'list')}><Icon name="back" size={16} />Back</button>
      <h2>Add a friend</h2>
      <form onsubmit={add}>
        <div class="field">
          <input bind:value={code} placeholder="Their friend code" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Friend code" />
          <button class="btn" type="button" onclick={paste}>Paste</button>
        </div>
        <input bind:value={name} placeholder="Name (optional)" maxlength="64" autocomplete="off" aria-label="Name" />
        <button class="btn primary wide" type="submit" disabled={!code.trim()}><Icon name="plus" size={16} />Send request</button>
      </form>
      {#if problem}<p class="error">{problem}</p>{/if}
      {#if s.running}
        <label class="check"><input type="checkbox" checked={s.acceptRequests} onchange={e => p2p.acceptRequests(e.currentTarget.checked)} /> Let new people send me friend requests</label>
      {/if}
    </div>
  {:else}
    <div class="scroll">
      <div class="online">
        {#if s.running}
          <p>You are online. Friends can see you and call you.</p>
          <button class="btn" title={inCall ? "This also ends the call" : ""} onclick={() => p2p.disable()}>Go offline</button>
        {:else}
          <p>Go online so friends can see you and call you. This keeps Libertad running in the background.</p>
          <button class="btn primary" disabled={p2p.busy || s.starting} onclick={() => p2p.enable()}>{s.starting ? 'Joining…' : 'Go online'}</button>
        {/if}
      </div>
      <label class="check"><input type="checkbox" checked={p2p.startup} onchange={e => p2p.setStartup(e.currentTarget.checked)} /> Go online when the app starts</label>
      {#if s.error}<p class="error">{s.error}</p>{/if}

      <div class="acts">
        <button class="btn" onclick={() => (view = 'add')}><Icon name="plus" size={16} />Add a friend</button>
        <button class="btn" onclick={() => (view = 'code')}>Your code</button>
        <button class="btn" aria-pressed={picking} disabled={inCall || !s.running} onclick={() => { picking = !picking; picked = []; }}><Icon name="users" size={16} />Group call</button>
        <button class="btn" disabled={!s.running} title="A saved group: kept like a server by everyone you call into it" onclick={() => (ui.newGroup = true)}><Icon name="plus" size={16} />New group</button>
      </div>

      {#if s.requests.length}
        <h2>Friend requests ({s.requests.length})</h2>
        {#each s.requests as r (r.key)}
          <div class="person">
            <Avatar name={r.name || '?'} size={44} />
            <div class="who"><strong>{r.name || 'Someone'}</strong><span class="key">{r.key.slice(0, 16)}…</span></div>
            <button class="btn primary" onclick={() => p2p.accept(r.key)}>Accept</button>
            <button class="btn danger" aria-label="Decline and block this code" onclick={() => p2p.decline(r.key)}>Decline</button>
          </div>
        {/each}
      {/if}

      <h2>Your friends</h2>
      {#if s.friends.length > 6}
        <label class="find"><Icon name="search" size={16} /><input type="search" bind:value={query} placeholder="Search friends" aria-label="Search friends" autocomplete="off" spellcheck="false" /></label>
      {/if}
      {#if !s.friends.length}<p class="hint">No friends yet. Add one with their code, and send them yours.</p>{/if}
      {#if s.friends.length && !shown.length}<p class="hint">No friend matches that name.</p>{/if}
      {#if picking}<p class="hint">Pick the friends to call. Friends who are offline cannot be picked.</p>{/if}
      {#each shown as f (f.key)}
        <div class="person">
          {#if picking}<input type="checkbox" class="pick" value={f.key} bind:group={picked} disabled={!canPick(f)} aria-label="Add {label(f)} to the group call" />{/if}
          <button class="hit" aria-label="Open profile of {label(f)}" onclick={() => (card = f.key)}>
            <span class="face"><Avatar name={label(f)} size={44} src={pictureOf(f.key, f.hash)} /><span class="pip" class:on={f.online}></span></span>
            <span class="who">
              <strong>{label(f)}</strong>
              <span>{f.status === 'pending' ? 'Waiting for them to accept' : f.online ? 'Online' : s.running ? 'Offline' : 'Go online to see who is here'}</span>
            </span>
          </button>
          {#if f.status === 'friend' && !picking}
            <button class="round call" disabled={!f.online || inCall} aria-label="Call {label(f)}" title="Call" onclick={() => p2p.callFriend(f.key)}><Icon name="phone" size={20} /></button>
          {/if}
          <button class="icon-btn" aria-label="More for {label(f)}" onclick={e => more(e, f)}><Icon name="more" size={18} /></button>
        </div>
      {/each}
      {#if picking}
        <div class="row">
          <button class="btn" onclick={() => { picking = false; picked = []; }}>Cancel</button>
          <button class="btn primary" disabled={!picked.length || inCall} onclick={startGroup}><Icon name="users" size={16} />Start group call{picked.length ? ` (${picked.length + 1})` : ''}</button>
        </div>
      {/if}
    </div>
  {/if}
</section>

{#if card}<FriendCard friendKey={card} onclose={() => (card = null)} />{/if}

<style>
  .friends { height: 100%; min-height: 0; display: flex; flex-direction: column; background: var(--bg-1); }
  header { flex: none; display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 14px 16px 8px; }
  h1 { margin: 0; font-size: 24px; line-height: 1.2; letter-spacing: -0.01em; }
  .status { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text-dim); white-space: nowrap; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--text-faint); flex: none; }
  .dot.on { background: var(--success); }

  .seg { flex: none; display: flex; margin: 0 16px 8px; border: 1px solid var(--line-strong); background: var(--bg-0); }
  .seg button { flex: 1; min-width: 0; height: 40px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 14px; font-weight: 600; color: var(--text-dim); }
  .seg button.on { color: var(--text); background: var(--bg-active); box-shadow: inset 0 -2px 0 var(--accent); }
  .badge { min-width: 18px; padding: 0 5px; line-height: 18px; font-size: 11px; font-weight: 700; text-align: center; background: var(--accent); color: var(--accent-text); border-radius: 9px; }

  .embed { flex: 1; min-height: 0; }
  .scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 16px 20px; }
  h2 { margin: 18px 0 6px; font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-faint); }
  .back { margin: 4px 0 0; display: inline-flex; align-items: center; gap: 6px; }

  .online { display: flex; align-items: center; gap: 12px; padding: 12px; background: var(--bg-0); border: 1px solid var(--line); }
  .online p { flex: 1; margin: 0; font-size: 14px; color: var(--text-dim); }
  .check { display: flex; align-items: center; gap: 10px; margin-top: 10px; min-height: 36px; font-size: 14px; color: var(--text-dim); text-transform: none; letter-spacing: 0; font-weight: 400; }
  .acts { display: flex; gap: 8px; margin-top: 12px; }
  .acts .btn { flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; }

  .find { display: flex; align-items: center; gap: 8px; margin: 4px 0 8px; padding: 0 12px; height: 44px; background: var(--bg-0); border: 1px solid var(--line-strong); color: var(--text-faint); text-transform: none; letter-spacing: 0; font-weight: 400; }
  .find:focus-within { border-color: var(--accent); }
  .find input { border: 0; background: none; padding: 0; height: 100%; font-size: 15px; box-shadow: none; }

  .person { display: flex; align-items: center; gap: 8px; min-height: 64px; }
  .person + .person { border-top: 1px solid var(--line); }
  .hit { flex: 1; min-width: 0; align-self: stretch; display: flex; align-items: center; gap: 12px; text-align: left; }
  .who { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.3; }
  .who strong, .who span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .who span { font-size: 13px; color: var(--text-dim); }
  .who .key { font-family: var(--mono); font-size: 12px; color: var(--text-faint); }
  .face { position: relative; flex: none; display: inline-flex; }
  .pip { position: absolute; right: -2px; bottom: -2px; width: 12px; height: 12px; border-radius: 50%; background: var(--text-faint); border: 2px solid var(--bg-1); }
  .pip.on { background: var(--success); }
  .round { flex: none; width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; }
  .round.call { background: var(--success); color: #fff; }
  .round.call:disabled { background: var(--bg-active); color: var(--text-faint); opacity: 1; }
  .icon-btn { flex: none; width: 44px; height: 44px; }

  .code { margin-top: 8px; font-family: var(--mono); font-size: 14px; line-height: 1.7; padding: 12px; background: var(--bg-0); border: 1px solid var(--line); word-break: break-all; user-select: all; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .pick { flex: none; width: 22px; height: 22px; }
  .row .btn { min-height: 44px; }
  .hint { margin: 10px 0 0; font-size: 13px; color: var(--text-dim); }
  .error { margin: 10px 0 0; font-size: 13px; color: var(--danger); }
  form { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
  form input { min-height: 44px; font-size: 16px; }
  .field { display: flex; gap: 8px; }
  .field input { flex: 1; min-width: 0; }
  .wide { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 48px; }
</style>
