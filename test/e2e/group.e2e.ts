// A group call between three instances of the built app, with no Mumble server and no public network: a small local DHT
// (four nodes) is started here and each instance is told to use it (Settings, Voice, Advanced: "DHT bootstrap nodes"), which also exercises that setting.
//   npm run build && npm run test:e2e:group
import { _electron as electron, type Page } from 'playwright-core';
import electronPath from 'electron';
import createTestnet from 'hyperdht/testnet.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
const tag = Date.now() % 100000;

// A small DHT of four local nodes (one bootstrap node alone cannot hold and look up the announcements friends make)
const net = await createTestnet(4);
const bootAddr = (net.bootstrap as { host: string; port: number }[]).map(b => `${b.host}:${b.port}`).join('\n');

async function launch() {
  const app = await electron.launch({
    executablePath: electronPath as unknown as string,
    args: [root, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'libertad-e2e-'))}`, '--ozone-platform=x11',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    env: env as Record<string, string>
  });
  const page = await app.firstWindow();
  page.on('console', m => { if (m.type() === 'error') console.log('[renderer]', m.text()); });
  await page.setViewportSize({ width: 1280, height: 800 });
  return { app, page };
}

// Identity wizard, then the local bootstrap node, then online for friends
async function setup(page: Page, name: string) {
  await page.getByRole('dialog', { name: 'Set up your identity' }).waitFor();
  await page.getByRole('button', { name: /Create a new identity/ }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Voice' }).click();
  await page.getByLabel(/DHT bootstrap nodes/).fill(bootAddr);
  await page.getByLabel(/DHT bootstrap nodes/).blur();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Go online' }).click();
  await page.getByRole('button', { name: 'Go offline' }).waitFor({ timeout: 60000 });
}

// The code another instance shows under View Code, without the dashes the grouping puts in
async function codeOf(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'View Code' }).click();
  const text = (await page.locator('.code').innerText()).replace(/[^0-9a-z]/gi, '');
  await page.getByRole('button', { name: 'Back' }).click();
  return text;
}
async function addFriend(page: Page, code: string, name: string) {
  await page.getByRole('button', { name: /^Add a Friend/ }).click();
  await page.getByLabel('Friend code').fill(code);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('button', { name: 'Back' }).click();
}

const A = await launch(), B = await launch(), C = await launch();
const names = { a: `ga-${tag}`, b: `gb-${tag}`, c: `gc-${tag}` };
try {
  await Promise.all([setup(A.page, names.a), setup(B.page, names.b), setup(C.page, names.c)]);

  // B and C ask A to be friends; A accepts both
  const aCode = await codeOf(A.page);
  await addFriend(B.page, aCode, names.a);
  await addFriend(C.page, aCode, names.a);
  // Requests are listed under Add a Friend
  await A.page.getByRole('button', { name: /^Add a Friend/ }).click();
  // Delivery goes through the DHT and retries, so it can take a while
  await A.page.getByRole('heading', { name: 'Friend requests (2)' }).waitFor({ timeout: 120000 });
  for (let i = 0; i < 2; i++) await A.page.getByRole('button', { name: 'Accept' }).first().click();
  await A.page.getByRole('button', { name: 'Back' }).click();
  for (const p of [A.page, B.page, C.page]) await p.getByText('Online', { exact: true }).first().waitFor({ timeout: 90000 });

  // A picks both friends and starts the group call; the first time there is the note about IP addresses
  await A.page.getByRole('button', { name: 'Group call' }).click();
  // On A both friends carry the same display name (the system user name every instance here has), so they are picked by position
  const picks = A.page.getByRole('checkbox', { name: /to the group call$/ });
  await picks.nth(1).waitFor();
  await picks.nth(0).check();
  await picks.nth(1).check();
  await A.page.getByRole('button', { name: /Start group call \(3\)/ }).click();
  const notice = A.page.getByRole('dialog', { name: 'Group call' });
  await notice.getByText(/relay sees your IP address/).waitFor();
  await notice.getByRole('button', { name: 'Join' }).click();

  // B and C hear it ring, see the note once, and join
  for (const p of [B.page, C.page]) {
    await p.getByRole('alertdialog', { name: /Group call/ }).waitFor({ timeout: 30000 });
    // The ringing button pulses, so Playwright never finds it still enough to click: its click event is sent directly
    await p.getByRole('button', { name: 'Join', exact: true }).dispatchEvent('click');
    await p.getByRole('dialog', { name: 'Group call' }).getByRole('button', { name: 'Join' }).click();
  }

  // Everyone is in a call of three, and the bar says who relays
  for (const p of [A.page, B.page, C.page]) {
    await p.getByRole('group', { name: /^Group call/ }).waitFor({ timeout: 60000 });
    await p.getByRole('group', { name: /^Group call/ }).hover();
    await p.getByRole('button', { name: 'People in the call' }).click();
    const panel = p.getByRole('group', { name: /^People in/ });
    await panel.locator('.members li').nth(2).waitFor({ timeout: 60000 });
    assert.equal(await panel.locator('.members li').count(), 3);
    // The line starts with an icon, so it is found by its class and the words in it, not by the start of its text
    await panel.locator('p.relay').filter({ hasText: /Relay: / }).waitFor();
    await panel.getByRole('button', { name: 'Close' }).click();
  }

  // Mute shows to the others
  await A.page.getByRole('group', { name: /^Group call/ }).hover();
  await A.page.getByRole('group', { name: /^Group call/ }).getByRole('button', { name: 'Mute', exact: true }).click();
  await B.page.getByRole('group', { name: /^Group call/ }).hover();
  await B.page.getByRole('button', { name: 'People in the call' }).click();
  await B.page.getByRole('group', { name: /^People in/ }).locator('li', { hasText: names.a }).getByTitle('Muted').waitFor({ timeout: 30000 });

  // C leaves; the call goes on for A and B
  await C.page.getByRole('group', { name: /^Group call/ }).hover();
  await C.page.getByRole('button', { name: 'Leave the call' }).click();
  await C.page.getByText('You left the call').waitFor();
  await B.page.getByRole('group', { name: /^People in/ }).locator('.members li').nth(1).waitFor();
  await B.page.waitForFunction(() => document.querySelectorAll('[aria-label^="People in"] .members li').length === 2, null, { timeout: 30000 });

  // A ends it for everyone
  await A.page.getByRole('group', { name: /^Group call/ }).hover();
  await A.page.getByRole('button', { name: 'People in the call' }).click();
  await A.page.getByRole('button', { name: 'End call' }).click();
  await A.page.getByRole('button', { name: 'End for everyone' }).click();
  await B.page.getByText(/The call ended/).waitFor({ timeout: 30000 });
  console.log('GROUP E2E PASSED');
} catch (e) {
  // What each window showed when it went wrong (E2E_SHOTS=/some/folder to choose where; default: the system temp folder)
  const dir = process.env.E2E_SHOTS || tmpdir();
  await Promise.allSettled([['a', A], ['b', B], ['c', C]].map(([k, inst]) => (inst as typeof A).page.screenshot({ path: path.join(dir, `group-e2e-${k}.png`) })));
  // The group-call picker, as the page has it
  console.log('Picker on A:', await A.page.evaluate(() => ({
    boxes: [...document.querySelectorAll<HTMLInputElement>('input.pick')].map(i => ({ checked: i.checked, disabled: i.disabled })),
    start: [...document.querySelectorAll('button')].filter(b => /Start group call/.test(b.textContent ?? '')).map(b => ({ text: b.textContent?.trim(), disabled: (b as HTMLButtonElement).disabled }))
  })).catch(() => 'not readable'));
  console.log(`Screenshots of the windows: ${path.join(dir, 'group-e2e-{a,b,c}.png')}`);
  throw e;
} finally {
  await Promise.allSettled([A.app.close(), B.app.close(), C.app.close()]);
  await net.destroy();
}
