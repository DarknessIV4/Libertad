<script lang="ts">
  import Icon from './Icon.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { MAX_GROUP_IMG } from '../core/group-wire.ts';
  import GifPicker from './GifPicker.svelte';
  import { gifs, type Gif } from '../lib/gifs.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import GroupTyping from './GroupTyping.svelte';
  import { TypingSender } from '../core/typing.ts';
  import { TYPING_REFRESH_MS } from '../core/group-wire.ts';

  let { id, placeholder }: { id: string; placeholder: string } = $props();

  let draft = $state('');
  let failed = $state(false);
  let box: HTMLTextAreaElement;
  const running = $derived(p2p.state.running);
  // The message being answered (Reply in a message's menu): what is sent next carries it, then it is cleared
  const replying = $derived(groups.replying[id]);
  const cancel = () => groups.cancelReply(id);
  $effect(() => { if (replying) box?.focus(); });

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
    if (!text) return;
    failed = !(await p2p.sendGroupMessage(id, text, replying?.id));
    if (!failed) { draft = ''; cancel(); if (box) box.style.height = ''; typer?.stop(); }
  }
  // A picture: kept as it is when it is small enough (a GIF stays moving), otherwise made smaller until it is
  let picker: HTMLInputElement;
  let busy = $state(false);
  let gifOpen = $state(false);
  // A GIF goes out as a link; the chat shows it as the picture
  async function sendGif(g: Gif) {
    failed = !(await p2p.sendGroupMessage(id, g.url, replying?.id));
    if (failed) return;
    cancel();
    gifs.used(g);
    gifOpen = false;
    box?.focus();
  }
  async function shrink(file: File): Promise<Uint8Array | null> {
    if (file.size <= MAX_GROUP_IMG && /^image\/(jpeg|png|gif|webp)$/.test(file.type)) return new Uint8Array(await file.arrayBuffer());
    const bmp = await createImageBitmap(file);
    for (const edge of [1280, 1024, 800, 600, 400]) {
      const k = Math.min(1, edge / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
      c.getContext('2d')?.drawImage(bmp, 0, 0, c.width, c.height);
      for (const q of [0.85, 0.7, 0.55]) {
        const blob = await new Promise<Blob | null>(r => c.toBlob(r, 'image/jpeg', q));
        if (blob && blob.size <= MAX_GROUP_IMG) { bmp.close(); return new Uint8Array(await blob.arrayBuffer()); }
      }
    }
    bmp.close();
    return null;
  }
  async function pick() {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file) return;
    busy = true;
    try {
      const bytes = await shrink(file).catch(() => null);
      failed = !bytes || !(await p2p.sendGroupImage(id, bytes, draft.trim(), replying?.id));
      if (!failed) { draft = ''; cancel(); if (box) box.style.height = ''; typer?.stop(); }
    } finally { busy = false; }
  }
  function key(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
    else if (e.key === 'Escape' && replying) { e.preventDefault(); cancel(); }
  }
  function grow() { box.style.height = 'auto'; box.style.height = `${Math.min(160, box.scrollHeight)}px`; wrote(); }
</script>

<!-- The same message box as a server's: a framed field, the buttons inside it -->
<div class="composer">
  {#if gifOpen}<GifPicker onpick={sendGif} onclose={() => (gifOpen = false)} />{/if}
  {#if failed}<p class="problem">Not sent.{running ? '' : ' You are offline: go online in Friends.'}</p>
  {:else if !running}<p class="problem dim">You are offline. Go online in Friends to reach the others.</p>{/if}
  <GroupTyping {id} />
  <form class="frame" onsubmit={send}>
    {#if replying}
      <div class="replying"><span class="to">Replying to <strong>{replying.name}</strong></span><span class="what">{replying.text ? replying.text.replace(/\s+/g, ' ').slice(0, 120) : 'Picture'}</span>
        <button class="icon-btn x" type="button" onclick={cancel} aria-label="Cancel reply" title="Cancel reply (Esc)"><Icon name="x" size={14} /></button></div>
    {/if}
    <div class="box">
      <input bind:this={picker} type="file" accept="image/*" hidden onchange={pick} />
      <button class="icon-btn" type="button" disabled={busy || !running} aria-label="Send a picture" title="Send a picture" onclick={() => picker.click()}><Icon name="paperclip" /></button>
      <textarea bind:this={box} bind:value={draft} rows="1" maxlength="2000" {placeholder} aria-label="Message" oninput={grow} onkeydown={key} onblur={() => typer?.stop()}></textarea>
      <button class="icon-btn gif-btn" type="button" title="GIFs" aria-label="GIFs" aria-expanded={gifOpen} disabled={!running}
        onmousedown={e => e.preventDefault()} onclick={() => (gifOpen = !gifOpen)}><Icon name="gif" /></button>
      <button class="icon-btn send" type="submit" disabled={!draft.trim()} aria-label="Send" title="Send"><Icon name="send" size={18} /></button>
    </div>
  </form>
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
  .send:not(:disabled) { color: var(--accent-hover); }
  .problem { margin: 0 0 6px; padding: 0 4px; font-size: 12px; color: var(--danger); }
  .problem.dim { color: var(--text-dim); }
</style>
