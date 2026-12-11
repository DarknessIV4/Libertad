import { BrowserWindow, ipcMain, shell } from 'electron';
import { readSaved, removeSaved, verifyLogin, writeSaved } from './opensubtitles-com.ts';
import { cleanLogin, findApiKeys, OS_CONSUMERS, OS_SITE, parseLogin } from '../src/core/opensubtitles-login.ts';

// The OpenSubtitles.com login of the desktop app (see src/core/opensubtitles-login.ts for why it is a key plus a login). The
// state the page sees has no password in it.
const state = async () => {
  const c = await readSaved();
  return { signedIn: !!c, username: c?.username ?? '' };
};

// Checks the login with the API and keeps it only when the API accepts it
async function save(input: unknown): Promise<Awaited<ReturnType<typeof state>> & { error?: string }> {
  const c = cleanLogin(input as object);
  if (!c) return { ...(await state()), error: 'The API key looks wrong (it is 20 to 64 letters and digits), or the username or password is empty.' };
  const why = await verifyLogin(c);
  if (why) return { ...(await state()), error: why };
  try { await writeSaved(c); } catch (e) { return { ...(await state()), error: `Could not keep the login: ${(e as Error).message}` }; }
  return state();
}

// The in-app window: the site's own sign-in, then the page that lists the account's API keys, which the window reads for the
// person (best effort: the page may change). The window has a session of its own, apart from the app's pages.
let win: BrowserWindow | null = null;
function openWindow(parent: BrowserWindow | null): Promise<{ keys: string[] }> {
  if (win && !win.isDestroyed()) { win.focus(); return Promise.resolve({ keys: [] }); }
  return new Promise(resolve => {
    const w = win = new BrowserWindow({
      width: 560, height: 760, parent: parent ?? undefined, autoHideMenuBar: true, title: 'OpenSubtitles API keys', backgroundColor: '#ffffff',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'persist:opensubtitles-signin' }
    });
    let keys: string[] = [];
    let sent = false;
    w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
    // After signing in the site shows its home page: take the person to the keys page once
    w.webContents.on('did-navigate', (_e, url) => {
      if (sent || w.isDestroyed()) return;
      try {
        const u = new URL(url);
        if (/(^|\.)opensubtitles\.com$/.test(u.hostname) && !/login|register|forgot|captcha/i.test(u.pathname) && !/consumers/.test(u.pathname)) { sent = true; void w.loadURL(OS_CONSUMERS).catch(() => {}); }
      } catch { /* leave it */ }
    });
    const scan = setInterval(async () => {
      if (w.isDestroyed() || !/consumers/.test(w.webContents.getURL())) return;
      try {
        const found = findApiKeys(String(await w.webContents.executeJavaScript('document.body ? document.body.innerText : ""')));
        if (found.length) { keys = found; w.close(); }
      } catch { /* the page is loading */ }
    }, 1500);
    w.on('closed', () => { clearInterval(scan); win = null; resolve({ keys }); });
    void w.loadURL(OS_SITE).catch(() => {});
  });
}

export function registerOpensubtitlesAccount(mainWindow: () => BrowserWindow | null) {
  ipcMain.handle('osub:account', () => state());
  ipcMain.handle('osub:save', (_e, c: unknown) => save(c));
  ipcMain.handle('osub:paste', async (_e, text: unknown) => {
    const c = typeof text === 'string' ? parseLogin(text) : null;
    return c ? save(c) : { ...(await state()), error: 'Could not find the API key, username and password in that text. Use the JSON of opensubtitles.json, "name: value" lines, or three lines in that order.' };
  });
  // Only the two pages of the site this is about, never an address from the page
  ipcMain.handle('osub:openSite', async (_e, which: unknown) => { await shell.openExternal(which === 'consumers' ? OS_CONSUMERS : OS_SITE); });
  ipcMain.handle('osub:window', () => openWindow(mainWindow()));
  ipcMain.handle('osub:signOut', async () => { await removeSaved(); return state(); });
}
