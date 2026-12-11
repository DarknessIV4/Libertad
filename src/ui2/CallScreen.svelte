<script lang="ts">
  import { untrack } from 'svelte';
  import { soundMenu } from '../lib/sound-menu.ts';
  import Icon from '../ui/Icon.svelte';
  import Avatar from '../ui/Avatar.svelte';
  import CallStage from '../ui/CallStage.svelte';
  import FriendCard from '../ui/FriendCard.svelte';
  import GifPicker from '../ui/GifPicker.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { callMedia } from '../lib/call-media.svelte.ts';
  import { watchTogether } from '../lib/watch-together.svelte.ts';
  import { gifs, type Gif } from '../lib/gifs.svelte.ts';
  import GroupPanel from '../ui/GroupPanel.svelte';
  import { voice } from '../lib/audio/voice.svelte.ts';
  import { summary } from '../lib/group-ui.ts';

  // The friend call on a phone: a screen of its own while a call rings or is on (the floating bar of the desktop app needs a
  // mouse). Screen share, camera, Watch Together and messages work as they do on the desktop, through lib/call-media.svelte.ts.
  // The chevron folds the call into a bar at the top, so the rest of the app can be used during it.
  const call = $derived(p2p.call);
  const who = $derived(call ? p2p.nameOf(call.key) : '');
  const note = $derived(p2p.endNote || p2p.groupEndNote);

  // A group call has the same screen with the people of the call as its body (no share, watch together or messages: those are
  // for a call with one friend)
  const group = $derived(p2p.group);
  const gActive = $derived(group?.state === 'active');
  const gRinging = $derived(group?.role === 'member' && group.state === 'ringing');
  const gJoining = $derived(!!group && !gActive && !gRinging);
  const gWho = $derived(group?.name ?? '');
  const gInviter = $derived(group?.inviter ? p2p.nameOf(group.inviter) : '');
  const gTalking = $derived(!!group && group.members.some(m => m.id !== group.me && voice.groupTalking(m.id)));
  const active = $derived(call?.state === 'active');
  const incoming = $derived(call?.dir === 'in' && call.state === 'ringing');

  // Share, camera and Watch Together are set up once the call is active, and end with it
  const activeKey = $derived(active ? call!.key : '');
  $effect(() => {
    const key = activeKey;
    if (!key) return;
    untrack(() => callMedia.open(key, p2p.nameOf(key)));
    return () => callMedia.close();
  });
  $effect(() => { callMedia.rename(who); });

  const canShare = $derived(callMedia.supported);
  const screenOn = $derived(callMedia.screenOn);
  const cameraOn = $derived(callMedia.cameraOn);
  const watchOn = $derived(callMedia.watchOn);
  const watchInvite = $derived(callMedia.friendHosts && !watchOn);
  const sharingNow = $derived(screenOn || cameraOn);

  // Folded into the top bar; a new call, or the end of it, unfolds the screen again
  let folded = $state(false);
  $effect(() => { if (!active && !gActive) folded = false; });
  let cardOpen = $state(false);
  $effect(() => { if (!active) cardOpen = false; });

  // Messages of the call: gone when it ends
  let chatOpen = $state(false);
  let gifOpen = $state(false);
  let draft = $state('');
  let seen = $state(0);
  let failed = $state(false);
  let logEl = $state<HTMLDivElement>();
  const GIF_LINK = /^https:\/\/media\.giphy\.com\/media\/[A-Za-z0-9]+\/giphy\.gif$/;
  const isGif = (text: string) => GIF_LINK.test(text);
  const messages = $derived(p2p.chat);
  const theirs = $derived(messages.filter(m => !m.mine).length);
  const unread = $derived(chatOpen ? 0 : Math.max(0, theirs - seen));
  $effect(() => { if (chatOpen) seen = theirs; });
  $effect(() => { if (!active) { chatOpen = false; gifOpen = false; draft = ''; seen = 0; failed = false; } });
  $effect(() => {
    void messages.length;
    if (chatOpen && logEl) queueMicrotask(() => { if (logEl) logEl.scrollTop = logEl.scrollHeight; });
  });
  async function send(e: Event) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    failed = !(await p2p.sendChat(text));
    if (!failed) draft = '';
  }
  async function sendGif(g: Gif) {
    failed = !(await p2p.sendChat(g.url));
    if (failed) return;
    gifs.used(g);
    gifOpen = false;
  }

  let seconds = $state(0);
  $effect(() => {
    if (!active && !gActive) { seconds = 0; return; }
    const t0 = Date.now();
    const id = setInterval(() => { seconds = Math.floor((Date.now() - t0) / 1000); }, 1000);
    return () => clearInterval(id);
  });
  const clock = $derived(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);

  // The "call ended" note fades after a few seconds
  let shownNote = $state('');
  $effect(() => {
    if (!note) { shownNote = ''; return; }
    shownNote = note;
    const t = setTimeout(() => { shownNote = ''; }, 4000);
    return () => clearTimeout(t);
  });

  // Where the pictures of the call start: under the header, or under the folded bar
  const stageTop = $derived(folded ? 64 : 76);
</script>

{#if active}<CallStage {who} top={stageTop} />{/if}

{#if cardOpen && call}<FriendCard friendKey={call.key} onclose={() => (cardOpen = false)} />{/if}

{#if group && gRinging}
  <div class="screen ringing ring" role="alertdialog" aria-label="Group call {gWho}">
    <div class="center">
      <div class="pulse"><Avatar name={gWho} size={128} /></div>
      <h1>{gWho}</h1>
      <p>{gInviter ? `${gInviter} invites you to a group call` : 'You are invited to a group call'}</p>
      <p class="small">Joining leaves the servers you are on: the call uses the microphone and speakers.</p>
    </div>
    <div class="actions">
      <button class="big go" aria-label="Join" onclick={() => p2p.acceptGroup()}><Icon name="phone" size={30} /><span>Join</span></button>
      <button class="big end" aria-label="Decline" onclick={() => p2p.declineGroup()}><Icon name="phone-off" size={30} /><span>Decline</span></button>
    </div>
  </div>
{:else if group && gJoining}
  <div class="screen ringing" role="status" aria-label="Joining {gWho}">
    <div class="center"><div class="pulse"><Avatar name={gWho} size={128} /></div><h1>{gWho}</h1><p>Joining…</p></div>
    <div class="actions"><button class="big end" aria-label="Cancel" onclick={() => p2p.leaveGroup()}><Icon name="phone-off" size={30} /><span>Cancel</span></button></div>
  </div>
{:else if group && gActive && folded}
  <div class="fold" role="group" aria-label="Group call {gWho}">
    <button class="unfold" aria-label="Open the group call {gWho}" onclick={() => (folded = false)}>
      <Avatar name={gWho} size={36} speaking={gTalking} />
      <span class="text"><strong>{gWho}</strong><span>{summary(group, clock)}{p2p.muted ? ' · muted' : ''}</span></span>
    </button>
    <button class="round" class:on={p2p.muted} aria-label={p2p.muted ? 'Unmute' : 'Mute'} onclick={() => p2p.setMuted(!p2p.muted)}><Icon name={p2p.muted ? 'mic-off' : 'mic'} size={20} /></button>
    <button class="round end" aria-label="Leave the call" onclick={() => p2p.leaveGroup()}><Icon name="phone-off" size={20} /></button>
  </div>
{:else if group && gActive}
  <div class="screen live" role="group" aria-label="Group call {gWho}">
    <header>
      <button class="icon-btn" aria-label="Fold the call" title="Back to the app" onclick={() => (folded = true)}><Icon name="back" size={22} /></button>
      <div class="title"><strong>{gWho}</strong><span>{summary(group, clock)}</span></div>
      <span class="icon-btn" aria-hidden="true"></span>
    </header>
    <div class="gbody"><GroupPanel screen /></div>
    <div class="controls">
      <button class="round" class:on={p2p.muted} aria-pressed={p2p.muted} aria-label={p2p.muted ? 'Unmute' : 'Mute'} onclick={() => p2p.setMuted(!p2p.muted)}>
        <Icon name={p2p.muted ? 'mic-off' : 'mic'} size={24} /><span>{p2p.muted ? 'Unmute' : 'Mute'}</span>
      </button>
      <button class="round" class:on={p2p.deafened} aria-pressed={p2p.deafened} aria-label={p2p.deafened ? 'Undeafen' : 'Deafen'} onclick={() => p2p.setDeafened(!p2p.deafened)}>
        <Icon name={p2p.deafened ? 'headphones-off' : 'headphones'} size={24} /><span>{p2p.deafened ? 'Undeafen' : 'Deafen'}</span>
      </button>
      <button class="round end" aria-label="Leave the call" onclick={() => p2p.leaveGroup()}><Icon name="phone-off" size={24} /><span>Leave</span></button>
    </div>
  </div>
{:else if call && !active}
  <!-- Ringing: someone calls, or I do -->
  <div class="screen ringing" role="alertdialog" aria-label="Call with {who}" class:ring={incoming}>
    <div class="center">
      <div class="pulse"><Avatar name={who} size={128} src={p2p.avatarOf(call.key)} /></div>
      <h1>{who}</h1>
      <p>{incoming ? 'is calling you…' : 'Calling…'}</p>
      {#if incoming}<p class="small">Answering leaves the servers you are on: the call uses the microphone and speakers.</p>{/if}
    </div>
    <div class="actions">
      {#if incoming}
        <button class="big go" aria-label="Answer" onclick={() => p2p.answer()}><Icon name="phone" size={30} /><span>Answer</span></button>
        <button class="big end" aria-label="Decline" onclick={() => p2p.refuse()}><Icon name="phone-off" size={30} /><span>Decline</span></button>
      {:else}
        <button class="big end" aria-label="Cancel call" onclick={() => p2p.hangUp()}><Icon name="phone-off" size={30} /><span>Cancel</span></button>
      {/if}
    </div>
  </div>
{:else if active && folded}
  <!-- Folded: the rest of the app is usable, the call stays one tap away -->
  <div class="fold" role="group" aria-label="Call with {who}">
    <button class="unfold" aria-label="Open the call with {who}" onclick={() => (folded = false)}>
      <Avatar name={who} size={36} speaking src={p2p.avatarOf(call!.key)} />
      <span class="text"><strong>{who}</strong><span>{clock}{p2p.muted ? ' · muted' : ''}{sharingNow ? ' · sharing' : ''}{watchOn ? ' · watching together' : ''}</span></span>
      {#if unread}<span class="badge">{unread > 9 ? '9+' : unread}</span>{/if}
    </button>
    <button class="round" class:on={p2p.muted} aria-label={p2p.muted ? 'Unmute' : 'Mute'} onclick={() => p2p.setMuted(!p2p.muted)}><Icon name={p2p.muted ? 'mic-off' : 'mic'} size={20} /></button>
    <button class="round end" aria-label="End call" onclick={() => p2p.hangUp()}><Icon name="phone-off" size={20} /></button>
  </div>
{:else if active}
  <div class="screen live" role="group" aria-label="Call with {who}">
    <header>
      <button class="icon-btn" aria-label="Fold the call" title="Back to the app" onclick={() => (folded = true)}><Icon name="back" size={22} /></button>
      <div class="title"><strong>{who}</strong><span>{clock}</span></div>
      <button class="icon-btn" aria-label="Profile of {who}" onclick={() => (cardOpen = true)}><Icon name="user" size={22} /></button>
    </header>

    <div class="center">
      <button class="face" aria-label="Profile of {who}" onclick={() => (cardOpen = true)}>
        <Avatar name={who} size={140} speaking src={p2p.avatarOf(call!.key)} />
      </button>
      <h1>{who}</h1>
      <p>{call!.deafened ? 'has deafened' : call!.muted ? 'is muted' : 'Connected'}</p>
      {#if watchInvite}<button class="btn primary" onclick={() => callMedia.toggle('watch')}>Join the watch together</button>{/if}
    </div>

    <div class="controls">
      <button class="round" class:on={p2p.muted} aria-pressed={p2p.muted} aria-label={p2p.muted ? 'Unmute' : 'Mute'} onclick={() => p2p.setMuted(!p2p.muted)}>
        <Icon name={p2p.muted ? 'mic-off' : 'mic'} size={24} /><span>{p2p.muted ? 'Unmute' : 'Mute'}</span>
      </button>
      <button class="round" class:on={p2p.deafened} aria-pressed={p2p.deafened} aria-label={p2p.deafened ? 'Undeafen' : 'Deafen'} onclick={() => p2p.setDeafened(!p2p.deafened)}>
        <Icon name={p2p.deafened ? 'headphones-off' : 'headphones'} size={24} /><span>{p2p.deafened ? 'Undeafen' : 'Deafen'}</span>
      </button>
      <button class="round" class:live={screenOn} disabled={!screenOn && !canShare} aria-pressed={screenOn}
        aria-label={screenOn ? 'Stop sharing your screen' : 'Share your screen'}
        title={screenOn ? 'Stop sharing your screen (hold or right-click for sound)' : undefined}
        onclick={() => callMedia.toggle('screen')} oncontextmenu={e => soundMenu(e, screenOn)}>
        <Icon name="screen" size={24} /><span>{screenOn ? 'Stop' : 'Screen'}</span>
      </button>
      <button class="round" class:live={cameraOn} disabled={!cameraOn && !canShare} aria-pressed={cameraOn}
        aria-label={cameraOn ? 'Stop sharing your camera' : 'Share your camera'}
        onclick={() => callMedia.toggle('camera')}>
        <Icon name="camera" size={24} /><span>{cameraOn ? 'Stop' : 'Camera'}</span>
      </button>
      <button class="round" class:live={watchOn} class:invite={watchInvite} disabled={!watchOn && !watchInvite && !canShare} aria-pressed={watchOn}
        aria-label={watchOn ? (watchTogether.isHostWithParty ? 'End watch together' : 'Leave watch together') : watchInvite ? 'Join watch together' : 'Start a watch together'}
        onclick={() => callMedia.toggle('watch')}>
        <Icon name="watch" size={24} /><span>{watchOn ? (watchTogether.isHostWithParty ? 'End' : 'Leave') : watchInvite ? 'Join' : 'Watch'}</span>
      </button>
      <button class="round" class:live={chatOpen} aria-pressed={chatOpen} aria-label="Messages" onclick={() => (chatOpen = !chatOpen)}>
        <Icon name="message" size={24} /><span>Chat</span>
        {#if unread}<span class="badge">{unread > 9 ? '9+' : unread}</span>{/if}
      </button>
      <button class="round end" aria-label="End call" onclick={() => p2p.hangUp()}><Icon name="phone-off" size={24} /><span>End</span></button>
    </div>
  </div>

  {#if chatOpen}
    <div class="chat" role="dialog" aria-label="Messages with {who}">
      <div class="chathead">
        <strong>{who}</strong>
        <button class="icon-btn" aria-label="Close messages" onclick={() => { chatOpen = false; gifOpen = false; }}><Icon name="x" size={18} /></button>
      </div>
      <div class="log" bind:this={logEl}>
        {#if !messages.length}<p class="empty">Messages here disappear when the call ends.</p>{/if}
        {#each messages as m, i (i)}
          <div class="msg" class:mine={m.mine}>
            {#if isGif(m.text)}<img class="gif" src={m.text} alt="GIF" loading="lazy" referrerpolicy="no-referrer" />{:else}<span>{m.text}</span>{/if}
          </div>
        {/each}
      </div>
      {#if gifOpen}<GifPicker onpick={sendGif} onclose={() => (gifOpen = false)} />{/if}
      <form onsubmit={send}>
        <button class="icon-btn" type="button" aria-label="GIFs" aria-expanded={gifOpen} onmousedown={e => e.preventDefault()} onclick={() => (gifOpen = !gifOpen)}><Icon name="gif" size={22} /></button>
        <input bind:value={draft} maxlength="2000" placeholder="Message {who}" autocomplete="off" aria-label="Message" />
        <button class="btn primary" type="submit" disabled={!draft.trim()} aria-label="Send"><Icon name="send" size={18} /></button>
      </form>
      {#if failed}<p class="problem">Not sent. The connection to {who} is down.</p>{/if}
    </div>
  {/if}
{:else if shownNote}
  <div class="note" role="status">{shownNote}</div>
{/if}

<style>
  /* Above the app and below the windows that open from it (dialogs start at 100) and the pictures of the call (119): the
     screen is over everything the call is not about */
  .screen { position: fixed; inset: 0; z-index: 90; display: flex; flex-direction: column; background: var(--bg-1); padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom); }
  header { flex: none; display: flex; align-items: center; gap: 8px; padding: 8px 8px 0; min-height: 56px; }
  header .title { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; line-height: 1.25; }
  header .title strong { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  header .title span { font-size: 13px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
  .icon-btn { flex: none; width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; }

  .gbody { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow-y: auto; padding: 0 12px; }
  .center { flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 16px 24px; text-align: center; }
  .center h1 { margin: 8px 0 0; font-size: 26px; overflow-wrap: anywhere; }
  .center p { margin: 0; color: var(--text-dim); }
  .center .small { max-width: 320px; margin-top: 12px; font-size: 13px; color: var(--text-faint); }
  .face { border-radius: 50%; }
  .pulse { border-radius: 50%; }
  .ringing.ring .pulse { animation: pulse 1.2s ease-in-out infinite; }
  @keyframes pulse { 50% { box-shadow: 0 0 0 18px rgb(255 255 255 / 0.06); } }

  .actions { flex: none; display: flex; justify-content: center; gap: 48px; padding: 24px 24px 40px; }
  .big { width: 88px; display: flex; flex-direction: column; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; }
  .big :global(svg) { box-sizing: content-box; padding: 21px; border-radius: 50%; }
  .big.go :global(svg) { background: var(--success); color: #fff; }
  .big.end :global(svg) { background: var(--danger); color: #fff; }

  .controls { flex: none; display: flex; flex-wrap: wrap; justify-content: center; gap: 12px 10px; padding: 12px 12px 20px; background: var(--bg-0); border-top: 1px solid var(--line); }
  .round { position: relative; width: 72px; height: 72px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; border-radius: 16px; background: var(--bg-active); font-size: 12px; font-weight: 600; }
  .round:disabled { opacity: 0.4; }
  .round.on { background: var(--text); color: var(--bg-1); }
  .round.live { background: var(--speaking); color: #000; }
  .round.invite { box-shadow: 0 0 0 2px var(--accent); }
  .round.end { background: var(--danger); color: #fff; }
  .badge { position: absolute; top: 4px; right: 6px; min-width: 18px; padding: 0 5px; line-height: 18px; font-size: 11px; font-weight: 700; text-align: center; background: var(--accent); color: var(--accent-text); border-radius: 9px; }

  .fold { position: fixed; z-index: 121; left: 0; right: 0; top: 0; display: flex; align-items: center; gap: 8px; padding: calc(env(safe-area-inset-top) + 6px) 8px 6px 12px; background: var(--bg-0); border-bottom: 1px solid var(--line-strong); box-shadow: 0 2px 12px rgb(0 0 0 / 0.35); }
  .unfold { position: relative; flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; text-align: left; }
  .unfold .text { min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
  .unfold strong, .unfold .text span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .unfold .text span { font-size: 12px; color: var(--text-dim); }
  .fold .round { width: 44px; height: 44px; border-radius: 50%; }
  .fold .badge { position: static; }

  .chat { position: fixed; z-index: 121; left: 0; right: 0; bottom: 0; height: min(70%, 520px); display: flex; flex-direction: column; background: var(--bg-1); border-top: 1px solid var(--line-strong); box-shadow: 0 -8px 32px rgb(0 0 0 / 0.4); padding-bottom: env(safe-area-inset-bottom); }
  .chathead { flex: none; display: flex; align-items: center; justify-content: space-between; padding: 4px 4px 4px 16px; border-bottom: 1px solid var(--line); }
  .log { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding: 12px; }
  .empty { margin: auto; font-size: 13px; color: var(--text-faint); text-align: center; }
  .msg { max-width: 82%; padding: 8px 12px; align-self: flex-start; background: var(--bg-active); overflow-wrap: anywhere; }
  .msg.mine { align-self: flex-end; background: var(--accent); color: var(--accent-text); }
  .gif { display: block; max-width: 100%; max-height: 200px; }
  .chat form { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px; border-top: 1px solid var(--line); }
  .chat input { flex: 1; min-width: 0; min-height: 44px; font-size: 16px; }
  .chat .btn { min-height: 44px; }
  .problem { margin: 0; padding: 4px 12px 8px; font-size: 12px; color: var(--danger); }

  .note { position: fixed; z-index: 121; left: 50%; transform: translateX(-50%); top: calc(env(safe-area-inset-top) + 12px); padding: 10px 16px; background: var(--bg-0); border: 1px solid var(--line-strong); box-shadow: var(--shadow-pop); font-size: 14px; }
</style>
