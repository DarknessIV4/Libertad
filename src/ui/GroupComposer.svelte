<script lang="ts">
  import Icon from './Icon.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
    import GifPicker from './GifPicker.svelte';
  import { gifs, type Gif } from '../lib/gifs.svelte.ts';
  import { stickers, STICKER_TAG, isStickerText, type Sticker } from '../lib/stickers.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import { sounds } from '../lib/audio/sounds.svelte.ts';
  import { groupFiles } from '../lib/group-files.svelte.ts';
  import { formatBytes } from '../lib/html.ts';
  import GroupTyping from './GroupTyping.svelte';
  import AttachMenu from './AttachMenu.svelte';
  import PollDialog from './PollDialog.svelte';
  import CameraCapture from './CameraCapture.svelte';
  import VoiceRecorder from './VoiceRecorder.svelte';
  import { desktop } from '../lib/native.ts';
  import { TypingSender } from '../core/typing.ts';
  import { TYPING_REFRESH_MS } from '../core/group-wire.ts';
  import { mentionOptions, deniedMentions, type MentionContext, type MentionOption } from '../lib/group-mentions.ts';
  import { channelKey, viewRefusal, viewRules, viewManages } from '../core/group-roles.ts';
  import { refusalText, waitLeft, type Refusal } from '../core/channel-rules.ts';

  let { id, placeholder }: { id: string; placeholder: string } = $props();

  let draft = $state('');
  let failed = $state(false);
  let box: HTMLTextAreaElement;
  const running = $derived(p2p.state.running);
  // The message being answered (Reply in a message's menu): what is sent next carries it, then it is cleared
  const replying = $derived(groups.replying[id]);
  const cancel = () => groups.cancelReply(id);
  $effect(() => { if (replying) box?.focus(); });

  // Mentions: while the word before the cursor starts with "@", a list of what it can become, for me (everyone, the roles I may call, the members)
  const group = $derived(groups.byId(id));
  const selfKey = $derived(group?.members.find(m => m.self)?.key ?? '');
  // The rules of the channel I write in (src/core/channel-rules.ts)
  const wire = $derived(groups.textChannel(id));
  const rules = $derived(viewRules(group?.roles, channelKey(wire, 'text')));
  const manager = $derived(viewManages(group?.roles, selfKey));
  const mctx = $derived<MentionContext>({
    people: (group?.members ?? []).map(m => ({ key: m.key, names: [m.name, (m.friend ? p2p.nameOf(m.friend) : '') || m.name] })),
    roles: group?.roles
  });
  let mentionQ = $state<string | null>(null);
  let picked = $state(0);
  let dismissed = $state(false);
  const options = $derived<MentionOption[]>(mentionQ === null ? [] : mentionOptions(mentionQ, selfKey, mctx));
  const mentionOpen = $derived(running && !dismissed && mentionQ !== null && options.length > 0 && (manager || !rules.deny.includes('mentions')));
  // Roles written in the box that I am not allowed to call: they will be plain text, and nobody is called
  const denied = $derived(deniedMentions(draft, selfKey, mctx));
  // The "@word" that ends at the cursor
  function atCursor(): { query: string; start: number; end: number } | null {
    if (!box) return null;
    const end = box.selectionStart ?? draft.length;
    const m = /(^|\s)@([^\s@]*)$/.exec(draft.slice(0, end));
    return m ? { query: m[2], start: end - m[2].length - 1, end } : null;
  }
  function look() {
    const at = atCursor();
    const next = at ? at.query : null;
    if (next !== mentionQ) picked = 0;
    if (next === null) dismissed = false;
    mentionQ = next;
  }
  function complete(o: MentionOption) {
    const at = atCursor();
    if (!at) return;
    const text = `@${o.insert} `;
    draft = draft.slice(0, at.start) + text + draft.slice(at.end);
    mentionQ = null; picked = 0;
    const pos = at.start + text.length;
    queueMicrotask(() => { box?.focus(); box?.setSelectionRange(pos, pos); grow(); });
  }

  // The rules of the channel I write in (src/core/channel-rules.ts): the box says what is refused before anything is sent, and the group refuses it again
  // When I last wrote in this channel (slow mode counts from it), and the time now while a wait is on
  const lastMine = $derived((groups.logs[id] ?? []).reduce<number | null>((t, m) => (m.mine && !m.vote && (m.ch ?? '') === wire && (t === null || m.at > t) ? m.at : t), null));
  let now = $state(Date.now());
  const wait = $derived(manager ? 0 : waitLeft(rules.slow, lastMine, now));
  $effect(() => {
    if (!wait) return;
    const t = setInterval(() => { now = Date.now(); }, 250);
    return () => clearInterval(t);
  });
  // The verdict on a message that would go out now (what it holds: the words, a picture or a file, the message it answers)
  const refusal = (extra: { img?: { mime: string }; file?: object } = {}, text = draft.trim()): Refusal | null =>
    viewRefusal(group?.roles, selfKey, { at: Date.now(), ch: wire, text, ...(replying && { re: replying.id }), ...extra }, { prevAt: lastMine });
  // Can I write here at all, may I attach, may I use the GIF picker (the buttons and the box follow)
  const gate = $derived(refusal({}, ''));
  const mayWrite = $derived(gate === null || gate === 'slow');
  const mayAttach = $derived(manager || !rules.deny.includes('send') && !(rules.deny.includes('images') && rules.deny.includes('files') && rules.deny.includes('gifs')));
  const mayGif = $derived(manager || (mayWrite && !rules.deny.includes('gifs')));
  // What is wrong with the message in the box (or why the box is shut), for the line above it
  const why = $derived.by(() => {
    if (!group?.roles?.owner) return '';
    const v = draft.trim() ? refusal() : gate;
    if (!v) return '';
    if (v === 'slow') return `Slow mode: wait ${Math.max(1, Math.ceil(wait / 1000))} s before writing again.`;
    return refusalText(v, rules);
  });
  const shut = $derived(!mayWrite && gate !== null);

  let typer: TypingSender | null = null;
  // The others are told while I write: when I start, again every few seconds while I go on, and when I stop (box emptied, message sent, box left,
  // another group opened, window closed). The ones who miss the last word drop it by themselves after a few seconds.
  $effect(() => {
    const gid = id;
    const sender = new TypingSender(on => p2p.groupTyping(gid, on), Date.now, TYPING_REFRESH_MS);
    typer = sender;
    return () => { sender.stop(); if (typer === sender) typer = null; };
  });
  const wrote = () => typer?.input(!!box && box.value.trim().length > 0 && running);

  async function send(e?: Event) {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || refusal()) return;
    problem = '';
    failed = !(await p2p.sendGroupMessage(id, text, replying?.id));
    if (!failed) { draft = ''; cancel(); if (box) box.style.height = ''; typer?.stop(); }
  }
  // A picture: kept as it is when it is small enough (a GIF stays moving), otherwise made smaller until it is
  let picker: HTMLInputElement;
  let busy = $state(false);
  let gifOpen = $state(false);
  // A GIF goes out as a link; the chat shows it as the picture
  async function sendGif(g: Gif) {
    if (refusal({}, g.url)) { gifOpen = false; return; }
    failed = !(await p2p.sendGroupMessage(id, g.url, replying?.id));
    if (failed) return;
    cancel();
    gifs.used(g);
    gifOpen = false;
    box?.focus();
  }
  // A sticker goes out as a picture
  async function sendSticker(st: Sticker) {
    let file: File;
    try { file = await stickers.file(st.id); } catch { failed = true; problem = 'This sticker is gone.'; gifOpen = false; return; }
    gifOpen = false;
    await sendFiles([file], STICKER_TAG);
    if (!failed) stickers.used(st.id);
    box?.focus();
  }
  // Files of any kind, from the picker, a paste or a drop (see GroupDrop): the words in the box go with the first one
  const sending = $derived(groupFiles.sending[id] ?? []);
  // `tag`: what goes as the text of the message instead of the words in the box (a sticker, see STICKER_TAG; the words stay in the box)
  async function sendFiles(list: File[], tag?: string) {
    if (!list.length || !running) { failed = list.length > 0; return; }
    // Each one is a picture, a GIF or a file as far as the channel is concerned
    for (const f of list) {
      const v = refusal(/^image\//i.test(f.type) ? { img: { mime: f.type } } : { file: {} });
      if (v) { failed = true; problem = refusalText(v, rules); return; }
    }
    busy = true;
    try {
      const r = await groupFiles.send(id, list, tag ?? draft.trim(), replying?.id);
      failed = r.failed.length > 0;
      problem = r.failed.length ? `Not sent: ${r.failed.join(', ')}.` : '';
      if (r.sent) { void sounds.play('groupMessageSent'); if (tag === undefined) { draft = ''; if (box) box.style.height = ''; typer?.stop(); } cancel(); }
    } finally { busy = false; }
  }
  // The paperclip opens a menu: Files (the file picker), Camera (a picture taken now), Poll (a question with answers to vote on)
  let attachOpen = $state(false);
  let clipBtn = $state<HTMLButtonElement>();
  let pollOpen = $state(false);
  let cameraOpen = $state(false);
  // On a phone the camera is the system's own camera app (the page asks for a picture and gets the one taken); on a computer it is the window of CameraCapture
  let shoot: HTMLInputElement;
  const mayPoll = $derived(running && mayWrite);
  function openCamera() {
    if (desktop) cameraOpen = true; else shoot.click();
  }
  async function takePhoto() {
    const list = [...(shoot.files ?? [])];
    shoot.value = '';
    await sendFiles(list);
  }
  async function sendPoll(p: { question: string; opts: string[]; multi: boolean; hide: boolean; end?: number }): Promise<boolean> {
    // A poll is a message of the channel: its question is what the channel's rules look at
    const v = refusal({}, p.question);
    if (v) { failed = true; problem = refusalText(v, rules); return false; }
    const ok = await p2p.sendGroupPoll(id, p.question, p.opts, p.multi, p.hide, p.end);
    if (ok) { failed = false; problem = ''; }
    return ok;
  }
  let problem = $state('');
  // The microphone: a voice message is recorded in place of the box, then goes out as a file
  let recording = $state(false);
  const mayVoice = $derived(running && !busy && mayWrite && mayAttach);
  function record() { failed = false; problem = ''; recording = true; typer?.stop(); }
  async function sendVoice(f: File) {
    recording = false;
    await sendFiles([f]);
  }
  function voiceProblem(why: string) { failed = true; problem = why; }
  async function pick() {
    const list = [...(picker.files ?? [])];
    picker.value = '';
    await sendFiles(list);
  }
  // A picture or a file pasted (a screenshot, or a file copied in a file manager) is sent; pasted text goes in the box as usual
  function paste(e: ClipboardEvent) {
    const list = [...(e.clipboardData?.files ?? [])];
    if (!list.length) return;
    e.preventDefault();
    void sendFiles(list);
  }
  // Called by the drop area around the chat
  export function dropped(list: File[]) { void sendFiles(list); }
  function key(e: KeyboardEvent) {
    if (mentionOpen && !e.isComposing) {
      if (e.key === 'ArrowDown') { e.preventDefault(); picked = (picked + 1) % options.length; return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); picked = (picked - 1 + options.length) % options.length; return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); complete(options[Math.min(picked, options.length - 1)]); return; }
      if (e.key === 'Escape') { e.preventDefault(); dismissed = true; return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
    else if (e.key === 'Escape' && replying) { e.preventDefault(); cancel(); }
  }
  function grow() { box.style.height = 'auto'; box.style.height = `${Math.min(160, box.scrollHeight)}px`; wrote(); look(); }
</script>

<!-- The same message box as a server's: a framed field, the buttons inside it -->
<div class="composer">
  {#if gifOpen}<GifPicker onpick={sendGif} onsticker={sendSticker} onclose={() => (gifOpen = false)} />{/if}
  {#if mentionOpen}
    <ul class="mentions" role="listbox" aria-label="Mention someone">
      <li class="mgroup" role="presentation">Mention</li>
      {#each options as o, i (o.kind + o.insert)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li role="option" aria-selected={i === picked} class="mopt" class:on={i === picked}
          onmousedown={e => e.preventDefault()} onmouseenter={() => (picked = i)} onclick={() => complete(o)}>
          {#if o.color}<span class="dot" style:background={o.color}></span>{/if}
          <span class="mname">@{o.insert}</span>
          {#if o.sub}<span class="msub">{o.sub}</span>{/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if denied.length}<p class="problem dim" role="status">You can not mention {denied.join(', ')}: it is sent as plain text and calls nobody.</p>{/if}
  {#each sending as s, i (i)}<p class="problem dim" role="status">Sending {s.name}: {formatBytes(s.sent)} of {formatBytes(s.total)}</p>{/each}
  {#if why}<p class="problem" role="status">{why}</p>{/if}
  {#if failed}<p class="problem">{problem || 'Not sent.'}{running ? '' : ' You are offline: go online in Friends.'}</p>
  {:else if !running}<p class="problem dim">You are offline. Go online in Friends to reach the others.</p>{/if}
  <GroupTyping {id} />
  <form class="frame" onsubmit={send}>
    {#if replying}
      <div class="replying"><span class="to">Replying to <strong>{replying.name}</strong></span><span class="what">{replying.text && !isStickerText(replying.text) ? replying.text.replace(/\s+/g, ' ').slice(0, 120) : isStickerText(replying.text) ? 'Sticker' : 'Attachment'}</span>
        <button class="icon-btn x" type="button" onclick={cancel} aria-label="Cancel reply" title="Cancel reply (Esc)"><Icon name="x" size={14} /></button></div>
    {/if}
    <div class="box">
      {#if recording}
        <VoiceRecorder onsend={f => void sendVoice(f)} oncancel={() => { recording = false; queueMicrotask(() => box?.focus()); }} onerror={voiceProblem} />
      {:else}
      <input bind:this={picker} type="file" multiple hidden onchange={pick} />
      <input bind:this={shoot} type="file" accept="image/*" capture="environment" hidden onchange={takePhoto} />
      <div class="clipwrap">
        <button bind:this={clipBtn} class="icon-btn clip" type="button" disabled={busy || !running || (!mayAttach && !mayPoll)} aria-label="Attach" title="Attach" aria-haspopup="menu" aria-expanded={attachOpen} onclick={() => (attachOpen = !attachOpen)}><Icon name="paperclip" /></button>
      </div>
      <button class="icon-btn gif-btn" type="button" title="Stickers and GIFs" aria-label="Stickers and GIFs" aria-expanded={gifOpen} disabled={!running || !mayGif}
        onmousedown={e => e.preventDefault()} onclick={() => (gifOpen = !gifOpen)}><Icon name="sticker" /></button>
      <textarea bind:this={box} bind:value={draft} rows="1" maxlength="2000" placeholder={shut ? 'You can not write in this channel' : placeholder} disabled={shut} aria-label="Message" oninput={grow} onpaste={paste} onkeydown={key} onkeyup={look} onclick={look} onblur={() => { typer?.stop(); mentionQ = null; }}></textarea>
      <button class="icon-btn mic-btn" type="button" title="Record a voice message" aria-label="Record a voice message" disabled={!mayVoice}
        onmousedown={e => e.preventDefault()} onclick={record}><Icon name="mic" /></button>
      <button class="icon-btn send" type="submit" disabled={!draft.trim() || !!why} aria-label="Send" title="Send"><Icon name="send" size={18} /></button>
      {/if}
    </div>
  </form>
  <!-- Outside the frame: the frame blurs what is behind it, and a blur inside a blur shows nothing -->
  {#if attachOpen && clipBtn}
    <AttachMenu anchor={clipBtn} files={mayAttach} camera={mayAttach} poll={mayPoll} onfiles={() => picker.click()} oncamera={openCamera} onpoll={() => (pollOpen = true)} onclose={() => (attachOpen = false)} />
  {/if}
  {#if pollOpen}<PollDialog onsend={sendPoll} onclose={() => (pollOpen = false)} />{/if}
  {#if cameraOpen}<CameraCapture onsend={f => void sendFiles([f])} onclose={() => (cameraOpen = false)} />{/if}
</div>

<style>
  /* A framed field set in from the edges; grows for longer messages (the same as the server's message box) */
  .composer { position: relative; flex: none; display: flex; flex-direction: column; justify-content: flex-end; padding: 0 16px 16px; }
  .frame { display: flex; flex-direction: column; background-color: color-mix(in srgb, var(--bg-3) var(--panel-solid, 100%), transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0)), rgb(0 0 0 / var(--panel-shade, 0))); backdrop-filter: blur(var(--panel-blur, 0px)); border: 1px solid var(--line-strong); transition: border-color 120ms var(--ease); }
  .frame:focus-within { border-color: color-mix(in srgb, var(--accent) 55%, var(--line-strong)); }
  .box { min-height: 46px; display: flex; align-items: center; gap: 2px; padding: 0 6px; }
  /* The text field has no frame of its own: the frame around the whole box is the field */
  textarea, textarea:hover:not(:disabled):not(:focus), textarea:focus, textarea:focus-visible { outline: none; flex: 1; min-width: 0; resize: none; max-height: 160px; padding: 12px 6px; background: transparent; border: 0; box-shadow: none; line-height: 1.4; font: inherit; font-size: var(--fs-chat, inherit); }
  .replying { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 12px; font-size: 12px; color: var(--text-dim); border-bottom: 1px solid var(--line); border-left: 3px solid var(--accent); min-width: 0; }
  .replying .to { flex: none; }
  .replying strong { color: var(--text); font-weight: 650; }
  .replying .what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mentions { position: absolute; left: 16px; right: 16px; bottom: calc(100% + 4px); z-index: 30; margin: 0; padding: 4px 0; list-style: none; max-height: min(340px, 50vh); overflow-y: auto; background: var(--bg-2); border: 1px solid var(--line-strong); box-shadow: 0 -8px 24px rgb(0 0 0 / 0.35); }
  .mgroup { padding: 6px 12px 2px; font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-faint); }
  .mopt { display: flex; align-items: center; gap: 8px; padding: 5px 12px; cursor: pointer; }
  .mopt.on { background: var(--bg-active); }
  .mopt .dot { flex: none; width: 10px; height: 10px; border-radius: 50%; }
  .mname { font-size: 13px; font-weight: 650; color: var(--text); overflow-wrap: anywhere; }
  .msub { font-size: 12px; color: var(--text-dim); }
  .clipwrap { position: relative; flex: none; display: flex; }
  .send:not(:disabled) { color: var(--accent-hover); }
  .problem { margin: 0 0 6px; padding: 0 4px; font-size: 12px; color: var(--danger); }
  .problem.dim { color: var(--text-dim); }
  /* The attach menu opens above the box, so the frame must not clip it (rounded mode sets overflow: hidden) */
  :global(:root[data-rounded]) .composer .frame { overflow: visible; }
  :global(:root[data-rounded]) .replying { border-radius: var(--r-pill-lg) var(--r-pill-lg) 0 0; }
</style>
