// Mentions in a group: the role rules (src/core/group-roles.ts) and the text (src/lib/group-mentions.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  foldRoles, signEntry, verifyEntry, parseEntry, rolesView, mayMentionRole, mayMentionRoleView, entryBytes, EVERYONE, type RoleBody, type RoleEntry
} from '../src/core/group-roles.ts';
import { segments, deniedMentions, mentionsMe, mentionOptions, type MentionContext } from '../src/lib/group-mentions.ts';

const K = (c: string) => c.repeat(64);
const OWN = K('a'), ADM = K('b'), MODR = K('c'), PLAIN = K('d'), RAND = K('e');
const G = '1'.repeat(32);
const sig = (b: Uint8Array) => createHash('sha512').update(b).digest('hex');
let clock = 1000;
const mk = (by: string, body: RoleBody): RoleEntry => signEntry(G, body, by, ++clock, sig);
const role = (id: string, name: string, perms: any[], pos: number, mentionable?: boolean): RoleBody =>
  ({ k: 'role', role: id, name, color: '#ff8800', perms, pos, ...(mentionable ? { mentionable } : {}) });
const R_ADMIN = '00000001', R_MOD = '00000002', R_STAFF = '00000003';

// Admin (pos 1) and Mod (pos 2) may mention roles; Staff (pos 3) is mentionable by lower roles, Mod is not
function entries(): RoleEntry[] {
  return [
    mk(OWN, { k: 'owner' }),
    mk(OWN, role(R_ADMIN, 'Admin', ['invite', 'mentionRoles', 'editRoles'], 1)),
    mk(OWN, role(R_MOD, 'Mod', ['invite', 'mentionRoles'], 2)),
    mk(OWN, role(R_STAFF, 'Staff', [], 3, true)),
    mk(OWN, { k: 'assign', who: ADM, roles: [R_ADMIN] }),
    mk(OWN, { k: 'assign', who: MODR, roles: [R_MOD] }),
    mk(OWN, { k: 'assign', who: PLAIN, roles: [R_STAFF] })
  ];
}

test('mentionable travels in the signed entry; an entry made before it existed, or with it off, is signed over the same bytes as ever', () => {
  const off = mk(OWN, role(R_MOD, 'Mod', ['invite'], 2));
  const on = mk(OWN, role(R_MOD, 'Mod', ['invite'], 2, true));
  const bytes = (e: RoleEntry) => new TextDecoder().decode(entryBytes(G, { ...e, sig: undefined } as never));
  assert.ok(bytes(off).endsWith(',2]'), 'off: the old layout');
  assert.ok(bytes(on).endsWith(',2,true]'), 'on: one more value');
  const verify = (_k: string, b: Uint8Array, s: string) => s === sig(b);
  assert.equal(verifyEntry(G, on, verify), true);
  assert.equal(verifyEntry(G, { ...on, mentionable: undefined } as RoleEntry, verify), false, 'it can not be switched off after signing');
  assert.equal(parseEntry(on)?.k === 'role' && (parseEntry(on) as any).mentionable, true);
  assert.equal('mentionable' in (parseEntry(off) as object), false);
  assert.equal(parseEntry({ ...on, mentionable: 'yes' }), null);
  // The role everybody has is never mentionable by the flag
  assert.equal('mentionable' in (parseEntry(mk(OWN, { k: 'role', role: EVERYONE, name: '', color: '#99aab5', perms: [], pos: 1e9, mentionable: true })) as object), false);
});

test('the power mentionRoles is a power like the others: it can only be given by someone who has it', () => {
  const st = foldRoles([...entries(), mk(MODR, role('00000009', 'Sub', ['mentionRoles'], 4))], OWN);
  assert.equal(st.roles.has('00000009'), false, 'Mod can not make roles at all');
  const st2 = foldRoles([...entries(), mk(ADM, role(R_STAFF, 'Staff', ['mentionRoles'], 3, true))], OWN);
  assert.equal(st2.roles.get(R_STAFF)?.perms.includes('mentionRoles'), true, 'Admin has it and may give it');
  assert.equal(st2.roles.get(R_STAFF)?.mentionable, true);
  // An edit by a role below cannot set it on a role above
  const st3 = foldRoles([...entries(), mk(PLAIN, role(R_MOD, 'Mod', ['invite', 'mentionRoles'], 2, true))], OWN);
  assert.equal(st3.roles.get(R_MOD)?.mentionable, false);
});

test('who may mention a role: the owner always; others need the power, and the role mentionable unless they stand as high as it', () => {
  const st = foldRoles(entries(), OWN);
  const v = rolesView(st, OWN);
  for (const f of [(by: string, r: string) => mayMentionRole(st, by, r), (by: string, r: string) => mayMentionRoleView(v, by, r)]) {
    assert.equal(f(OWN, R_ADMIN), true);
    assert.equal(f(OWN, EVERYONE), true);
    assert.equal(f(ADM, R_MOD), true, 'above, with the power');
    assert.equal(f(ADM, EVERYONE), true);
    assert.equal(f(MODR, R_MOD), true, 'holds it');
    assert.equal(f(MODR, R_ADMIN), false, 'Admin is not mentionable by lower roles');
    assert.equal(f(MODR, R_STAFF), true, 'Staff is mentionable by lower roles');
    assert.equal(f(PLAIN, R_STAFF), false, 'mentionable, but Staff has no power to mention roles');
    assert.equal(f(RAND, R_STAFF), false);
    assert.equal(f(RAND, EVERYONE), false);
    assert.equal(f(ADM, '0000dead'), false, 'a role that does not exist');
  }
});

test('a group with no owner is like a server: @everyone for all, no roles', () => {
  const st = foldRoles([], '');
  assert.equal(mayMentionRole(st, RAND, EVERYONE), true);
  assert.equal(mayMentionRole(st, RAND, R_MOD), false);
  assert.equal(mayMentionRoleView(undefined, RAND, EVERYONE), true);
});

function ctx(): MentionContext {
  const v = rolesView(foldRoles(entries(), OWN), OWN);
  return {
    roles: v,
    people: [
      { key: OWN, names: ['Olga'] }, { key: ADM, names: ['Ada', 'Ada L'] }, { key: MODR, names: ['Max'] }, { key: PLAIN, names: ['Pat'] }, { key: RAND, names: ['Ray Day'] }
    ]
  };
}

test('the text: names with spaces, roles, everyone and links are told apart; what is not allowed stays plain', () => {
  const c = ctx();
  const kinds = (text: string, by: string) => segments(text, by, c).filter(s => s.t === 'person' || s.t === 'role').map(s => `${s.t}:${s.s}`);
  assert.deepEqual(kinds('hi @Ray Day and @max!', ADM), ['person:@Ray Day', 'person:@max']);
  assert.deepEqual(kinds('@everyone @all @Admin @staff', OWN), ['role:@everyone', 'role:@all', 'role:@Admin', 'role:@staff']);
  assert.deepEqual(kinds('@everyone', RAND), [], 'no power: plain text');
  assert.deepEqual(kinds('@Admin', MODR), []);
  assert.deepEqual(deniedMentions('call @Admin and @Max and @all', MODR, c), ['@Admin']);
  assert.deepEqual(kinds('see https://x.test/@Max and mail a@Max.com', ADM), [], 'not inside a link, not in the middle of a word');
  assert.deepEqual(kinds('@Maxine', ADM), [], 'the name must not run on');
  assert.deepEqual(kinds('@Ada L', OWN), ['person:@Ada L']);
});

test('who is called: the person, the ones with the role, everybody; never the writer; a mention that was not allowed calls nobody', () => {
  const c = ctx();
  assert.equal(mentionsMe('hello @Pat', ADM, c, PLAIN), true);
  assert.equal(mentionsMe('hello @Pat', ADM, c, MODR), false);
  assert.equal(mentionsMe('@Staff look', MODR, c, PLAIN), true, 'Pat has Staff');
  assert.equal(mentionsMe('@Staff look', MODR, c, RAND), false);
  assert.equal(mentionsMe('@everyone', ADM, c, RAND), true);
  assert.equal(mentionsMe('@everyone', RAND, c, PLAIN), false, 'Ray may not call everyone');
  assert.equal(mentionsMe('@everyone', ADM, c, ADM), false, 'not the writer');
  assert.equal(mentionsMe('@Admin', PLAIN, c, ADM), false, 'Pat has no power to mention roles');
});

test('the list while typing: only what the writer may call', () => {
  const c = ctx();
  const names = (q: string, me: string) => mentionOptions(q, me, c).map(o => `${o.kind}:${o.insert}`);
  assert.deepEqual(names('', ADM).slice(0, 4), ['all:everyone', 'role:Admin', 'role:Mod', 'role:Staff']);
  assert.deepEqual(names('', RAND), ['person:Olga', 'person:Ada', 'person:Max', 'person:Pat'], 'no roles, no everyone, not themselves');
  assert.deepEqual(names('al', ADM), ['all:all']);
  assert.deepEqual(names('st', MODR), ['role:Staff']);
  assert.deepEqual(names('ad', MODR), ['person:Ada'], 'Admin is not for Mod to call, Ada is a person');
});
