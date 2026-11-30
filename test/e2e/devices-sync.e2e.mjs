// Syncing two linked devices with the real page code and a real WebRTC connection between two pages of one browser; the backend calls are stubbed.
//   CHROMIUM=/path/to/chrome node test/e2e/devices-sync.e2e.mjs   (CHROMIUM is only needed when playwright has no browser of its own)
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import assert from 'node:assert/strict';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const server = await createServer({ root, server: { port: 5188, strictPort: true }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });

// A 1x1 picture, in two colors, as data URLs
const PNG_RED = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const PNG_BLUE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';

async function open(name, friends) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log(`[${name}] page error:`, e.message));
  const imported = [];
  await page.exposeFunction('__imported', t => { imported.push(t); });
  await page.addInitScript(({ friends }) => {
    window.libertadNative = {
      identities: {
        list: async () => ({ identities: [{ id: 'id1', name: 'Test', fingerprint: 'AA:BB', isDefault: true, cert: {} }], setupDone: true }),
        exportBundle: async () => JSON.stringify({ friends, profiles: {} }),
        importBundle: async (_id, text) => { await window.__imported(text); const n = JSON.parse(text).friends.length; return { added: n, pictures: 0, skipped: [], removed: 0, removedKeys: [] }; }
      },
      devices: { state: async () => ({ self: null, devices: [], running: false, error: '' }), onState: () => () => {}, onLine: () => () => {} },
      p2p: undefined
    };
  }, { friends });
  await page.goto('http://localhost:5188/test/e2e/devices-harness.html');
  await page.waitForFunction(() => document.title === 'ready');
  return { page, imported };
}

try {
  const A = await open('desktop', [{ key: 'a'.repeat(64), name: 'Alice' }]);
  const B = await open('phone', [{ key: 'b'.repeat(64), name: 'Bob' }]);
  const ev = (side, fn, arg) => side.page.evaluate(fn, arg);

  // The desktop: newer avatar, older banner, no card. The phone: older avatar, newer banner, and a profile card the desktop never had.
  await ev(A, ([r, t]) => window.h.setSlot('avatar', 'png', r, t), [PNG_RED, 2000]);
  await ev(A, () => window.h.setSlot('banner', 'color', '#112233', 1000));
  await ev(B, ([b, t]) => window.h.setSlot('avatar', 'png', b, t), [PNG_BLUE, 1000]);
  await ev(B, () => window.h.setSlot('banner', 'color', '#445566', 3000));
  await ev(B, ([b, t]) => window.h.setSlot('profile', 'png', b, t), [PNG_BLUE, 500]);
  // The phone removed its user card on purpose after the desktop set one
  await ev(A, () => window.h.setSlot('card', 'color', '#abcdef', 100));
  await ev(B, () => window.h.clearSlot('card', 900));
  const avatarBefore = await ev(A, () => window.h.slot('avatar'));

  // The two pages reach each other through the "permanent connection", which here is a pipe through this script
  await A.page.exposeFunction('__signal', async line => { await B.page.evaluate(l => window.h.deliver(l), line); return true; });
  await B.page.exposeFunction('__signal', async line => { await A.page.evaluate(l => window.h.deliver(l), line); return true; });

  await ev(A, () => window.h.start('initiator', 'sync0001'));
  const done = async side => { await side.page.waitForFunction(() => { const o = window.h.outcome(); return o.result || o.failure; }, null, { timeout: 40000 }); return ev(side, () => window.h.outcome()); };
  const [oa, ob] = await Promise.all([done(A), done(B)]);
  assert.equal(oa.failure, '', `desktop failed: ${oa.failure}`);
  assert.equal(ob.failure, '', `phone failed: ${ob.failure}`);

  // Friends: each got the other's, and only that
  assert.equal(A.imported.length, 1); assert.equal(B.imported.length, 1);
  assert.equal(JSON.parse(A.imported[0]).friends[0].name, 'Bob');
  assert.equal(JSON.parse(B.imported[0]).friends[0].name, 'Alice');
  assert.equal(oa.result.here.friends, 1); assert.equal(oa.result.there.friends, 1);
  assert.equal(ob.result.here.friends, 1); assert.equal(ob.result.there.friends, 1);

  // Profile: the newer of each slot is on both devices
  const slots = async side => ({ avatar: await ev(side, () => window.h.slot('avatar')), banner: await ev(side, () => window.h.slot('banner')), profile: await ev(side, () => window.h.slot('profile')), card: await ev(side, () => window.h.slot('card')) });
  const sa = await slots(A), sb = await slots(B);
  assert.equal(sa.avatar.at, 2000); assert.equal(sb.avatar.at, 2000, 'the newer avatar went to the phone');
  assert.equal(sa.avatar.size, sb.avatar.size); assert.equal(sa.avatar.size, avatarBefore.size);
  assert.equal(sa.banner.color, '#445566'); assert.equal(sb.banner.color, '#445566'); assert.equal(sa.banner.at, 3000, 'the newer banner went to the desktop');
  assert.equal(sa.profile.kind, 'file'); assert.equal(sa.profile.size > 0, true, 'a card the desktop never had was added');
  // The phone removed its user card (t=900) after the desktop set one (t=100): the later change, the removal, wins on both
  assert.equal(sb.card.kind, 'none'); assert.equal(sa.card.kind, 'none'); assert.equal(sa.card.at, 900);
  console.log('stages seen on the desktop:', await ev(A, () => window.h.progress));
  console.log('sync result (desktop):', JSON.stringify(oa.result));

  // A second sync changes nothing
  await ev(B, () => window.h.reset());
  await ev(A, () => window.h.start('initiator', 'sync0002'));
  await ev(B, () => window.h.reset());
  const [oa2, ob2] = await Promise.all([done(A), done(B)]);
  assert.equal(oa2.failure + ob2.failure, '');
  assert.deepEqual([oa2.result.here.profile, ob2.result.here.profile], [0, 0], 'nothing new the second time');

  // Options: the phone syncs friends only, without their pictures, and not its profile
  await ev(B, () => window.h.setOptions({ enabled: true, profile: false, friends: true, friendCards: false }));
  await ev(A, () => window.h.setSlot('banner', 'color', '#999999', 9000));
  await ev(B, () => window.h.reset());
  await ev(A, () => window.h.start('initiator', 'sync0003'));
  const [oa3, ob3] = await Promise.all([done(A), done(B)]);
  assert.equal(oa3.failure + ob3.failure, '');
  assert.equal((await ev(B, () => window.h.slot('banner'))).color, '#445566', 'the phone has the profile off: its banner is not replaced');
  assert.equal((await ev(A, () => window.h.slot('banner'))).color, '#999999', 'and sends none of its own');
  assert.equal(ob3.result.here.profile, 0);
  console.log('OK');
} finally {
  await browser.close();
  await server.close();
}
