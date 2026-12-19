<script lang="ts">
  import { p2p } from '../lib/p2p.svelte.ts';
  import { tallyPoll } from '../core/group-wire.ts';
  import type { P2pGroupMessage } from '../core/p2p-wire.ts';

  // A poll in a group's chat: the question, each answer with how many picked it, and my own pick. A press on an answer is my vote (a press on the answer
  // I picked takes it back); the vote goes to everybody in the group like a message. The count is made from the votes held (tallyPoll), so it is the
  // same on every device that holds the same votes.
  let { id, msg, votes, selfKey, nameOf, note }: {
    id: string;
    msg: P2pGroupMessage;
    votes: P2pGroupMessage[];
    selfKey: string;
    nameOf: (key: string) => string;
    note: (text: string) => void;
  } = $props();

  const poll = $derived(msg.poll!);
  const tally = $derived(tallyPoll(poll, votes));
  const mine = $derived(poll.opts.flatMap((_, i) => (tally.voters[i].includes(selfKey) ? [i] : [])));

  // The poll closes by itself at its end time
  let now = $state(Date.now());
  $effect(() => {
    const end = poll.end;
    if (!end || now >= end) return;
    const t = setTimeout(() => { now = Date.now(); }, Math.min(2 ** 31 - 1, end - now + 50));
    return () => clearTimeout(t);
  });
  const ended = $derived(!!poll.end && now >= poll.end);
  const endText = $derived(poll.end ? new Date(poll.end).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');

  let busy = $state(false);
  async function pick(i: number) {
    if (ended || busy) return;
    const next = poll.multi ? (mine.includes(i) ? mine.filter(x => x !== i) : [...mine, i]) : (mine.includes(i) ? [] : [i]);
    busy = true;
    try {
      if (!(await p2p.voteGroup(id, msg.id, next))) note(p2p.state.running ? 'The vote could not be sent.' : 'You are offline: go online in Friends to vote.');
    } finally { busy = false; }
  }

  // Who picked an answer, as names (mine as "You"); not shown when the poll hides names
  const NAMES = 8;
  const who = (i: number): string => {
    const list = tally.voters[i].map(k => (k === selfKey ? 'You' : nameOf(k)));
    return list.length > NAMES ? `${list.slice(0, NAMES).join(', ')} and ${list.length - NAMES} more` : list.join(', ');
  };
  const pct = (i: number) => (tally.total ? Math.round((tally.counts[i] / tally.total) * 100) : 0);
</script>

<div class="poll" role="group" aria-label="Poll: {msg.text}">
  <p class="q">{msg.text}</p>
  <p class="how">{poll.multi ? 'Select one or more' : 'Select one'}{poll.hide ? ' · Names hidden' : ''}</p>
  <ul>
    {#each poll.opts as o, i (i)}
      <li>
        <button type="button" class="opt" class:on={mine.includes(i)} disabled={ended || busy} role={poll.multi ? 'checkbox' : 'radio'} aria-checked={mine.includes(i)} onclick={() => void pick(i)}>
          <span class="bar" style:width="{pct(i)}%"></span>
          <span class="mark" class:square={poll.multi} aria-hidden="true">{#if mine.includes(i)}<svg width="12" height="12" viewBox="0 0 24 24"><path d="M5 12l5 5 9-10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" /></svg>{/if}</span>
          <span class="label">{o}</span>
          <span class="count">{tally.counts[i]}{#if tally.total}<small>{pct(i)}%</small>{/if}</span>
        </button>
        {#if !poll.hide && tally.counts[i]}<p class="who">{who(i)}</p>{/if}
      </li>
    {/each}
  </ul>
  <p class="foot">{tally.total} {tally.total === 1 ? 'person' : 'people'} voted{#if poll.end} · {ended ? 'Ended' : 'Ends'} {endText}{/if}</p>
</div>

<style>
  .poll { max-width: 420px; margin: 2px 0; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; background-color: color-mix(in srgb, var(--bg-3) var(--panel-solid, 100%), transparent); background-image: linear-gradient(rgb(0 0 0 / var(--panel-shade, 0)), rgb(0 0 0 / var(--panel-shade, 0))); backdrop-filter: blur(var(--panel-blur, 0px)); border: 1px solid var(--line); }
  .q { margin: 0; font-weight: 650; font-size: 15px; line-height: 1.35; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
  .how { margin: 0 0 4px; font-size: 12px; color: var(--text-dim); }
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .opt { position: relative; width: 100%; display: flex; align-items: center; gap: 10px; padding: 9px 10px; overflow: hidden; text-align: left; color: var(--text); background: var(--bg-1); border: 1px solid var(--line); border-radius: 8px; cursor: pointer; }
  .opt:hover:not(:disabled) { border-color: var(--line-strong); }
  .opt:disabled { cursor: default; }
  .opt.on { border-color: var(--accent); }
  .bar { position: absolute; inset: 0 auto 0 0; background: color-mix(in srgb, var(--accent) 22%, transparent); transition: width 200ms var(--ease); pointer-events: none; }
  .mark { position: relative; flex: none; width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; border: 2px solid var(--text-dim); border-radius: 50%; color: var(--accent-text, #fff); }
  .mark.square { border-radius: 4px; }
  .on .mark { background: var(--accent); border-color: var(--accent); }
  .label { position: relative; flex: 1; min-width: 0; overflow-wrap: anywhere; line-height: 1.3; }
  .count { position: relative; flex: none; display: inline-flex; align-items: center; gap: 12px; font-variant-numeric: tabular-nums; font-weight: 600; }
  .count small { font-weight: 400; color: var(--text-dim); padding-left: 12px; border-left: 1px solid color-mix(in srgb, var(--text) 18%, transparent); line-height: 1.1; }
  .who { margin: 2px 4px 0; font-size: 11px; color: var(--text-dim); overflow-wrap: anywhere; }
  .foot { margin: 4px 0 0; font-size: 12px; color: var(--text-dim); }
  /* The app squares every corner with !important (app.css); in rounded mode the card, its answers and the tick boxes follow the Rounded edges setting */
  :global(:root[data-rounded]) .poll { border-radius: var(--r-menu) !important; }
  :global(:root[data-rounded]) .opt { border-radius: var(--r-item) !important; }
  :global(:root[data-rounded]) .mark { border-radius: var(--r-tile) !important; }
  :global(:root[data-rounded]) .mark.square { border-radius: var(--r-inset) !important; }
</style>
