import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_UPDATE_URL, MAX_PROVIDERS, cleanProviderList, cleanUpdateUrl, normalizeProviderUrl, parseProviderInput, providerName, resolveUpdateSource } from '../src/core/addons.ts';

test('provider links: https only, manifest.json and trailing slashes dropped', () => {
  assert.equal(normalizeProviderUrl('https://example.com/manifest.json'), 'https://example.com');
  assert.equal(normalizeProviderUrl('  https://example.com/a/b/  '), 'https://example.com/a/b');
  assert.equal(normalizeProviderUrl('stremio://example.com/x/manifest.json'), 'https://example.com/x');
  assert.equal(normalizeProviderUrl('https://example.com/x?y=1#z'), 'https://example.com/x');
  for (const bad of ['', 'example', 'http://example.com', 'ftp://example.com', 'javascript:alert(1)', 'https://user:pw@example.com', 'https://exa mple.com', 'https://localhost', 5, null])
    assert.equal(normalizeProviderUrl(bad), null, String(bad));
});

test('a provider list is cleaned: bad entries out, each link once, a limit', () => {
  assert.deepEqual(cleanProviderList(['https://a.example/manifest.json', 'nope', 'https://a.example', 'https://b.example']), ['https://a.example', 'https://b.example']);
  assert.deepEqual(cleanProviderList('x'), []);
  assert.equal(cleanProviderList(Array.from({ length: 50 }, (_, i) => `https://h${i}.example`)).length, MAX_PROVIDERS);
  assert.equal(providerName('https://www.a.example/x'), 'a.example');
});

test('the updates link: a GitHub repository becomes its latest-release API address', () => {
  const api = 'https://api.github.com/repos/DarknessIV4/Libertad/releases/latest';
  assert.equal(resolveUpdateSource(DEFAULT_UPDATE_URL), api);
  assert.equal(resolveUpdateSource(''), api);
  assert.equal(resolveUpdateSource('github.com/DarknessIV4/Libertad/'), api);
  assert.equal(resolveUpdateSource('https://github.com/DarknessIV4/Libertad.git'), api);
  assert.equal(resolveUpdateSource('https://github.com/DarknessIV4/Libertad/releases'), api);
  assert.equal(resolveUpdateSource('https://updates.example.com/latest.json'), 'https://updates.example.com/latest.json');
  for (const bad of ['http://example.com/x', 'https://github.com/only-owner', 'https://exa mple.com', 'javascript:alert(1)', 'https://localhost/x'])
    assert.equal(resolveUpdateSource(bad), null, bad);
  assert.equal(cleanUpdateUrl('  https://github.com/a/b '), 'https://github.com/a/b');
  assert.equal(cleanUpdateUrl('nonsense'), '');
});

test('the add box: every comma is one provider, spaces around it are trimmed', () => {
  const r = parseProviderInput('https://a.example ,https://b.example/manifest.json,  https://c.example , nope,https://a.example,, https://x.example', ['https://x.example']);
  assert.deepEqual(r.added, ['https://a.example', 'https://b.example', 'https://c.example']);
  assert.deepEqual(r.bad, ['nope']);
  assert.deepEqual(r.duplicate, ['https://a.example', 'https://x.example']);
  assert.equal(r.full, false);
  assert.equal(parseProviderInput(Array.from({ length: 60 }, (_, i) => `https://h${i}.example`).join(','), []).added.length, MAX_PROVIDERS);
});

test('the add box: the Torrentio all-providers link keeps its own commas', () => {
  const all = 'https://torrentio.strem.fun/providers=yts,eztv,1337x,nyaasi';
  assert.deepEqual(parseProviderInput(all, []).added, [all]);
  assert.deepEqual(parseProviderInput(`${all}, https://b.example,https://c.example/providers=a,b`, []).added, [all, 'https://b.example', 'https://c.example/providers=a,b']);
  assert.deepEqual(parseProviderInput('https://a.example, nope', []).bad, ['nope']);
  assert.deepEqual(parseProviderInput('https://a.example , b', []).bad, ['b']);
});

import { addonsFromWire, addonsToWire, mergeAddons, cleanAddonTimes, type AddonsState } from '../src/core/addons.ts';
const st = (providers: string[], times: Record<string, number>, updatesUrl = DEFAULT_UPDATE_URL, updatesAt = 0): AddonsState => ({ providers, times, updatesUrl, updatesAt });
const A = 'https://a.example', B = 'https://b.example', C = 'https://c.example';

test('add-ons sync: the newest change of each provider wins, removals included', () => {
  // This device removed A at 300; the other added B at 200 and still has A (added at 100)
  const mine = st([], { [A]: 300 });
  const theirs = st([A, B], { [A]: 100, [B]: 200 });
  const r = mergeAddons(mine, theirs);
  assert.deepEqual(r.state.providers, [B]);
  assert.equal(r.state.times[A], 300, 'the removal is remembered');
  assert.deepEqual(r.change, { added: 1, removed: 0, updates: false });
  // The other way round: the device that still has A is told about the later removal
  const back = mergeAddons(theirs, mine);
  assert.deepEqual(back.state.providers, [B]);
  assert.deepEqual(back.change, { added: 0, removed: 1, updates: false });
  // Added again after the removal: it comes back
  assert.deepEqual(mergeAddons(mine, st([A], { [A]: 400 })).state.providers, [A]);
});

test('add-ons sync: both devices end the same, ties lose nothing, unknown items are kept', () => {
  const x = st([A], { [A]: 50 }, 'https://github.com/o/x', 10);
  const y = st([], { [A]: 50, [C]: 70 }, 'https://github.com/o/y', 10);
  const xy = mergeAddons(x, y).state, yx = mergeAddons(y, x).state;
  assert.deepEqual([...xy.providers].sort(), [...yx.providers].sort());
  assert.deepEqual(xy.providers, [A], 'at the same time a provider that is there beats a removal');
  assert.equal(xy.updatesUrl, yx.updatesUrl, 'the same updates link is picked on both');
  // Something only this device has is left alone; legacy providers (no time) are taken by the other device
  assert.deepEqual(mergeAddons(st([A], {}), st([], {})).state.providers, [A]);
  assert.deepEqual(mergeAddons(st([], {}), st([A, B], {})).state.providers, [A, B]);
});

test('add-ons sync: the updates link follows the newest change', () => {
  const r = mergeAddons(st([], {}, DEFAULT_UPDATE_URL, 100), st([], {}, 'https://github.com/o/fork', 200));
  assert.equal(r.state.updatesUrl, 'https://github.com/o/fork');
  assert.equal(r.change.updates, true);
  assert.equal(mergeAddons(st([], {}, 'https://github.com/o/fork', 300), st([], {}, DEFAULT_UPDATE_URL, 200)).state.updatesUrl, 'https://github.com/o/fork');
});

test('add-ons on the wire: removals are marked, bad entries and far-future times are dropped or limited', () => {
  const wire = addonsToWire(st([B], { [B]: 5, [A]: 9 }, 'https://github.com/o/r', 7));
  assert.deepEqual(wire.providers, [{ url: B, at: 5 }, { url: A, at: 9, removed: true }]);
  const back = addonsFromWire(wire)!;
  assert.deepEqual(back.providers, [B]);
  assert.equal(back.times[A], 9);
  assert.equal(addonsFromWire({ nope: 1 }), null);
  const now = 1_000_000;
  const hostile = addonsFromWire({ providers: [{ url: 'http://bad', at: 1 }, { url: A, at: 9e15 }], updatesUrl: 'nonsense', updatesAt: 5 }, now)!;
  assert.deepEqual(hostile.providers, [A]);
  assert.equal(hostile.times[A], now + 86_400_000);
  assert.equal(hostile.updatesUrl, DEFAULT_UPDATE_URL);
  assert.equal(hostile.updatesAt, 0);
  assert.deepEqual(cleanAddonTimes({ [A]: 5, bad: 6, [B]: 'x' }), { [A]: 5, [B]: 0 });
});
