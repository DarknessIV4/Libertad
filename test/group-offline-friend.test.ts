// A member of a saved group who is my friend is still known as one while they are offline (after a restart nobody has said hello yet):
// the friend's call key is kept in the friend list, so the group shows their name, picture and card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FriendStore } from '../electron/p2p-core.ts';
import { idleGroups } from '../electron/group-hub.ts';

const K = (c: string) => c.repeat(64);

test('the call key of a friend survives a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'libertad-ck-'));
  const file = path.join(dir, 'friends.json');
  const a = new FriendStore(file);
  await a.load();
  a.data.friends.push({ key: K('a'), name: 'Ghalib', status: 'friend', callKey: K('b') });
  await a.save();
  const b = new FriendStore(file);
  await b.load();
  assert.equal(b.data.friends[0].callKey, K('b'));
});

test('an idle saved group shows offline members who are friends as friends', () => {
  const rec = { id: 'g', name: 'G', createdAt: 1, readAt: 0, people: { members: [{ key: K('b'), name: 'old' }, { key: K('c'), name: 'Stranger' }] } };
  const store = { groups: new Map([['g', rec]]), messages: () => [] } as never;
  const [g] = idleGroups(store, K('s'), k => (k === K('b') ? K('a') : undefined), f => (f === K('a') ? 'Ghalib' : ''));
  const friend = g.members.find(m => m.key === K('b'))!;
  assert.equal(friend.friend, K('a'));
  assert.equal(friend.name, 'Ghalib');
  assert.equal(friend.online, false);
  assert.equal(g.members.find(m => m.key === K('c'))!.friend, undefined);
});

test('a member with exactly the name of one friend is shown as that friend until their call key is known', () => {
  const rec = { id: 'g', name: 'G', createdAt: 1, readAt: 0, people: { members: [{ key: K('b'), name: 'ghalib' }, { key: K('c'), name: 'Naif' }, { key: K('d'), name: 'Naif' }] } };
  const store = { groups: new Map([['g', rec]]), messages: () => [] } as never;
  const friends = [{ key: K('a'), name: 'Ghalib', status: 'friend' }, { key: K('e'), name: 'Naif', status: 'friend' }];
  const [g] = idleGroups(store, K('s'), () => undefined, f => friends.find(x => x.key === f)?.name ?? '', friends);
  assert.equal(g.members.find(m => m.key === K('b'))!.friend, K('a'));
  // two members called Naif: nobody is guessed
  assert.equal(g.members.find(m => m.key === K('c'))!.friend, undefined);
  assert.equal(g.members.find(m => m.key === K('d'))!.friend, undefined);
});
