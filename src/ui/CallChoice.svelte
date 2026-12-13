<script lang="ts">
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { groups } from '../lib/groups.svelte.ts';
  import { callOrJoin, callDefault, setCallDefault, type CallMode } from '../lib/group-actions.ts';
  import { callInChannel, channelName } from '../lib/group-helpers.ts';
  import { ui } from '../lib/ui.svelte.ts';

  // How to start a call in a saved group: Call Everyone (rings the members who are online) or Start Call (only you are in it, nobody is
  // rung; the others see it is on and can join). The switch beside each one makes it the default, so Start call does it straight away;
  // turning one on turns the other off, and both can be off (then this is shown each time). Right-clicking Start call comes back here.
  let { id, onclose }: { id: string; onclose: () => void } = $props();

  const g = $derived(groups.byId(id));
  const def = $derived(callDefault());
  // The group is gone, or a call is on already (starting one is no longer the question)
  const ch = ui.callChoiceCh;
  const chName = $derived(ch ? channelName(g, 'voice', ch) : '');
  $effect(() => { if (!g || callInChannel(g, ch)) onclose(); });

  function pick(mode: CallMode) {
    const group = g;
    onclose();
    if (group) void callOrJoin(group, mode, ch);
  }
  const toggle = (mode: CallMode) => setCallDefault(def === mode ? '' : mode);

  const OPTIONS: { mode: CallMode; icon: 'users' | 'phone'; name: string; note: string }[] = [
    { mode: 'everyone', icon: 'users', name: 'Call Everyone', note: 'Starts the call and rings the members who are online.' },
    { mode: 'alone', icon: 'phone', name: 'Start Call', note: 'Starts the call with only you in it. Nobody is rung; they can join from the group.' }
  ];
</script>

{#if g}
<Modal title="Start a call in {chName ? `${g.name} / ${chName}` : g.name}" {onclose} width={440}>
  <ul class="opts">
    {#each OPTIONS as o (o.mode)}
      <li>
        <button class="opt" onclick={() => pick(o.mode)}>
          <Icon name={o.icon} size={20} />
          <span class="text"><strong>{o.name}</strong><span>{o.note}</span></span>
        </button>
        <button class="switch" class:on={def === o.mode} role="switch" aria-checked={def === o.mode}
          aria-label="Make {o.name} the default" title={def === o.mode ? `${o.name} is the default` : `Make ${o.name} the default`}
          onclick={() => toggle(o.mode)}><span></span></button>
      </li>
    {/each}
  </ul>
  <p class="help">Turn a switch on to make that the default: Start call then does it at once. With both off you choose each time. Right-click the Start call button to open this again.</p>
</Modal>
{/if}

<style>
  .opts { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  li { display: flex; align-items: stretch; gap: 10px; }
  .opt { flex: 1; min-width: 0; display: flex; align-items: center; gap: 12px; padding: 12px 14px; text-align: left; background: var(--bg-2); color: var(--text); border: 1px solid var(--line); cursor: pointer; }
  .opt:hover { background: var(--bg-hover); }
  .text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .text span { font-size: 13px; color: var(--text-dim); }
  /* The same switch as the sound switch of a screen share (rounded.css rounds it with the roundness setting) */
  .switch { flex: none; align-self: center; position: relative; width: 40px; height: 22px; padding: 0; border-radius: 11px; background: var(--bg-3); border: 1px solid var(--line-strong); cursor: pointer; }
  .switch span { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--text-dim); transition: transform 120ms; }
  .switch.on { background: var(--accent); border-color: var(--accent); }
  .switch.on span { transform: translateX(18px); background: var(--accent-text, #fff); }
  .switch:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .help { margin: 14px 0 0; font-size: 12px; color: var(--text-dim); }
</style>
