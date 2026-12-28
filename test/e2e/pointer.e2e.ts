// Pointing at a shared screen (Shift + right mouse button) between two instances of the built app on a real Mumble server.
//   npm run build && MUMBLE_TEST_HOST=localhost:64739 npm run test:e2e:pointer
import { _electron as electron, type Page } from 'playwright-core';
import electronPath from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const target = process.env.MUMBLE_TEST_HOST;
if (!target) {
  console.log('MUMBLE_TEST_HOST not set, skipping');
  process.exit(0);
}
const [host, port] = target.split(':');
const root = path.resolve(import.meta.dirname, '../..');
const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
const tag = Date.now() % 100000;

// display: the two run on screens of their own, as two computers would (POINT_DISPLAYS=":91,:92")
async function launch(display?: string) {
  const app = await electron.launch({
    executablePath: electronPath as unknown as string,
    args: [root, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'libertad-e2e-'))}`, '--ozone-platform=x11',
      ...(process.env.REAL ? [] : ['--use-fake-device-for-media-stream=device-count=2']), ...(process.env.REAL ? [] : ['--use-fake-ui-for-media-stream'])],
    env: { ...env, ...(display && { DISPLAY: display }) } as Record<string, string>
  });
  const page = await app.firstWindow();
  page.on('console', m => { if (m.text().includes('[share]')) console.log('LOG', m.text()); if (m.type() === 'error') console.log('[renderer]', m.text()); });
  await page.setViewportSize({ width: 1280, height: 800 });
  return { app, page };
}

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

const [aliceScreen, bobScreen] = (process.env.POINT_DISPLAYS ?? '').split(',');
const alice = await launch(aliceScreen);
const bob = await launch(bobScreen);
const aliceName = `point-a-${tag}`, bobName = `point-b-${tag}`;
// The pointer windows of the sharer, as the main process has them
const windows = () => alice.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
  .filter(w => w.webContents.getURL().startsWith('data:text/html')).map(w => ({ ...w.getBounds(), visible: w.isVisible() })));
try {
  await join(alice.page, aliceName);
  await join(bob.page, bobName);

  // TWO=1: the sharer's screen is two monitors side by side (set up with xrandr --setmonitor, which capture sees). The
  // app is told the same, as Xvfb does not report them to it, and has to find the shared one in the picture
  // DIFF=1: the other monitor is said to have another size, so the size alone settles it and no square comes up
  await alice.app.evaluate(({ app }) => {
    (globalThis as any).opened = 0;
    app.on('browser-window-created', () => { (globalThis as any).opened++; });
  });
  if (process.env.TWO) await alice.app.evaluate(({ screen }, differ) => {
    const one = screen.getPrimaryDisplay(), half = one.bounds.width / 2;
    const list = [0, 1].map(i => ({ ...one, id: 101 + i, bounds: { x: i * half, y: 0, width: half, height: one.bounds.height } }));
    if (differ) list[1].bounds.width = 1280;
    screen.getAllDisplays = () => list as typeof one[];
  }, !!process.env.DIFF);
  await alice.page.getByRole('button', { name: 'Share your screen' }).first().click();
  await alice.page.getByRole('button', { name: 'Continue' }).click();
  const picker = alice.page.getByRole('dialog', { name: 'Share your screen' });
  for (let i = 0; i < 6 && !(await picker.locator('.sources button').count()); i++) {
    await Promise.race([picker.locator('.sources button').first().waitFor({ timeout: 40000 }), picker.getByText('Nothing found').waitFor({ timeout: 40000 })]).catch(() => {});
    if (await picker.getByText('Nothing found').count()) await picker.getByRole('button', { name: 'Refresh' }).click();
  }
  // SCREEN=n: the nth screen of the list, and the pointer is expected on that display
  const nth = Number(process.env.SCREEN ?? 0);
  await picker.locator('.sources button').nth(nth).click();
  await alice.page.waitForFunction(() => (document.querySelector('.preview video') as HTMLVideoElement | null)?.videoWidth! > 0, null, { timeout: 15000 });
  await picker.getByRole('button', { name: 'Start sharing' }).click();
  // ASK=1: the squares are too faint to be read (picom), so the person is asked: click the button on the shared screen
  if (process.env.ASK) {
    let asked: Page[] = [];
    for (let i = 0; i < 100 && asked.length < 2; i++) {
      await alice.page.waitForTimeout(100);
      asked = [];
      for (const w of alice.app.windows()) if (await w.getByText('I am sharing this screen').count().catch(() => 0)) asked.push(w);
    }
    assert.equal(asked.length, 2, 'a button on each screen');
    for (const w of asked) if (await w.getByText(`Screen ${nth + 1}.`).count().catch(() => 0)) await w.getByText('I am sharing this screen').click({ noWaitAfter: true }).catch(() => {});
    console.log('ok: asked which screen, and answered');
  } else await alice.page.waitForTimeout(3000);

  await bob.page.locator(".stage .tile", { hasText: aliceName }).click();
  await bob.page.getByRole('button', { name: 'Continue' }).click();
  // A share may offer to pass the stream between viewers: SWARM=1 takes that route, otherwise straight from the sharer
  const offer = bob.page.getByRole('button', { name: process.env.SWARM ? 'Allow' : 'Watch directly' });
  await offer.waitFor({ timeout: 10000 }).then(() => offer.click()).catch(() => {});
  await bob.page.waitForFunction(() => (document.querySelector('.spot video') as HTMLVideoElement | null)?.videoWidth! > 0, null, { timeout: 30000 });
  await bob.page.waitForTimeout(1500);

  // Where a fraction of the picture is on Bob's page
  const spot = (fx: number, fy: number) => bob.page.evaluate(([fx, fy]) => {
    const v = document.querySelector('.spot video') as HTMLVideoElement, r = v.getBoundingClientRect();
    const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight), w = v.videoWidth * k, h = v.videoHeight * k;
    return { x: r.left + (r.width - w) / 2 + fx * w, y: r.top + (r.height - h) / 2 + fy * h };
  }, [fx, fy]);
  const marker = alice.page.locator('.spot [data-pointer]');

  // A plain right click still opens the stream's menu
  const mid = await spot(0.5, 0.5);
  await bob.page.mouse.click(mid.x, mid.y, { button: 'right' });
  await bob.page.getByRole('menuitem', { name: 'Stats for nerds' }).waitFor();
  await bob.page.keyboard.press('Escape');
  await bob.page.mouse.click(5, 5);
  await bob.page.getByRole('menuitem', { name: 'Stats for nerds' }).waitFor({ state: 'detached' });
  assert.equal(await marker.count(), 0);
  console.log('ok: a plain right click is the menu, not a pointer');

  // What goes over the viewer's own connection to the sharer (the server route is only for those without one)
  await bob.page.evaluate(() => {
    const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, d: any) => void;
    RTCDataChannel.prototype.send = function (this: RTCDataChannel, d: any) { if (this.label === 'point') (window as any).pointSends = ((window as any).pointSends ?? 0) + 1; send.call(this, d); };
  });
  await bob.page.keyboard.down('Shift');
  await bob.page.mouse.move(mid.x, mid.y);
  await bob.page.mouse.down({ button: 'right' });
  await marker.waitFor({ state: 'attached' });
  assert.equal(await marker.innerText(), bobName);
  assert.equal(await bob.page.getByRole('menuitem', { name: 'Stats for nerds' }).count(), 0, 'no menu');
  const target = await spot(0.25, 0.75);
  await bob.page.mouse.move(target.x, target.y, { steps: 8 });
  await alice.page.waitForTimeout(600);
  const at = await alice.page.evaluate(() => {
    const m = document.querySelector('.spot [data-pointer]')!.getBoundingClientRect();
    const v = document.querySelector('.spot video') as HTMLVideoElement, r = v.getBoundingClientRect();
    const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight), w = v.videoWidth * k, h = v.videoHeight * k;
    return { x: (m.left - r.left - (r.width - w) / 2) / w, y: (m.top - r.top - (r.height - h) / 2) / h };
  });
  assert.ok(Math.abs(at.x - 0.25) < 0.01 && Math.abs(at.y - 0.75) < 0.01, JSON.stringify(at));
  assert.ok(await bob.page.evaluate(() => (window as any).pointSends >= 2), 'sent over the data channel');
  console.log('ok: the sharer sees the pointer and the name where the viewer points', JSON.stringify(at));

  // On the sharer's real screen: the arrow's tip (6, 26 in its window) at the same fraction of the display
  const opened = await alice.app.evaluate(() => (globalThis as any).opened);
  console.log('windows opened so far:', opened);
  if (process.env.DIFF) assert.equal(opened, 1, 'only the pointer window: no squares');
  const display = await alice.app.evaluate(({ screen }, n) => screen.getAllDisplays()[n].bounds, nth);
  const shown = await windows();
  if (shown.length !== 1) console.log('WINDOWS', JSON.stringify(shown));
  assert.equal(shown.length, 1, 'one pointer window (and no probe square left behind)');
  assert.ok(shown[0].visible);
  assert.ok(shown[0].width <= 228 && shown[0].height <= 52, 'no larger than the name and the arrow');
  assert.ok(Math.abs(shown[0].x + 6 - (display.x + 0.25 * display.width)) <= 4 && Math.abs(shown[0].y + 26 - (display.y + 0.75 * display.height)) <= 4, JSON.stringify({ shown, display }));
  console.log('ok: a pointer window is on the screen at that place', JSON.stringify(shown[0]));

  // No controls on the viewer's picture while pointing
  const controls = await bob.page.evaluate(() => [...document.querySelectorAll('.spot .pic .hud, .spot .pic .corner')].map(e => getComputedStyle(e).visibility));
  assert.ok(controls.length > 0 && controls.every(v => v === 'hidden'), JSON.stringify(controls));
  console.log('ok: the picture controls stay away while pointing');

  // A picture of the sharer's whole screen, with the pointer window on it
  if (process.env.SHOTS_DIR && aliceScreen) {
    // A light desktop behind the pointer, so that anything see-through or left over around it would show
    const types = execFileSync('sh', ['-c', `for w in $(xwininfo -display ${aliceScreen} -root -tree | grep -oE '0x[0-9a-f]+'); do xprop -display ${aliceScreen} -id $w _NET_WM_WINDOW_TYPE 2>/dev/null; done | grep -c _NET_WM_WINDOW_TYPE_DOCK || true`]).toString().trim();
    console.log('dock windows while pointing:', types);
    execFileSync('xsetroot', ['-display', aliceScreen, '-solid', '#e8e8e8']);
    await alice.page.waitForTimeout(800);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-video_size', '1600x1000', '-i', aliceScreen, '-frames:v', '1', `${process.env.SHOTS_DIR}/screen.png`]);
  }

  // Held still past the expiry: it stays
  await bob.page.waitForTimeout(5000);
  assert.equal(await marker.count(), 1);
  if (process.env.SHOTS_DIR) {
    await alice.page.screenshot({ path: `${process.env.SHOTS_DIR}/sharer.png` });
    await bob.page.screenshot({ path: `${process.env.SHOTS_DIR}/viewer.png` });
  }

  await bob.page.mouse.up({ button: 'right' });
  await bob.page.keyboard.up('Shift');
  await marker.waitFor({ state: 'detached' });
  await alice.page.waitForTimeout(300);
  assert.equal((await windows()).length, 0);
  assert.equal(await bob.page.getByRole('menuitem', { name: 'Stats for nerds' }).count(), 0, 'no menu after letting go');
  console.log('ok: letting go removes it');

  // Letting go of Shift first ends it too, and stopping the share clears a pointer that is up
  await bob.page.keyboard.down('Shift');
  await bob.page.mouse.move(mid.x, mid.y);
  await bob.page.mouse.down({ button: 'right' });
  await marker.waitFor({ state: 'attached' });
  await bob.page.keyboard.up('Shift');
  await marker.waitFor({ state: 'detached' });
  await bob.page.mouse.up({ button: 'right' });
  await bob.page.keyboard.down('Shift');
  await bob.page.mouse.down({ button: 'right' });
  await marker.waitFor({ state: 'attached' });
  await alice.page.getByRole('button', { name: /Stop sharing your screen/ }).first().click();
  await alice.page.waitForTimeout(800);
  assert.equal((await windows()).length, 0);
  console.log('ok: Shift let go and the end of the share both clear it');
} catch (e) {
  if (process.env.SHOTS_DIR) { await alice.page.screenshot({ path: `${process.env.SHOTS_DIR}/fail-a.png` }); await bob.page.screenshot({ path: `${process.env.SHOTS_DIR}/fail-b.png` }); }
  throw e;
} finally {
  await alice.app.close();
  await bob.app.close();
}
