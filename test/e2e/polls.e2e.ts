// Polls in server chats between two instances of the built app on a real Mumble server: a voice channel, a text channel
// (with someone who joins later) and a direct message.
//   npm run build && MUMBLE_TEST_HOST=localhost:64739 MUMBLE_SUPERUSER_PASSWORD=pw node test/e2e/polls.e2e.ts
import { _electron as electron, type Page } from 'playwright-core';
import electronPath from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCodec } from '../../src/core/proto.ts';
import { MumbleClient } from '../../src/core/client.ts';
import type { Transport } from '../../src/core/transport.ts';
import { TEXT_MARK } from '../../src/core/text-signal.ts';
import { openTls } from '../../electron/tls-transport.ts';
import { generateIdentity } from '../../electron/identity.ts';

const target = process.env.MUMBLE_TEST_HOST;
const password = process.env.MUMBLE_SUPERUSER_PASSWORD;
if (!target || !password) {
  console.log('MUMBLE_TEST_HOST or MUMBLE_SUPERUSER_PASSWORD not set, skipping');
  process.exit(0);
}
const [host, port] = target.split(':');
const root = path.resolve(import.meta.dirname, '../..');
const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
const tag = Date.now() % 100000;

// SuperUser makes the text channel
function superUser(): Promise<MumbleClient> {
  const id = generateIdentity('SuperUser');
  const client = new MumbleClient(createCodec());
  const t: Transport = { onData: null, onClose: null, send: b => conn.send(b), close: () => conn.close() };
  const conn = openTls(host, Number(port), id.certPem, id.keyPem, { onSecure: () => {}, onData: c => t.onData?.(c), onClose: r => t.onClose?.(r) });
  client.connect(t, { username: 'SuperUser', password, os: 'test' });
  return new Promise((res, rej) => { client.on('synced', () => res(client)); client.on('close', rej); });
}

async function launch(dir = mkdtempSync(path.join(tmpdir(), 'libertad-e2e-'))) {
  const app = await electron.launch({
    executablePath: electronPath as unknown as string,
    args: [root, `--user-data-dir=${dir}`, '--ozone-platform=x11'],
    env: env as Record<string, string>
  });
  const page = await app.firstWindow();
  page.on('console', m => { if (m.type() === 'error') console.log('[renderer]', m.text()); });
  await page.setViewportSize({ width: 1280, height: 800 });
  return { app, page, dir };
}

// Identity wizard, then connect; the username comes from the identity
async function join(page: Page, name: string) {
  await page.getByRole('dialog', { name: 'Set up your identity' }).waitFor();
  await page.getByRole('button', { name: /Create a new identity/ }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByTitle('Add a server').click();
  await page.getByLabel('Address').fill(host);
  await page.getByLabel('Port').fill(port);
  await page.getByLabel('Username').fill(name);
  await page.getByRole('button', { name: 'Save and connect' }).click();
  await page.getByText(/Connected/).first().waitFor();
}

const card = (page: Page, q: string) => page.getByRole('group', { name: `Poll: ${q}` });
const has = (page: Page, q: string, text: string) => card(page, q).getByText(text).first().waitFor();

async function makePoll(page: Page, q: string, opts: string[], { multi = true, hide = false } = {}) {
  await page.getByRole('button', { name: 'Attach' }).click();
  await page.getByRole('menuitem', { name: 'Poll' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create poll' });
  await dialog.getByLabel('Question').fill(q);
  for (const [i, o] of opts.entries()) await dialog.getByLabel(`Option ${i + 1}`, { exact: true }).fill(o);
  if (!multi) await dialog.getByText('Allow multiple answers').click();
  if (hide) await dialog.getByText('Hide voter names').click();
  await dialog.getByRole('button', { name: 'Send poll' }).click();
  await dialog.waitFor({ state: 'detached' });
}

const admin = await superUser();
const notes = `polls-${tag}`;
admin.createChannel(0, notes, { description: TEXT_MARK });
const alice = await launch();
const bob = await launch();
let carol: Awaited<ReturnType<typeof launch>> | undefined;
const a = `poll-a-${tag}`, b = `poll-b-${tag}`;
try {
  await join(alice.page, a);
  await join(bob.page, b);

  // Voice channel, one answer only: vote, change, take back
  await makePoll(alice.page, 'Tea & <coffee>?', ['Tea', 'Coffee'], { multi: false });
  await has(bob.page, 'Tea & <coffee>?', 'Select one');
  const radio = (page: Page, o: string) => card(page, 'Tea & <coffee>?').getByRole('radio', { name: new RegExp(`^${o}`) });
  await radio(bob.page, 'Tea').click();
  await has(alice.page, 'Tea & <coffee>?', '1 person voted');
  await has(alice.page, 'Tea & <coffee>?', b);
  await radio(alice.page, 'Coffee').click();
  await has(bob.page, 'Tea & <coffee>?', '2 people voted');
  await radio(bob.page, 'Coffee').click();
  await alice.page.waitForFunction(() => document.querySelector('.poll .opt:nth-of-type(1)') && [...document.querySelectorAll('.poll .count')].map(e => e.textContent?.trim()[0]).join() === '0,2');
  await radio(bob.page, 'Coffee').click();
  await has(alice.page, 'Tea & <coffee>?', '1 person voted');
  console.log('ok: voice channel poll; vote, change and take back reach the other side');

  // Text channel, several answers, names hidden
  const open = async (page: Page) => {
    await page.locator('.channel', { hasText: notes }).locator('.name').click();
    await page.locator('.chat h1', { hasText: notes }).waitFor();
  };
  await open(alice.page);
  await open(bob.page);
  await makePoll(alice.page, 'Days?', ['Fri', 'Sat', 'Sun'], { hide: true });
  await card(bob.page, 'Days?').getByRole('checkbox', { name: /^Fri/ }).click();
  await has(bob.page, 'Days?', '1 person voted');
  await card(bob.page, 'Days?').getByRole('checkbox', { name: /^Sun/ }).click();
  await has(alice.page, 'Days?', '1 person voted');
  await alice.page.waitForFunction(() => document.body.innerText.includes('Days?'));
  assert.equal(await card(alice.page, 'Days?').locator('.who').count(), 0, 'names hidden');
  console.log('ok: text channel poll with several answers and hidden names');

  // Someone who connects later gets the poll with its votes
  carol = await launch();
  await join(carol.page, `poll-c-${tag}`);
  await open(carol.page);
  await has(carol.page, 'Days?', '1 person voted');
  assert.equal(await card(carol.page, 'Days?').locator('.count', { hasText: /^1/ }).count(), 2);
  await card(carol.page, 'Days?').getByRole('checkbox', { name: /^Sat/ }).click();
  await has(alice.page, 'Days?', '2 people voted');
  console.log('ok: a later joiner sees the votes and can vote');
  if (process.env.SHOTS_DIR) await carol.page.screenshot({ path: path.join(process.env.SHOTS_DIR, 'server-poll.png') });

  // Direct message
  await alice.page.locator('.channel', { hasText: notes }).waitFor();
  await alice.page.locator('.sidebar .row.user', { hasText: b }).dblclick();
  await alice.page.locator('.chat h1', { hasText: b }).waitFor();
  await makePoll(alice.page, 'Just us?', ['Yes', 'No']);
  await bob.page.locator('.sidebar .row.user', { hasText: a }).dblclick();
  await card(bob.page, 'Just us?').getByRole('checkbox', { name: /^Yes/ }).click();
  await has(alice.page, 'Just us?', '1 person voted');
  console.log('ok: direct message poll');

  // After a restart with nobody else there to ask, the text channel poll and its votes come from this computer's storage
  await bob.app.close();
  await carol.app.close();
  carol = undefined;
  await alice.page.waitForTimeout(2000);
  await alice.app.close();
  const again = await launch(alice.dir);
  alice.app = again.app;
  await again.page.getByRole('button', { name: host }).first().click();
  await open(again.page);
  await has(again.page, 'Days?', '2 people voted');
  console.log('ok: votes are kept across a restart');
} finally {
  await alice.app.close();
  await bob.app.close().catch(() => {});
  await carol?.app.close().catch(() => {});
  admin.removeChannel([...admin.channels.values()].find(c => c.name === notes)?.id ?? -1);
  setTimeout(() => process.exit(), 500);
}
