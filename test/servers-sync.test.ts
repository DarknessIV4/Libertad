import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeServers, serversFromWire, serversToWire, type SyncServer } from '../src/core/servers-sync.ts';
import { GroupStore, groupIdOf, newGroupSecret, type GroupRecord } from '../electron/group-store.ts';
import { exportGroupsText, importGroupsText } from '../electron/group-sync.ts';

const srv = (id: string, at: number, over: Partial<SyncServer> = {}): SyncServer => ({ id, label: id, host: `${id}.example.com`, port: 64738, username: 'me', password: 'pw', at, ...over });
const none = () => undefined;

test('a server only the other device has is added; the identity travels as a fingerprint', () => {
  const wire = serversFromWire(serversToWire([srv('b', 5, { identityId: 'x' })], {}, id => (id === 'x' ? 'ab'.repeat(20) : '')))!;
  assert.equal(wire.servers[0].fingerprint, 'ab'.repeat(20));
  const r = mergeServers([srv('a', 1)], {}, wire, fp => (fp === 'ab'.repeat(20) ? 'local' : undefined));
  assert.deepEqual(r.servers.map(s => s.id), ['a', 'b']);
  assert.equal(r.servers[1].identityId, 'local');
  assert.equal(r.change.added, 1);
});

test('the newest save wins and the local order stays', () => {
  const wire = serversFromWire(serversToWire([srv('a', 9, { label: 'new' }), srv('b', 1)], {}, () => ''))!;
  const r = mergeServers([srv('b', 2), srv('a', 3)], {}, wire, none);
  assert.deepEqual(r.servers.map(s => s.id), ['b', 'a']);
  assert.equal(r.servers[1].label, 'new');
  assert.equal(r.change.updated, 1);
});

test('removals: later than the save removes, earlier does not, and a removed server is not brought back', () => {
  const gone = serversFromWire({ servers: [], gone: [{ id: 'a', at: 10 }, { id: 'b', at: 2 }] })!;
  const r = mergeServers([srv('a', 5), srv('b', 5)], {}, gone, none);
  assert.deepEqual(r.servers.map(s => s.id), ['b']);
  assert.equal(r.gone.a, 10);
  const back = serversFromWire(serversToWire([srv('a', 5)], {}, () => ''))!;
  const r2 = mergeServers([], { a: 10 }, back, none);
  assert.equal(r2.servers.length, 0);
  const newer = serversFromWire(serversToWire([srv('a', 20)], {}, () => ''))!;
  assert.equal(mergeServers([], { a: 10 }, newer, none).servers.length, 1);
});

test('the same server added by hand on both devices is kept once; bad input is dropped', () => {
  const wire = serversFromWire(serversToWire([srv('other', 5, { host: 'a.example.com' })], {}, () => ''))!;
  assert.equal(mergeServers([srv('a', 1)], {}, wire, none).servers.length, 1);
  const bad = serversFromWire({ servers: [{ id: 'x y', host: 'h', port: 1 }, { id: 'ok', host: '', port: 1 }, { id: 'p', host: 'h', port: 70000 }, { id: 'good', host: 'h', port: 1, icon: 'javascript:1' }], gone: [] })!;
  assert.deepEqual(bad.servers.map(s => s.id), ['good']);
  assert.equal(bad.servers[0].icon, undefined);
  assert.equal(serversFromWire({ nope: 1 }), null);
});

async function store(): Promise<GroupStore> { return new GroupStore(await fs.mkdtemp(path.join(os.tmpdir(), 'libertad-gsync-'))); }
function record(createdAt: number, name = 'Crew'): GroupRecord {
  const secret = newGroupSecret();
  return { id: groupIdOf(secret), name, secret: Buffer.from(secret).toString('hex'), createdAt, people: { members: [], gone: [] }, readAt: 0 };
}

test('groups: added on the other device, and not again once removed later', async () => {
  const a = await store(), b = await store();
  const g = record(1000);
  a.put(g);
  const r = await importGroupsText(b, exportGroupsText(a, true));
  assert.equal(r.added, 1);
  assert.equal(b.groups.get(g.id)?.name, 'Crew');
  // removed on b, then a syncs again: it stays removed
  await b.remove(g.id, 5000);
  assert.equal((await importGroupsText(b, exportGroupsText(a, true))).added, 0);
  // and b's removal reaches a
  const back = await importGroupsText(a, exportGroupsText(b, true));
  assert.equal(back.removed, 1);
  assert.equal(a.groups.size, 0);
  assert.equal(a.gone.get(g.id), 5000);
});

test('groups: joined again after the removal stays; the first transfer passes no removals; bad input is refused', async () => {
  const a = await store(), b = await store();
  const g = record(9000);
  a.put(g);
  await b.markGone(g.id, 5000);
  assert.equal((await importGroupsText(b, exportGroupsText(a, false))).added, 1);
  const c = await store();
  c.put(record(100));
  await b.remove(g.id, 20000);
  assert.equal((await importGroupsText(c, exportGroupsText(b, false))).removed, 0);
  await assert.rejects(importGroupsText(c, 'nope'), /did not arrive/);
  const tampered = JSON.parse(exportGroupsText(a, false));
  tampered.groups[0].id = '0'.repeat(32);
  assert.equal((await importGroupsText(await store(), JSON.stringify(tampered))).added, 0);
});

test('removed groups are remembered after a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'libertad-gsync-'));
  const a = new GroupStore(dir);
  const g = record(1);
  a.put(g);
  await a.remove(g.id, 777);
  const again = new GroupStore(dir);
  await again.load();
  assert.equal(again.gone.get(g.id), 777);
});
