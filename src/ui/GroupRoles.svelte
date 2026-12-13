<script lang="ts">
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import { groups } from '../lib/groups.svelte.ts';
  import { p2p } from '../lib/p2p.svelte.ts';
  import { memberLabel, rolesOfMember } from '../lib/group-helpers.ts';
  import { EVERYONE, PERMS, type GroupPerm, type GroupRole } from '../core/group-roles.ts';

  // The roles of a group (src/core/group-roles.ts): who may invite people, mute and deafen people in the call, kick, ban, make roles and change them.
  // The rules live on every member's computer and are signed by whoever changed them; what is asked of this computer is checked here first (what the
  // buttons allow) and again by the group itself (what counts), so a refusal is explained rather than silently ignored.
  // Roles at the top stand above those below them: nobody changes a role, or a person, that is as high as their own.
  let { id, onclose }: { id: string; onclose: () => void } = $props();

  const g = $derived(groups.byId(id));
  const r = $derived(g?.roles);
  $effect(() => { if (!g) onclose(); });

  const NAMES: Record<GroupPerm, { name: string; note: string }> = {
    invite: { name: 'Invite people', note: 'Bring friends into the group.' },
    muteDeafen: { name: 'Mute and deafen', note: 'Mute or deafen people in the call, for everyone.' },
    kick: { name: 'Kick', note: 'Remove people from the group (they can be invited back) or from the call.' },
    ban: { name: 'Ban', note: 'Remove people for good, and take a ban back.' },
    createRoles: { name: 'Create roles', note: 'Make new roles, under their own.' },
    editRoles: { name: 'Edit roles', note: 'Change and remove roles under their own, and give them to people.' },
    createChannels: { name: 'Create channels', note: 'Add voice and chat channels to the group (right-click the channel list).' },
    editChannels: { name: 'Edit channels', note: 'Rename, delete and rearrange (hold and drag) the voice and chat channels people made. What was written in a deleted channel goes with it.' },
    mentionRoles: { name: 'Mention roles', note: 'Call everybody with a role by writing @Role in the chat, and everybody in the group with @everyone or @all.' }
  };

  let tab = $state<'roles' | 'members' | 'bans'>('roles');
  let error = $state('');
  let busy = $state(false);

  const owner = $derived(!!r?.me.owner);
  const my = $derived(new Set(r?.me.perms ?? []));
  // I may change a role when I may edit roles and it is under my own highest role (the owner may change any)
  const canEdit = (role: GroupRole): boolean => !!r && (owner || (my.has('editRoles') && r.me.rank !== null && (role.id === EVERYONE || role.pos > r.me.rank)));
  const canMake = $derived(!!r && my.has('createRoles') && (owner || r.me.rank !== null));

  // The role being made or changed. id '' is a new one.
  let selected = $state<string>('');
  let draft = $state<{ id: string; name: string; color: string; perms: GroupPerm[]; mentionable: boolean }>({ id: '', name: '', color: '#5865f2', perms: [], mentionable: false });
  let drafting = $state(false);

  function pick(role: GroupRole) {
    selected = role.id;
    draft = { id: role.id, name: role.name, color: role.color, perms: [...role.perms], mentionable: role.mentionable };
    drafting = true; error = '';
  }
  function startNew() {
    selected = '';
    draft = { id: '', name: '', color: '#5865f2', perms: [], mentionable: false };
    drafting = true; error = '';
  }
  const editable = $derived(drafting && (draft.id ? !!r && canEdit(r.roles.find(x => x.id === draft.id)!) : canMake));
  // What may be given: only powers I have myself (the owner has them all)
  const mayGive = (p: GroupPerm) => owner || my.has(p) || (draft.id !== '' && !!r?.roles.find(x => x.id === draft.id)?.perms.includes(p));
  const toggle = (p: GroupPerm) => { draft.perms = draft.perms.includes(p) ? draft.perms.filter(x => x !== p) : [...draft.perms, p]; };

  async function run(act: Record<string, unknown>): Promise<boolean> {
    if (busy) return false;
    busy = true; error = '';
    const e = await p2p.groupRoles(id, act);
    busy = false;
    if (e) error = e;
    return !e;
  }
  async function save() {
    const name = draft.name.trim();
    if (draft.id !== EVERYONE && !name) { error = 'The role needs a name.'; return; }
    const act: Record<string, unknown> = { t: 'role', name, color: draft.color, perms: [...draft.perms], mentionable: draft.id !== EVERYONE && draft.mentionable };
    if (draft.id) act.id = draft.id;
    const before = new Set(r?.roles.map(x => x.id));
    if (await run(act) && !draft.id) {
      // The new role is the one that was not there before
      const made = groups.byId(id)?.roles?.roles.find(x => !before.has(x.id));
      if (made) pick(made); else drafting = false;
    }
  }
  async function remove() {
    if (!draft.id || draft.id === EVERYONE) return;
    if (await run({ t: 'delRole', id: draft.id })) { drafting = false; selected = ''; }
  }
  // Moving a role up or down: it takes a place between the neighbours it passes
  // Where a role would stand after a step up or down (null: it can not go there). Nobody puts a role as high as their own or higher.
  function newPos(role: GroupRole, by: -1 | 1): number | null {
    if (!r) return null;
    const list = r.roles.filter(x => x.id !== EVERYONE);
    const at = list.findIndex(x => x.id === role.id), to = at + by;
    if (to < 0 || to >= list.length) return null;
    const above = by < 0 ? list[to - 1]?.pos : list[to].pos, below = by < 0 ? list[to].pos : list[to + 1]?.pos;
    const pos = above === undefined ? list[to].pos - 1 : below === undefined ? list[to].pos + 1 : (above + below) / 2;
    return owner || (r.me.rank !== null && pos > r.me.rank) ? pos : null;
  }
  async function move(role: GroupRole, by: -1 | 1) {
    const pos = newPos(role, by);
    if (pos !== null) await run({ t: 'role', id: role.id, name: role.name, color: role.color, perms: [...role.perms], mentionable: role.mentionable, pos });
  }

  // Members and their roles: a role is given or taken by clicking it; I may do that for people below me, with roles below me
  const above = (key: string) => !!r && (owner ? true : my.has('editRoles') && r.me.rank !== null && key !== r.owner && (r.ranks[key] === undefined || r.me.rank < r.ranks[key]));
  const mayGiveRole = (role: GroupRole) => !!r && role.id !== EVERYONE && (owner || (r.me.rank !== null && role.pos > r.me.rank));
  async function assign(key: string, role: GroupRole) {
    const have = [...(r?.assign[key] ?? [])];
    const roles = have.includes(role.id) ? have.filter(x => x !== role.id) : [...have, role.id];
    await run({ t: 'assign', member: key, roles });
  }
  const unban = (key: string) => run({ t: 'unban', member: key });
  const shortKey = (k: string) => `${k.slice(0, 8)}…`;
  const nameOfBanned = (b: { key: string; name: string }) => b.name || shortKey(b.key);
</script>

{#if g && r}
<Modal title="Roles in {g.name}" {onclose} width={760}>
  {#if !r.owner}
    <div class="claim">
      <p><strong>This group has no owner yet.</strong> It was made before roles existed, so anyone in it can invite people, and nobody can mute, kick or ban. Taking ownership lets you make roles and give each the powers you choose. You stand above everyone: nothing you do can be undone by anyone else. Only one person should do this; if two do, the earlier claim wins.</p>
      <button class="btn primary" disabled={busy || !p2p.state.running} onclick={() => run({ t: 'owner' })}><Icon name="shield" size={14} /> Become the owner</button>
      {#if !p2p.state.running}<p class="dim">Go online in Friends first.</p>{/if}
    </div>
  {:else}
    <div class="tabs" role="tablist">
      <button role="tab" aria-selected={tab === 'roles'} class:on={tab === 'roles'} onclick={() => (tab = 'roles')}>Roles</button>
      <button role="tab" aria-selected={tab === 'members'} class:on={tab === 'members'} onclick={() => (tab = 'members')}>Members</button>
      <button role="tab" aria-selected={tab === 'bans'} class:on={tab === 'bans'} onclick={() => (tab = 'bans')}>Bans{r.banned.length ? ` (${r.banned.length})` : ''}</button>
    </div>

    {#if tab === 'roles'}
      <div class="roles">
        <div class="list">
          <ul>
            {#each r.roles as role (role.id)}
              <li class:sel={drafting && draft.id === role.id}>
                <button class="row" onclick={() => pick(role)}>
                  <span class="dot" style:background={role.color}></span>
                  <span class="nm">{role.id === EVERYONE ? 'Everyone' : role.name}</span>
                </button>
                {#if role.id !== EVERYONE && canEdit(role)}
                  <button class="icon-btn small" title="Move up" aria-label="Move {role.name} up" disabled={busy || newPos(role, -1) === null} onclick={() => move(role, -1)}>▲</button>
                  <button class="icon-btn small" title="Move down" aria-label="Move {role.name} down" disabled={busy || newPos(role, 1) === null} onclick={() => move(role, 1)}>▼</button>
                {/if}
              </li>
            {/each}
          </ul>
          <button class="btn" disabled={!canMake || busy} title={canMake ? 'Make a new role' : 'You are not allowed to create roles'} onclick={startNew}><Icon name="plus" size={14} /> New role</button>
        </div>

        <div class="edit">
          {#if !drafting}
            <p class="dim">Pick a role to see what it can do{canMake ? ', or make a new one' : ''}. A role higher in the list stands above those under it. “Everyone” is what every member can do.</p>
          {:else}
            {#if draft.id !== EVERYONE}
              <label class="field"><span>Name</span><input type="text" maxlength="24" bind:value={draft.name} disabled={!editable || busy} placeholder="Moderator" /></label>
              <label class="field"><span>Colour</span><input type="color" bind:value={draft.color} disabled={!editable || busy} /></label>
            {:else}
              <p class="dim">What every member of the group can do, on top of their own roles.</p>
            {/if}
            <h4>Can</h4>
            <ul class="perms">
              {#each PERMS as p (p)}
                <li>
                  <label class="check">
                    <input type="checkbox" checked={draft.perms.includes(p)} disabled={!editable || busy || !mayGive(p)} onchange={() => toggle(p)} />
                    <span><strong>{NAMES[p].name}</strong><span class="dim">{NAMES[p].note}</span></span>
                  </label>
                </li>
              {/each}
            </ul>
            {#if draft.id !== EVERYONE}
              <h4>Mentions</h4>
              <label class="check">
                <input type="checkbox" bind:checked={draft.mentionable} disabled={!editable || busy} />
                <span><strong>Allow this role to be mentioned by lower roles</strong><span class="dim">On: people who stand below this role can mention it, if they may mention roles. Off: only people as high as this role, or higher, can. @{draft.name.trim() || 'Role'} is shown the same either way; a mention that is not allowed is plain text and calls nobody.</span></span>
              </label>
            {/if}
            {#if drafting && !editable}<p class="dim">{draft.id ? 'This role is as high as your own, or higher, or you may not edit roles: you can only look at it. Nobody can change a role that stands above theirs.' : 'You are not allowed to create roles.'}</p>{/if}
            <div class="actions">
              {#if draft.id && draft.id !== EVERYONE}<button class="btn danger" disabled={!editable || busy} onclick={remove}><Icon name="trash" size={14} /> Delete</button>{/if}
              <button class="btn primary" disabled={!editable || busy} onclick={save}>{draft.id ? 'Save' : 'Create role'}</button>
            </div>
          {/if}
        </div>
      </div>

    {:else if tab === 'members'}
      <p class="dim">Click a role to give it to a person or take it away. You can change people who stand below you, with roles that stand below you.</p>
      <ul class="people">
        {#each g.members as m (m.key)}
          {@const mine = rolesOfMember(g, m.key)}
          <li>
            <span class="who"><strong>{memberLabel(m)}</strong>{#if m.key === r.owner}<em>Owner</em>{:else if m.self}<em>You</em>{/if}</span>
            <span class="chips">
              {#each r.roles.filter(x => x.id !== EVERYONE) as role (role.id)}
                {@const has = mine.some(x => x.id === role.id)}
                <button class="chip" class:on={has} style:--c={role.color} disabled={busy || !above(m.key) || !mayGiveRole(role)}
                  aria-pressed={has} onclick={() => assign(m.key, role)}>{role.name}</button>
              {/each}
              {#if !r.roles.some(x => x.id !== EVERYONE)}<span class="dim">No roles yet. Make one under Roles.</span>{/if}
            </span>
          </li>
        {/each}
      </ul>

    {:else}
      {#if r.banned.length}
        <ul class="people">
          {#each r.banned as b (b.key)}
            <li>
              <span class="who"><strong>{nameOfBanned(b)}</strong><em>{shortKey(b.key)}</em></span>
              <button class="btn" disabled={busy || !my.has('ban')} onclick={() => unban(b.key)}>Unban</button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="dim">Nobody is banned. A ban keeps a person out of the group: every member's app refuses them until someone with the power takes it back. To ban someone, right-click them in the member list.</p>
      {/if}
    {/if}
  {/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  <p class="foot dim">Roles are kept on every member's computer, not on a server. Each change is signed, and each app checks it before it counts. A modified app can ignore them: they keep honest members in order, they are not a lock.</p>
</Modal>
{/if}

<style>
  .claim { display: flex; flex-direction: column; gap: 10px; align-items: flex-start; }
  .claim p { margin: 0; font-size: 14px; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 12px; }
  .tabs button { background: none; border: 0; border-bottom: 2px solid transparent; padding: 8px 12px; color: var(--text-dim); cursor: pointer; font: inherit; }
  .tabs button.on { color: var(--text); border-bottom-color: var(--accent); }
  .roles { display: flex; gap: 14px; min-height: 280px; }
  .list { flex: none; width: 220px; display: flex; flex-direction: column; gap: 8px; }
  .list ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; flex: 1; overflow-y: auto; max-height: 360px; }
  .list li { display: flex; align-items: center; gap: 2px; }
  .list li.sel .row { background: var(--bg-hover); }
  .row { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; padding: 7px 8px; background: none; border: 0; color: var(--text); text-align: left; cursor: pointer; font: inherit; }
  .row:hover { background: var(--bg-hover); }
  .dot { flex: none; width: 12px; height: 12px; border-radius: 50%; }
  .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .small { padding: 2px 4px; font-size: 10px; }
  .edit { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
  .field { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--text-dim); }
  .field input[type='text'] { padding: 8px; background: var(--bg-0); color: var(--text); border: 1px solid var(--line-strong); font: inherit; }
  .field input[type='color'] { width: 56px; height: 30px; padding: 0; background: none; border: 1px solid var(--line-strong); }
  h4 { margin: 4px 0 0; font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.07em; color: var(--text-faint); }
  .perms { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .check { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
  .check span { display: flex; flex-direction: column; gap: 1px; }
  .check .dim { font-size: 12px; }
  .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
  .people { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow-y: auto; }
  .people li { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; background: var(--bg-2); border: 1px solid var(--line); }
  .who { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
  .who strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .who em { font-size: 12px; color: var(--text-faint); font-style: normal; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
  .chip { padding: 3px 10px; font: inherit; font-size: 12px; color: var(--text-dim); background: none; border: 1px solid var(--c, var(--line-strong)); border-radius: 999px; cursor: pointer; }
  .chip.on { color: var(--text); background: color-mix(in srgb, var(--c) 35%, transparent); }
  .chip:disabled { opacity: 0.45; cursor: default; }
  .dim { color: var(--text-dim); font-size: 13px; margin: 0; }
  .err { margin: 10px 0 0; font-size: 13px; color: var(--danger); }
  .foot { margin-top: 14px; font-size: 12px; }
  @media (max-width: 640px) { .roles { flex-direction: column; } .list { width: auto; } .people li { flex-direction: column; align-items: stretch; } .chips { justify-content: flex-start; } }
</style>
