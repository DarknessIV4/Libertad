<script lang="ts">
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { MAX_POLL_OPTS, MAX_POLL_OPT, MAX_POLL_SPAN, MIN_POLL_OPTS } from '../core/group-wire.ts';

  // Makes a poll for a saved group's or a server's chat: the question, the answers (one more row appears as the last one is filled), and three switches
  // hideNote: what hiding names does not hide, which differs between the two chats
  let { onsend, onclose, failure = 'The poll could not be sent. Are you online?', hideNote = "Names are not shown in the chat. Every member's app still holds the signed votes, so this hides names on screen only." }: {
    failure?: string;
    hideNote?: string;
    onsend: (poll: { question: string; opts: string[]; multi: boolean; hide: boolean; end?: number }) => Promise<boolean>;
    onclose: () => void;
  } = $props();

  const MAX_QUESTION = 300;
  let question = $state('');
  let opts = $state<string[]>(['', '']);
  let multi = $state(true);
  let hide = $state(false);
  let timed = $state(false);
  // The end time is written as a date and a time on this computer's clock (what a datetime-local field holds)
  const local = (at: number): string => {
    const d = new Date(at - new Date(at).getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  };
  let until = $state(local(Date.now() + 86400000));
  let busy = $state(false);
  let error = $state('');

  const answers = $derived(opts.map(o => o.replace(/\s+/g, ' ').trim()).filter(Boolean));
  const endAt = $derived(timed ? new Date(until).getTime() : 0);
  const endBad = $derived(timed && (!Number.isFinite(endAt) || endAt <= Date.now() || endAt > Date.now() + MAX_POLL_SPAN));
  const ready = $derived(!!question.trim() && answers.length >= MIN_POLL_OPTS && !endBad && !busy);
  // A row filled at the bottom brings the next one (up to the most a poll takes); emptied rows go, but two stay
  function typed(i: number) {
    if (i === opts.length - 1 && opts[i].trim() && opts.length < MAX_POLL_OPTS) opts.push('');
  }
  function drop(i: number) {
    if (opts.length <= MIN_POLL_OPTS) { opts[i] = ''; return; }
    opts.splice(i, 1);
    if (opts[opts.length - 1].trim() && opts.length < MAX_POLL_OPTS) opts.push('');
  }
  // Moving an answer by its handle (drag) or by the arrow keys on it
  let from = $state(-1);
  let over = $state(-1);
  function move(a: number, b: number) {
    if (a === b || a < 0 || b < 0 || a >= opts.length || b >= opts.length) return;
    const [x] = opts.splice(a, 1);
    opts.splice(b, 0, x);
  }

  async function send() {
    if (!ready) return;
    busy = true; error = '';
    try {
      const ok = await onsend({ question: question.trim(), opts: answers, multi, hide, ...(timed ? { end: endAt } : {}) });
      if (ok) onclose(); else error = failure;
    } finally { busy = false; }
  }
</script>

<Modal title="Create poll" {onclose} width={440}>
  <div class="form">
    <h3>Question</h3>
    <input class="line" type="text" bind:value={question} maxlength={MAX_QUESTION} placeholder="Ask question" aria-label="Question"
      onkeydown={e => { if (e.key === 'Enter') { e.preventDefault(); void send(); } }} />

    <h3>Options</h3>
    <ul class="opts">
      {#each opts as _o, i (i)}
        <!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role -->
        <li class:over={over === i && from !== i} ondragover={e => { if (from >= 0) { e.preventDefault(); over = i; } }} ondrop={e => { e.preventDefault(); move(from, i); from = -1; over = -1; }}>
          <input class="line" type="text" bind:value={opts[i]} maxlength={MAX_POLL_OPT} placeholder="Add text" aria-label="Option {i + 1}" oninput={() => typed(i)} />
          {#if opts[i].trim() || opts.length > MIN_POLL_OPTS}
            <button class="icon-btn small" type="button" title="Remove" aria-label="Remove option {i + 1}" onclick={() => drop(i)}><Icon name="x" size={14} /></button>
          {/if}
          <button class="icon-btn small handle" type="button" draggable="true" title="Drag to move (or use the up and down arrows)" aria-label="Move option {i + 1}"
            ondragstart={e => { from = i; e.dataTransfer?.setData('text/plain', String(i)); if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'; }}
            ondragend={() => { from = -1; over = -1; }}
            onkeydown={e => { if (e.key === 'ArrowUp') { e.preventDefault(); move(i, i - 1); } else if (e.key === 'ArrowDown') { e.preventDefault(); move(i, i + 1); } }}>
            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9h14M5 15h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
          </button>
        </li>
      {/each}
    </ul>

    <label class="row"><span>Allow multiple answers</span><span class="sw"><input type="checkbox" role="switch" bind:checked={multi} /><span class="track" aria-hidden="true"></span></span></label>
    <label class="row"><span>Hide voter names</span><span class="sw"><input type="checkbox" role="switch" bind:checked={hide} /><span class="track" aria-hidden="true"></span></span></label>
    <label class="row"><span>Set end time</span><span class="sw"><input type="checkbox" role="switch" bind:checked={timed} /><span class="track" aria-hidden="true"></span></span></label>
    {#if timed}
      <input class="when" type="datetime-local" bind:value={until} min={local(Date.now())} aria-label="End time" />
    {/if}
    {#if hide}<p class="note">{hideNote}</p>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn primary" disabled={!ready} onclick={() => void send()}><Icon name="send" size={16} /> Send poll</button>
  {/snippet}
</Modal>

<style>
  .form { display: flex; flex-direction: column; gap: 4px; }
  h3 { margin: 14px 0 2px; font-size: 15px; font-weight: 650; }
  h3:first-child { margin-top: 4px; }
  .line { flex: 1; min-width: 0; padding: 10px 2px; background: transparent; border: 0; border-bottom: 2px solid var(--line-strong); border-radius: 0; box-shadow: none; outline: none; font: inherit; }
  .line:focus, .line:focus-visible, .line:hover:not(:disabled):not(:focus) { border-bottom-color: var(--accent); box-shadow: none; outline: none; background: transparent; }
  .opts { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
  .opts li { display: flex; align-items: center; gap: 2px; border-top: 2px solid transparent; }
  .opts li.over { border-top-color: var(--accent); }
  .handle { cursor: grab; color: var(--text-dim); }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0 2px; cursor: pointer; }
  /* A switch, drawn the same way as the ones of the quick settings: the real checkbox lies invisible over the track (the app styles its own checkboxes, so it
     is left alone here); the track and the knob take their corners from the Rounded edges setting. The app squares every corner with !important (app.css). */
  .sw { --tr: 0px; --kr: 0px; position: relative; flex: none; width: 36px; height: 20px; }
  :global(:root[data-rounded]) .sw { --tr: calc(var(--round, 0) * 10px); --kr: max(1px, calc(var(--round, 0) * 10px - 2px)); }
  .sw input { position: absolute !important; inset: 0; width: 100% !important; height: 100% !important; margin: 0 !important; opacity: 0; cursor: pointer; z-index: 1; }
  .track { position: absolute; inset: 0; background: var(--line-strong, var(--line)); border-radius: var(--tr) !important; transition: background 120ms var(--ease); pointer-events: none; }
  .track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; background: #fff; border-radius: var(--kr) !important; transition: transform 120ms var(--ease); }
  .sw input:checked + .track { background: var(--accent); }
  .sw input:checked + .track::after { transform: translateX(16px); }
  .sw input:focus-visible + .track { outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); outline-offset: 2px; }
  .when { margin-top: 6px; padding: 8px 10px; font: inherit; color-scheme: dark light; }
  .note, .error { margin: 8px 0 0; font-size: 12px; color: var(--text-dim); }
  .error { color: var(--danger); }
  /* The fields are an underline, not a box: rounded mode rounds every input (rounded.css, !important), which bent the line up at the ends. This selector is the heavier one. */
  :global(:root[data-rounded]) input.line:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file]):not([type=hidden]) { border-radius: 0 !important; }
</style>
