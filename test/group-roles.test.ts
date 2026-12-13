// Roles in a group: the rules the signed entries add up to (src/core/group-roles.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  foldRoles, pickOwner, lateOk, STALE_MS, signEntry, verifyEntry, parseEntry, can, outranks, rankOf, rolesView, wouldCount, addEntries, modAllowed, parseMod, modBytes, nextPos, EVERYONE,
  type RoleBody, type RoleEntry
} from '../src/core/group-roles.ts';

const K = (c: string) => c.repeat(64);
const OWN = K('a'), MOD = K('b'), HELP = K('c'), NEW = K('d'), OTHER = K('e');
const G = '1'.repeat(32);
// A stand-in for a signature: unique for the bytes, checkable by anyone
const sig = (b: Uint8Array) => createHash('sha512').update(b).digest('hex');
let clock = 1000;
const fold = (l: RoleEntry[], owner = OWN) => foldRoles(l, owner);
const wc = (l: RoleEntry[], e: RoleEntry) => wouldCount(l, e, OWN);
const mk = (by: string, body: RoleBody, at = ++clock): RoleEntry => signEntry(G, body, by, at, sig);
const role = (id: string, name: string, perms: any[], pos: number): RoleBody => ({ k: 'role', role: id, name, color: '#ff0000', perms, pos });
const R_ADMIN = '00000001', R_MOD = '00000002', R_HELPER = '00000003';

function setup(): RoleEntry[] {
  return [
    mk(OWN, { k: 'owner' }),
    mk(OWN, role(R_ADMIN, 'Admin', ['invite', 'muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles'], 1)),
    mk(OWN, role(R_MOD, 'Mod', ['invite', 'muteDeafen', 'kick'], 2)),
    mk(OWN, role(R_HELPER, 'Helper', ['invite'], 3)),
    mk(OWN, { k: 'assign', who: MOD, roles: [R_ADMIN] }),
    mk(OWN, { k: 'assign', who: HELP, roles: [R_MOD] })
  ];
}

test('a group with no owner keeps the old rule: anyone can invite, nobody can moderate', () => {
  const st = foldRoles([], '');
  assert.equal(st.owner, '');
  assert.equal(can(st, NEW, 'invite'), true);
  for (const p of ['muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles'] as const) assert.equal(can(st, NEW, p), false);
});

test('the owner is the one that is pinned, not the earliest claim: a later or backdated claim changes nothing', () => {
  const real = mk(OWN, { k: 'owner' }, 4000), fake = mk(NEW, { k: 'owner' }, 1);
  // Where nothing is pinned yet, the earliest claim seen is taken
  assert.equal(pickOwner([real, fake]), NEW);
  // Once the owner is known (made the group, or the member who let me in said so), a claim with any date does not take over
  const st = foldRoles([real, fake], OWN);
  assert.equal(st.owner, OWN);
  assert.equal(st.ok.has(fake.sig.slice(0, 32)), false);
  assert.equal(can(st, OWN, 'ban'), true);
  assert.equal(can(st, NEW, 'invite'), false, 'once there is an owner, everyone starts with nothing');
  assert.equal(can(st, NEW, 'editRoles'), false);
});

test('entries are checked: a wrong signature, a wrong group and a mangled entry do not pass', () => {
  const e = mk(OWN, { k: 'owner' });
  const verify = (key: string, bytes: Uint8Array, s: string) => s === sig(bytes);
  assert.equal(verifyEntry(G, e, verify), true);
  assert.equal(verifyEntry('2'.repeat(32), e, verify), false);
  assert.equal(verifyEntry(G, { ...e, by: MOD }, verify), false);
  assert.equal(parseEntry({ ...e, k: 'nonsense' }), null);
  assert.equal(parseEntry({ ...mk(OWN, role(R_MOD, 'x', [], 1)), color: 'red' }), null);
  assert.equal(parseEntry({ ...mk(OWN, role(R_MOD, 'x', [], 1)), perms: ['fly'] }), null);
  assert.deepEqual(parseEntry(JSON.parse(JSON.stringify(e))), e);
});

test('roles work out the same in any order the entries arrive', () => {
  const list = setup();
  const a = fold(list), b = fold([...list].reverse());
  assert.deepEqual(rolesView(a, OWN), rolesView(b, OWN));
  assert.equal(a.ok.size, list.length);
  assert.equal(can(a, MOD, 'ban'), true);
  assert.equal(can(a, HELP, 'ban'), false);
  assert.equal(can(a, HELP, 'kick'), true);
});

test('nobody makes a role above themselves or gives a power they do not have', () => {
  const list = setup();
  // Mod (a person holding Admin) makes a role under Admin: fine. Helper (Mod: no createRoles) can not make one.
  assert.equal(wc(list, mk(MOD, role('00000004', 'Guest', ['invite'], 9))), true);
  assert.equal(wc(list, mk(HELP, role('00000004', 'Guest', ['invite'], 9))), false);
  // A role above or level with the author's own is refused
  assert.equal(wc(list, mk(MOD, role('00000004', 'Boss', ['invite'], 1))), false);
  assert.equal(wc(list, mk(MOD, role('00000004', 'Boss', ['invite'], 0.5))), false);
  // The owner can
  assert.equal(wc(list, mk(OWN, role('00000004', 'Boss', ['invite'], 0.5))), true);
  // Someone with Mod's powers only (no createRoles) is not let in by being given the right to make roles for somebody else
  const modEdit = [...list, mk(OWN, role(R_MOD, 'Mod', ['invite', 'muteDeafen', 'kick', 'editRoles'], 2))];
  assert.equal(wc(modEdit, mk(HELP, role(R_HELPER, 'Helper', ['invite', 'ban'], 3))), false, 'ban is a power Mod does not have');
  assert.equal(wc(modEdit, mk(HELP, role(R_HELPER, 'Helper', ['invite', 'kick'], 3))), true);
  assert.equal(wc(modEdit, mk(HELP, role(R_MOD, 'Mod', ['invite'], 2))), false, 'its own role, or one above, is out of reach');
});

test('assigning roles follows the order: only people and roles below the author', () => {
  const list = setup();
  assert.equal(wc(list, mk(MOD, { k: 'assign', who: NEW, roles: [R_HELPER] })), true);
  assert.equal(wc(list, mk(MOD, { k: 'assign', who: NEW, roles: [R_ADMIN] })), false, 'a role as high as the author\'s');
  assert.equal(wc(list, mk(MOD, { k: 'assign', who: OWN, roles: [R_HELPER] })), false, 'the owner can not be touched');
  assert.equal(wc(list, mk(OWN, { k: 'assign', who: OWN, roles: [R_HELPER] })), true, 'the owner may give roles to themselves');
  assert.equal(wc(list, mk(HELP, { k: 'assign', who: NEW, roles: [R_HELPER] })), false, 'no editRoles');
  assert.equal(wc(list, mk(MOD, { k: 'assign', who: MOD, roles: [] })), false, 'nobody changes their own roles');
  assert.equal(wc(list, mk(MOD, { k: 'assign', who: NEW, roles: ['0000ffff'] })), false, 'a role that does not exist');
});

test('kick and ban need the power and a higher place; a ban holds until an unban', () => {
  const list = setup();
  assert.equal(wc(list, mk(HELP, { k: 'kick', who: NEW })), true);
  assert.equal(wc(list, mk(HELP, { k: 'kick', who: MOD })), false, 'above');
  assert.equal(wc(list, mk(HELP, { k: 'kick', who: OWN })), false);
  assert.equal(wc(list, mk(HELP, { k: 'ban', who: NEW, name: 'x' })), false, 'no ban power');
  const banned = [...list, mk(MOD, { k: 'ban', who: NEW, name: 'Newcomer' })];
  let st = fold(banned);
  assert.equal(st.banned.get(NEW)?.name, 'Newcomer');
  assert.ok(st.kicked.has(NEW));
  assert.equal(wc(banned, mk(HELP, { k: 'unban', who: NEW })), false);
  st = fold([...banned, mk(MOD, { k: 'unban', who: NEW })]);
  assert.equal(st.banned.has(NEW), false);
});

test('taking a role away takes the power away, from then on (an entry counts by the rules of its own time)', () => {
  const list = setup();
  // Mod makes a role, then loses Admin: the role stays (it was made while allowed), but nothing new from them counts
  const made = mk(MOD, role('00000004', 'Guest', ['invite'], 9), 5000);
  const demoted = mk(OWN, { k: 'assign', who: MOD, roles: [] }, 6000);
  const later = mk(MOD, role('00000005', 'Late', ['invite'], 9), 7000);
  const st = fold([...list, made, demoted, later]);
  assert.ok(st.roles.has('00000004'));
  assert.ok(!st.roles.has('00000005'));
  // Deleting a role takes it off the people who held it
  const gone = fold([...list, mk(OWN, { k: 'delRole', role: R_MOD })]);
  assert.equal(gone.assign.has(HELP), false);
  assert.equal(can(gone, HELP, 'kick'), false);
});

test('the "everyone" role: what any member may do', () => {
  const list = setup();
  const ev = [...list, mk(OWN, { k: 'role', role: EVERYONE, name: '', color: '#99aab5', perms: ['invite'], pos: 1e9 })];
  const st = fold(ev);
  assert.equal(can(st, NEW, 'invite'), true);
  assert.equal(can(st, NEW, 'kick'), false);
  // Helper can not give everyone a power Helper does not have
  assert.equal(wc(ev, mk(HELP, { k: 'role', role: EVERYONE, name: '', color: '#99aab5', perms: ['invite', 'ban'], pos: 1e9 })), false);
});

test('ranks and the view for the page', () => {
  const st = fold(setup());
  assert.ok(outranks(st, OWN, MOD) && outranks(st, MOD, HELP) && outranks(st, HELP, NEW));
  assert.ok(!outranks(st, HELP, MOD) && !outranks(st, NEW, OTHER) && !outranks(st, MOD, MOD));
  assert.equal(rankOf(st, NEW), Infinity);
  const v = rolesView(st, HELP);
  assert.deepEqual(v.roles.map(r => r.name), ['Admin', 'Mod', 'Helper', 'everyone']);
  assert.deepEqual(v.me, { owner: false, perms: ['invite', 'muteDeafen', 'kick'], rank: 2 });
  assert.equal(v.owner, OWN);
  assert.equal(nextPos(st), 4);
});

test('held entries: added once, and capped', () => {
  const list = setup();
  const one = mk(OWN, { k: 'kick', who: NEW });
  const { list: next, fresh } = addEntries(list, [one, one, list[0]]);
  assert.equal(fresh.length, 1);
  assert.equal(next.length, list.length + 1);
  assert.equal(addEntries(next, [one]).fresh.length, 0);
});

test('moderation commands in a call follow the same order', () => {
  const st = fold(setup());
  assert.equal(modAllowed(st, MOD, NEW, 'mute'), true);
  assert.equal(modAllowed(st, HELP, NEW, 'kickCall'), true);
  assert.equal(modAllowed(st, HELP, MOD, 'mute'), false);
  assert.equal(modAllowed(st, NEW, OTHER, 'mute'), false);
  assert.equal(modAllowed(st, MOD, OWN, 'deafen'), false);
  const c = { op: 'mute' as const, by: MOD, target: NEW, at: 5 };
  const wire = new TextEncoder().encode(JSON.stringify({ ...c, sig: sig(modBytes(G, c)) }));
  assert.deepEqual(parseMod(wire)?.op, 'mute');
  assert.equal(parseMod(new TextEncoder().encode(JSON.stringify({ ...c, op: 'explode', sig: sig(modBytes(G, c)) }))), null);
});

test('somebody who modifies their app can not give themselves anything: what is signed by a member without the power does not count', () => {
  const list = setup();
  const forged = [
    mk(NEW, { k: 'owner' }, 1),
    mk(NEW, { k: 'assign', who: NEW, roles: [R_ADMIN] }),
    mk(NEW, role('00000009', 'God', ['invite', 'muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles'], 0)),
    mk(NEW, { k: 'role', role: EVERYONE, name: '', color: '#99aab5', perms: ['ban', 'editRoles'], pos: 1e9 }),
    mk(NEW, { k: 'ban', who: HELP, name: '' }),
    mk(NEW, { k: 'kick', who: MOD }),
    mk(NEW, { k: 'delRole', role: R_ADMIN })
  ];
  for (const e of forged) assert.equal(wc(list, e), false, e.k);
  const st = fold([...list, ...forged]);
  assert.equal(st.owner, OWN);
  assert.equal(can(st, NEW, 'editRoles'), false);
  assert.equal(st.roles.has('00000009'), false);
  assert.equal(rankOf(st, NEW), Infinity);
  assert.equal(st.banned.size, 0);
  // Somebody with a low role can not lift themselves either
  assert.equal(wc(list, mk(HELP, { k: 'assign', who: HELP, roles: [R_ADMIN] })), false);
  assert.equal(wc(list, mk(HELP, role(R_MOD, 'Mod', ['invite', 'muteDeafen', 'kick', 'ban'], 0))), false);
  // An entry that claims to be from the owner but was signed by someone else is a different author: it fails the signature check
  const verify = (key: string, bytes: Uint8Array, s: string) => s === sig(bytes);
  assert.equal(verifyEntry(G, { ...mk(NEW, { k: 'kick', who: MOD }), by: OWN }, verify), false);
});

test('somebody who lost a power can not sign entries dated from before they lost it', () => {
  const list = setup();
  const demoted = mk(OWN, { k: 'assign', who: MOD, roles: [] }, 100 * 60 * 1000);
  const held = [...list, demoted];
  // Dated well before the demotion: a computer that holds the demotion takes it only if they could make it now (they can not)
  const backdated = mk(MOD, { k: 'kick', who: NEW }, demoted.at - 3 * STALE_MS);
  assert.equal(wc(held, backdated), true, 'by the order of time alone it would count');
  assert.equal(lateOk(held, backdated, OWN), false);
  // The owner's old entries, and entries that are not old news, are taken
  assert.equal(lateOk(held, mk(OWN, { k: 'kick', who: NEW }, 5), OWN), true);
  assert.equal(lateOk(held, mk(HELP, { k: 'kick', who: NEW }, demoted.at - 1000), OWN), true);
  // Somebody who is still allowed and was merely offline is taken
  assert.equal(lateOk(held, mk(HELP, { k: 'kick', who: NEW }, demoted.at - 3 * STALE_MS), OWN), true);
  // A computer that holds nothing takes history as it comes
  assert.equal(lateOk([], backdated, OWN), true);
});

test('with the power to edit roles, a role still can not touch a role as high as its own or higher, in any way', () => {
  // Mod (Admin role holder in setup) has every power; give the Mod role editRoles too, and look at what it can do to Admin above it
  const base = [...setup(), mk(OWN, role(R_MOD, 'Mod', ['invite', 'muteDeafen', 'kick', 'createRoles', 'editRoles'], 2))];
  // HELP holds Mod. Admin (pos 1) is above Mod (pos 2); Helper (pos 3) is below.
  assert.equal(wc(base, mk(HELP, role(R_HELPER, 'Helper', ['invite'], 3))), true, 'a role below: fine');
  assert.equal(wc(base, mk(HELP, role(R_ADMIN, 'Admin', ['invite'], 1))), false, 'take powers off a higher role');
  assert.equal(wc(base, mk(HELP, role(R_ADMIN, 'Renamed', ['invite', 'muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles'], 1))), false, 'rename it');
  assert.equal(wc(base, mk(HELP, role(R_ADMIN, 'Admin', ['invite', 'muteDeafen', 'kick', 'ban', 'createRoles', 'editRoles'], 5))), false, 'move it down');
  assert.equal(wc(base, mk(HELP, { k: 'delRole', role: R_ADMIN })), false, 'delete it');
  assert.equal(wc(base, mk(HELP, role(R_MOD, 'Mod', ['invite'], 2))), false, 'change its own role');
  assert.equal(wc(base, mk(HELP, { k: 'delRole', role: R_MOD })), false, 'delete its own role');
  assert.equal(wc(base, mk(HELP, role(R_HELPER, 'Helper', ['invite'], 1.5))), false, 'move a lower role above itself');
  assert.equal(wc(base, mk(HELP, { k: 'assign', who: NEW, roles: [R_ADMIN] })), false, 'give the higher role to somebody');
  assert.equal(wc(base, mk(HELP, { k: 'assign', who: MOD, roles: [] })), false, 'take a role off somebody above it');
  assert.equal(wc(base, mk(HELP, { k: 'assign', who: HELP, roles: [R_ADMIN, R_MOD] })), false, 'give itself the higher role');
  // Nothing of it counts either when the entries arrive together in any order
  const all = fold([...base, mk(HELP, role(R_ADMIN, 'Pwned', [], 1)), mk(HELP, { k: 'delRole', role: R_ADMIN })]);
  assert.equal(all.roles.get(R_ADMIN)!.name, 'Admin');
  assert.equal(can(all, MOD, 'ban'), true);
});
