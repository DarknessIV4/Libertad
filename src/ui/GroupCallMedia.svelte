<script lang="ts">
  import { untrack, onDestroy } from 'svelte';
  import CallStage from './CallStage.svelte';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { groups } from '../lib/groups.svelte.ts';
  import { groupMedia } from '../lib/group-media.svelte.ts';
  import { memberLabel } from '../lib/group-helpers.ts';
  import type { P2pGroupMember } from '../core/p2p-wire.ts';

  // Screen share, camera and Watch Together in a group call. This is mounted once for the whole app, like the friend call's bar, so
  // that what you share goes on when you look at another screen, and ends only with the call. It keeps the call's stand-in session
  // in step with the people of the call (lib/group-media.svelte.ts) and draws the windows of what is shared (CallStage).
  const call = $derived(p2p.state.group?.state === 'active' ? p2p.state.group : null);
  const saved = $derived(call?.groupId ? groups.byId(call.groupId) : undefined);
  const who = $derived(saved?.name ?? call?.name ?? '');

  // A member by the name I know them by (a member of the saved group, else a friend, else the name they gave)
  const nameFor = (m: P2pGroupMember): string => {
    const g = saved?.members.find(x => x.key === m.key);
    return g ? memberLabel(g) : m.friend ? p2p.nameOf(m.friend) : m.name || 'Member';
  };

  $effect(() => {
    const c = call;
    // Read here, so that a change of the people or of a name runs this again; the session itself is changed untracked
    void c?.members.map(m => `${m.id}:${nameFor(m)}`).join();
    untrack(() => groupMedia.sync(c, nameFor));
  });
  onDestroy(() => groupMedia.close());
</script>

<!-- The group on screen shows the pictures in its own stage (GroupStage, like a server's voice channel); the floating windows are for when
     you are somewhere else, so that what you share can still be seen and closed -->
{#if call && groupMedia.session && groups.activeId !== call.groupId}<CallStage group {who} />{/if}
