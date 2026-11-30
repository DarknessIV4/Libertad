// Removing a friend removes everything kept about them, and a sync of the person's devices passes the removal on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FriendStore, ProfileStore, purgeFriend } from '../electron/p2p-core.ts';
import { exportBundleText, importBundleText } from '../electron/pair-core.ts';

const K = (c: string) => c.repeat(64);
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

async function device() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'libertad-rm-'));
  const book = new FriendStore(path.join(dir, 'friends.json'));
  await book.load();
  const kept = new ProfileStore(path.join(dir, 'profiles'));
  return { dir, book, kept };
}
const befriend = (b: FriendStore, key: string, name: string, at: number, hash = '') => b.data.friends.push({ key, name, status: 'friend', at, ...(hash && { hash }) });
const sync = async (from: Awaited<ReturnType<typeof device>>, to: Awaited<ReturnType<typeof device>>) =>
  importBundleText(to.book, to.kept, await exportBundleText(from.book, from.kept, true, true), K('f'));

test('purging a friend removes the entry, the request and the friend code, and notes when', () => {
  const d = { friends: [{ key: K('a'), name: 'A', status: 'friend' as const, hash: 'H1' }], requests: [{ key: K('a'), name: 'A', hash: 'H1' }], blocked: [], removed: [], acceptRequests: true, sent: [{ hash: 'H1', nonce: 'n', at: 1 }, { hash: 'H2', nonce: 'm', at: 1 }] };
  purgeFriend(d, K('a'), 500);
  assert.equal(d.friends.length, 0); assert.equal(d.requests.length, 0);
  assert.deepEqual(d.sent.map(s => s.hash), ['H2'], 'only their code goes');
  assert.deepEqual(d.removed, [{ key: K('a'), at: 500 }]);
});

test('a removal reaches the other device, with the whole folder of the friend', async () => {
  const a = await device(), b = await device();
  try {
    for (const x of [a, b]) { befriend(x.book, K('1'), 'Eve', 100); await x.kept.save(K('1'), { text: 'hi', slots: {} }, { avatar: PNG }); }
    assert.equal(await fs.stat(path.join(b.dir, 'profiles', K('1'))).then(() => true), true);
    // A removes Eve (what P2p.removeFriend does)
    purgeFriend(a.book.data, K('1'), 1000); await a.kept.remove(K('1'));
    const r = await sync(a, b);
    assert.equal(r.removed, 1); assert.deepEqual(r.removedKeys, [K('1')]);
    assert.equal(b.book.data.friends.length, 0);
    await assert.rejects(fs.stat(path.join(b.dir, 'profiles', K('1'))), 'their pictures and cards are gone from disk too');
    assert.deepEqual(b.book.data.removed, [{ key: K('1'), at: 1000 }], 'and B passes it on to a third device');
    // The other way round does not bring her back
    const back = await sync(b, a);
    assert.equal(back.added, 0); assert.equal(a.book.data.friends.length, 0);
  } finally { await fs.rm(a.dir, { recursive: true, force: true }); await fs.rm(b.dir, { recursive: true, force: true }); }
});

test('a friend added again after the removal stays, and is not removed by the old removal', async () => {
  const a = await device(), b = await device();
  try {
    befriend(b.book, K('2'), 'Bob', 100);
    purgeFriend(a.book.data, K('2'), 1000);
    befriend(b.book, K('3'), 'x', 1);
    b.book.data.friends = b.book.data.friends.filter(f => f.key !== K('3'));
    // B met Bob again after A removed him: B's entry is newer than the removal
    b.book.data.friends.find(f => f.key === K('2'))!.at = 2000;
    const r = await sync(a, b);
    assert.equal(r.removed, 0); assert.equal(b.book.data.friends.length, 1);
    // ...and A, which gets him from B, takes him back and forgets the removal
    const back = await sync(b, a);
    assert.equal(back.added, 1); assert.equal(a.book.data.friends.length, 1);
    assert.deepEqual(a.book.data.removed, []);
  } finally { await fs.rm(a.dir, { recursive: true, force: true }); await fs.rm(b.dir, { recursive: true, force: true }); }
});

test('without a sync (the first transfer by QR code) nothing is removed and removals are not sent', async () => {
  const a = await device(), b = await device();
  try {
    befriend(b.book, K('4'), 'Dan', 100);
    purgeFriend(a.book.data, K('4'), 1000);
    const text = await exportBundleText(a.book, a.kept, true);
    assert.equal(JSON.parse(text).removed, undefined);
    const r = await importBundleText(b.book, b.kept, text, K('f'));
    assert.equal(r.removed, 0); assert.equal(b.book.data.friends.length, 1);
  } finally { await fs.rm(a.dir, { recursive: true, force: true }); await fs.rm(b.dir, { recursive: true, force: true }); }
});

test('removals survive a restart of the app', async () => {
  const a = await device();
  try {
    purgeFriend(a.book.data, K('5'), 777);
    befriend(a.book, K('6'), 'Fay', 55);
    await a.book.save();
    const again = new FriendStore(path.join(a.dir, 'friends.json'));
    await again.load();
    assert.deepEqual(again.data.removed, [{ key: K('5'), at: 777 }]);
    assert.equal(again.data.friends[0]!.at, 55);
  } finally { await fs.rm(a.dir, { recursive: true, force: true }); }
});
