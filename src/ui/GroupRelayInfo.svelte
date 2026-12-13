<script lang="ts">
  import Modal from './Modal.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { memberName } from '../lib/group-ui.ts';
  import type { P2pGroupCall, P2pGroupMember } from '../core/p2p-wire.ts';

  // Who carries the call: the relay (host), the cascade relays when there are any, the standby, and who is connected to whom.
  // A device knows its own connection, and when it relays, the members attached to it. Other relays' members are told as "another relay".
  // group: the call to show (null when this group has no call that I am in)
  let { group, onclose }: { group: P2pGroupCall | null; onclose: () => void } = $props();

  const g = $derived(group);
  const friendName = (key: string) => p2p.nameOf(key);
  const byKey = (key: string): P2pGroupMember | undefined => g?.members.find(m => m.key === key);
  const nameOf = (key: string): string => {
    if (!g || !key) return 'nobody yet';
    const m = byKey(key);
    if (m && m.id === g.me) return 'you';
    return m ? memberName(m, friendName) : 'a member';
  };
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

  const relays = $derived(g?.relays ?? []);
  const cascaded = $derived(relays.length > 1);
  const host = $derived(g ? g.relay : '');
  const attached = $derived(new Set(g?.attached ?? []));

  // What each member is doing in the call, in words
  function role(key: string): string {
    if (!g) return '';
    if (key === host) return 'Host relay';
    if (relays.includes(key)) return 'Cascade relay';
    if (key === g.standby) return 'Standby relay (waiting)';
    return 'Member';
  }
  function link(m: P2pGroupMember): string {
    if (!g) return '';
    const key = m.key;
    const mine = m.id === g.me;
    if (relays.includes(key) && !mine) return g.iRelay && (g.peerRelays ?? []).includes(key) ? 'Linked to you as a relay' : 'Relays for others';
    if (mine) return g.iRelay ? 'You carry this call for others' : g.via ? `Connected to ${nameOf(g.via)}` : 'Not connected to a relay yet';
    if (g.iRelay) return attached.has(key) ? 'Connected to you' : 'Connected to another relay';
    return cascaded ? 'Connected to a relay' : `Connected to ${nameOf(host)}`;
  }
  const rows = $derived(g ? [...g.members].sort((a, b) => Number(b.id === g.me) - Number(a.id === g.me) || memberName(a, friendName).localeCompare(memberName(b, friendName))) : []);
</script>

<Modal title="Relay and connections" {onclose} width={480}>
  {#if !g || g.state !== 'active'}
    <p class="empty">You are not in a call. Join the call to see who relays it and who is connected to whom.</p>
  {:else}
    <section>
      <h3>{cascaded ? 'Cascaded relay' : 'Single relay'}</h3>
      <p>{cascaded
        ? `This call is carried by ${relays.length} relays that pass the audio between each other, so each carries only some of the members.`
        : 'This call is carried by one relay. Every member connects to it.'}</p>
      <dl>
        <dt>Host relay</dt><dd>{cap(nameOf(host))}{#if host === byKey(host)?.key && byKey(host)?.id === g.me} (this device){/if}</dd>
        {#if cascaded}<dt>Cascade relays</dt><dd>{relays.filter(k => k !== host).map(k => cap(nameOf(k))).join(', ')}</dd>{/if}
        <dt>Standby</dt><dd>{g.standby ? cap(nameOf(g.standby)) : 'none'}</dd>
        <dt>Your audio goes through</dt><dd>{g.iRelay ? 'this device (you relay)' : cap(nameOf(g.via ?? ''))}</dd>
        {#if g.iRelay}<dt>Attached to you</dt><dd>{g.attached?.length ? g.attached.map(k => cap(nameOf(k))).join(', ') : 'nobody yet'}</dd>{/if}
        <dt>Room limit</dt><dd>{g.capKnown ? '' : 'about '}{g.cap} people</dd>
      </dl>
      {#if !g.iRelay && cascaded}<p class="note">Only a relay knows who is attached to it, so for members that connect to other relays this says "a relay".</p>{/if}
    </section>

    <section>
      <h3>Everyone in the call</h3>
      <ul>
        {#each rows as m (m.id)}
          <li>
            <strong>{cap(nameOf(m.key))}</strong>
            <span class="tag">{role(m.key)}</span>
            <span class="how">{link(m)}</span>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</Modal>

<style>
  section + section { margin-top: 14px; }
  h3 { margin: 0 0 4px; font-size: 14px; }
  p { margin: 0 0 8px; font-size: 13px; color: var(--text-dim); }
  .empty { padding: 8px 0; }
  .note { font-size: 12px; color: var(--text-faint); margin-top: 6px; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 14px; margin: 0; font-size: 13px; }
  dt { color: var(--text-dim); white-space: nowrap; }
  dd { margin: 0; overflow-wrap: anywhere; }
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  li { display: grid; grid-template-columns: 1fr auto; gap: 0 10px; font-size: 13px; padding: 6px 8px; background: var(--bg-2); }
  .tag { font-size: 11px; color: var(--accent); text-align: right; align-self: center; }
  .how { grid-column: 1 / -1; color: var(--text-dim); font-size: 12px; }
</style>
