// Makes the embedded YouTube player see a browser it trusts, and keeps it from picking video it cannot decode (see src/core/yt-compat.ts for why).
//
// How: the page's window is attached to through Chromium's debugging protocol with "auto attach", so every frame that lives in a process of
// its own (the player is one) is paused for a moment when it is created. Before it runs anything, the frame is given
//   - the user agent and client hints of Chrome (or Firefox), so what its scripts read agrees with what is sent with each request,
//   - a first script that adds what Electron's pages lack (window.chrome) and takes the codecs the decoder fails with out of what the
//     player is told it can play.
// The settings are read when a frame is created, so a change takes effect when the player is loaded again.
// A header rewrite for requests to YouTube's addresses is the fallback when the attach does not work (compatHeaders, called from
// youtube-account.ts, which owns the session's one header listener).
import { app, ipcMain, type WebContents } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_COMPAT, YT_FRAME_HOSTS, YT_HOSTS, chromeMeta, compatScript, firefoxAgent, identityHeaders, parseCompat,
  type ChromeMeta, type YtCompat, type YtIdentity
} from '../src/core/yt-compat.ts';

const file = () => path.join(app.getPath('userData'), 'youtube-player.json');
let compat: YtCompat = { ...DEFAULT_COMPAT };
// Set for one video by the player when what it has tried so far did not work; never saved
let tempIdentity: YtIdentity | null = null;

function load() {
  try { compat = parseCompat(JSON.parse(readFileSync(file(), 'utf8'))); } catch { compat = { ...DEFAULT_COMPAT }; }
}
function save() {
  try { writeFileSync(file(), JSON.stringify(compat)); } catch { /* the choice then lasts until the app closes */ }
}

const identity = (): YtIdentity => tempIdentity ?? compat.identity;

let meta: ChromeMeta | null = null;
const chrome = (): ChromeMeta => meta ??= chromeMeta(app.userAgentFallback, {
  os: process.platform, arch: process.arch, chromeVersion: process.versions.chrome, osRelease: os.release()
});

// ─── Stream trouble: the video servers refusing or dropping what the player asks for ───
// A refused stream (403) is the usual look of a player that failed YouTube's check. Aborted requests are normal (the player cancels
// what it no longer needs), so they are not counted.
const errors: number[] = [];
export function noteMediaError(): void {
  const now = Date.now();
  errors.push(now);
  while (errors.length && now - errors[0] > 60000) errors.shift();
}
export function recentMediaErrors(withinMs: number): number {
  const now = Date.now();
  return errors.filter(t => now - t <= withinMs).length;
}

// ─── Fallback: the same story in the request headers ───
export function compatHeaders(url: string, h: Record<string, string>): void {
  let host = '';
  try { host = new URL(url).hostname; } catch { return; }
  if (!YT_HOSTS.test(host)) return;
  identityHeaders(identity(), h, chrome(), process.platform);
}

// ─── The frames ───
const log = (...a: unknown[]) => { try { console.log('[yt-compat]', ...a); } catch { /* no console */ } };
let reported = 0;

interface Attached { targetInfo?: { type?: string; url?: string; targetId?: string }; sessionId?: string; waitingForDebugger?: boolean }

async function dress(wc: WebContents, t: Attached): Promise<void> {
  const sessionId = t.sessionId;
  if (!sessionId || wc.isDestroyed()) return;
  const send = (method: string, params: object = {}) => wc.debugger.sendCommand(method, params, sessionId);
  try {
    const url = t.targetInfo?.url ?? '';
    let host = '';
    try { host = new URL(url).hostname; } catch { /* no address yet */ }
    const isFrame = t.targetInfo?.type === 'iframe';
    // Only the player's frame (or one that has no address yet): nothing else in the app is touched
    const ours = isFrame && (host ? YT_FRAME_HOSTS.test(host) : (url === '' || url === 'about:blank'));
    const who = identity();
    // The Page domain is switched on for every frame that was paused: a frame resumed without it was seen never to load its page
    if (isFrame) await send('Page.enable');
    if (ours && (who !== 'off' || compat.codecs !== 'off')) {
      if (who === 'chrome') {
        const m = chrome();
        await send('Emulation.setUserAgentOverride', { userAgent: m.userAgent, platform: m.platform, userAgentMetadata: m.metadata });
      } else if (who === 'firefox') {
        await send('Emulation.setUserAgentOverride', { userAgent: firefoxAgent(process.platform), platform: chrome().platform });
      }
      await send('Page.addScriptToEvaluateOnNewDocument', { source: compatScript(who, compat.codecs, chrome()), runImmediately: true });
      if (reported++ < 12) log('player frame dressed as', who, 'codecs', compat.codecs, host || '(no address yet)');
    }
  } catch (e) {
    if (reported++ < 12) log('could not dress a frame:', (e as Error).message);
  } finally {
    // Always let the frame go on, whatever happened above (it was paused when it was created)
    if (t.waitingForDebugger) { try { await wc.debugger.sendCommand('Runtime.runIfWaitingForDebugger', {}, sessionId); } catch { /* gone */ } }
  }
}

async function connect(wc: WebContents) {
  if (wc.isDestroyed()) return;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  } catch (e) { log('could not attach to a window:', (e as Error).message); return; }
  try {
    await wc.debugger.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  } catch (e) { log('auto attach failed:', (e as Error).message); }
}

function watchWindow(wc: WebContents) {
  // Registered once; the connection itself is made again whenever something else let go of the debugger (the memory trim does)
  wc.debugger.on('message', (_e, method, params: Attached) => {
    if (method === 'Target.attachedToTarget') void dress(wc, params);
  });
  wc.debugger.on('detach', () => { if (!wc.isDestroyed()) setTimeout(() => { void connect(wc); }, 250); });
  void connect(wc);
}

// Call once the app is ready, before the first window opens
export function registerYoutubeCompat() {
  load();
  app.on('web-contents-created', (_e, wc) => {
    // The app's own windows (main and pop-outs), not the developer tools or a sign-in page
    if (wc.getType() === 'window') watchWindow(wc);
  });
  ipcMain.handle('yt:compat', () => ({ ...compat, effective: identity() }));
  ipcMain.handle('yt:setCompat', (_e, next: unknown) => { compat = parseCompat({ ...compat, ...(next as object) }); save(); return { ...compat, effective: identity() }; });
  // One video only: the player tries the other identity after what it did first did not help (null puts it back)
  ipcMain.handle('yt:compatTry', (_e, who: unknown) => {
    tempIdentity = who === 'chrome' || who === 'firefox' || who === 'off' ? who : null;
    return { ...compat, effective: identity() };
  });
}
