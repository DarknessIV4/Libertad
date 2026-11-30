import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); }
};
const { load, loadList, save } = await import('../src/lib/storage.ts');

test('a saved list comes back as a list with loadList (the "Sync on startup" devices)', () => {
  save('libertad.deviceAutoSync', ['key-a', 'key-b']);
  assert.deepEqual(loadList<string>('libertad.deviceAutoSync'), ['key-a', 'key-b']);
  assert.deepEqual(loadList<string>('nothing-saved'), []);
});

test('load() is for objects: it turns a saved list into an object, which is why lists must use loadList', () => {
  save('list', ['x']);
  assert.equal(Array.isArray(load<unknown>('list', [])), false);
});
