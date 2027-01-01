// The viewers' pointers on the host's real screen: one small window each (green arrow, name above) that lets every click
// through, placed over the screen or window being shared. Small windows rather than one covering the screen, so nothing
// else on it is affected. Windows and macOS keep them out of the screen capture (setContentProtection); Linux has no way
// to, so there the viewers see them in the stream too.
import { BrowserWindow, screen, type DesktopCapturerSource, type Rectangle } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

// Where the arrow's tip is in the window. The window is no larger than the name and the arrow: a compositor that blurs
// behind see-through windows (KDE) would otherwise show a box around them
const HEIGHT = 49, TIP_X = 6, TIP_Y = 26, ARROW_WIDTH = 24;
// The name's tag, and the arrow's outline in its own 18x24 drawing (the same numbers draw it and cut the window out)
const TAG_HEIGHT = 21, TAG_RADIUS = 8;
const ARROW: [number, number][] = [[1, 1], [1, 20], [6, 15.5], [9.2, 23], [13.2, 21.3], [10, 14], [17, 14]];
// A page that stops talking (reload, crash) does not leave a pointer on the screen
const STALE_MS = 6000;
// How often the place of a shared window is asked for while somebody points at it
const RECT_MS = 500;
const MAX_POINTERS = 8;

export interface ShownPointer {
  id: number; name: string; x: number; y: number;
  sourceId: string;
  // What the capture says it is, and its size: the only clues when the system's own picker chose (Wayland)
  surface: string; width: number; height: number;
  // The display the probe found in the picture (0: not found)
  display: number;
}

interface Mark { win: BrowserWindow; width: number; ready: boolean; name: string; timer: ReturnType<typeof setTimeout>; last: ShownPointer }
const marks = new Map<number, Mark>();

let windowRect: { key: string; rect: Rectangle | null } = { key: '', rect: null };
let rectTimer: ReturnType<typeof setInterval> | null = null;
let asking = false;

// Physical pixels (Windows, X11) to the units windows are placed in
const toDip = (r: Rectangle): Rectangle => {
  if (process.platform === 'win32') return screen.screenToDipRect(null, r);
  const k = screen.getPrimaryDisplay().scaleFactor || 1;
  return { x: r.x / k, y: r.y / k, width: r.width / k, height: r.height / k };
};

// One PowerShell that stays: compiling the call takes a second, too slow to do for every question
let helper: ChildProcessWithoutNullStreams | null = null;
let waiting: ((line: string) => void) | null = null;
const PS = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class LW {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Ri, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out R r, int s);
}
"@
[void][LW]::SetProcessDPIAware()
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $h = [IntPtr][long]$line; $r = New-Object LW+R
  $ok = (-not [LW]::IsIconic($h)) -and (([LW]::DwmGetWindowAttribute($h, 9, [ref]$r, 16) -eq 0) -or [LW]::GetWindowRect($h, [ref]$r))
  if ($ok) { [Console]::Out.WriteLine("$($r.L) $($r.T) $($r.Ri - $r.L) $($r.B - $r.T)") } else { [Console]::Out.WriteLine("-") }
}`;
function askWindows(handle: string): Promise<Rectangle | null> {
  if (!helper) {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PS, 'utf16le').toString('base64')], { windowsHide: true });
    let buffer = '';
    child.stdout.on('data', d => {
      buffer += d;
      const at = buffer.indexOf('\n');
      if (at < 0) return;
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      waiting?.(line);
      waiting = null;
    });
    const gone = () => { if (helper === child) helper = null; waiting?.('-'); waiting = null; };
    child.on('error', gone);
    child.on('exit', gone);
    child.stdin.on('error', () => {});
    helper = child;
  }
  return new Promise(resolve => {
    const done = (line: string) => {
      clearTimeout(limit);
      const [x, y, width, height] = line.split(' ').map(Number);
      resolve(Number.isFinite(height) && width > 0 && height > 0 ? toDip({ x, y, width, height }) : null);
    };
    const limit = setTimeout(() => { waiting = null; resolve(null); }, 5000);
    waiting = done;
    helper!.stdin.write(`${handle}\n`);
  });
}

const run = (cmd: string, args: string[]) => new Promise<string>(resolve =>
  execFile(cmd, args, { timeout: 3000 }, (error, out) => resolve(error ? '' : String(out))));

async function askX11(id: string): Promise<Rectangle | null> {
  const out = await run('xwininfo', ['-id', id]);
  if (!/Map State: IsViewable/.test(out)) return null;
  const get = (label: string) => Number(new RegExp(`${label}:\\s+(-?\\d+)`).exec(out)?.[1] ?? NaN);
  const r = { x: get('Absolute upper-left X'), y: get('Absolute upper-left Y'), width: get('Width'), height: get('Height') };
  return Number.isFinite(r.x + r.y) && r.width > 0 && r.height > 0 ? toDip(r) : null;
}

async function askMac(id: string): Promise<Rectangle | null> {
  // 8: kCGWindowListOptionIncludingWindow
  const out = await run('osascript', ['-l', 'JavaScript', '-e',
    `ObjC.import('CoreGraphics'); const a = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(8, ${id}))); a.length && a[0].kCGWindowIsOnscreen ? JSON.stringify(a[0].kCGWindowBounds) : ''`]);
  try {
    const b = JSON.parse(out) as { X: number; Y: number; Width: number; Height: number };
    return { x: b.X, y: b.Y, width: b.Width, height: b.Height };
  } catch { return null; }
}

async function refreshWindow(sourceId: string): Promise<void> {
  const id = /^window:(\d+):/.exec(sourceId)?.[1];
  if (!id || asking) return;
  asking = true;
  try {
    // Our own window is asked directly
    const own = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.getMediaSourceId().split(':')[1] === id);
    const rect = own ? (own.isVisible() && !own.isMinimized() ? own.getBounds() : null)
      : process.platform === 'win32' ? await askWindows(id)
      : process.platform === 'darwin' ? await askMac(id) : await askX11(id);
    windowRect = { key: sourceId, rect };
    for (const m of marks.values()) place(m, sources, wayland);
  } finally { asking = false; }
}

// The rectangle of what is shared, or null when it cannot be known (the pointer then only shows in the app's preview)
function target(p: ShownPointer, found: DesktopCapturerSource[], onWayland: boolean): Rectangle | null {
  const displays = screen.getAllDisplays();
  if (onWayland) {
    // The system's picker does not say which screen it gave: the page looked for it in the picture (probeScreens)
    const found = displays.find(d => d.id === p.display);
    if (found) return found.bounds;
    return displays.length === 1 && p.surface === 'monitor' ? displays[0].bounds : null;
  }
  if (p.sourceId.startsWith('window:')) return windowRect.key === p.sourceId ? windowRect.rect : null;
  if (!p.sourceId.startsWith('screen:')) return null;
  const source = found.find(s => s.id === p.sourceId);
  const byId = displays.find(d => String(d.id) === source?.display_id);
  if (byId) return byId.bounds;
  if (displays.length === 1) return displays[0].bounds;
  // Linux can leave display_id empty; the screens are then listed in the displays' order
  const index = found.filter(s => s.id.startsWith('screen:')).findIndex(s => s.id === p.sourceId);
  return displays[index]?.bounds ?? null;
}

// Goes to libertad.log: where a pointer was put, or why it was not. Once for each capture and place, not for every move
let report: (line: string) => void = () => {};
export const setPointerLog = (fn: (line: string) => void): void => { report = fn; };
const reported = new Set<string>();
function note(key: string, line: string): void {
  if (reported.has(key)) return;
  reported.add(key);
  report(line);
}

let sources: DesktopCapturerSource[] = [];
let wayland = false;

const escape = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const page = (name: string) => `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden;background:transparent">
<div id="tag" style="position:absolute;left:0;top:0;box-sizing:border-box;height:${TAG_HEIGHT}px;width:max-content;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 8px;border-radius:${TAG_RADIUS}px;background:#15803d;color:#fff;font:600 12px/17px system-ui,sans-serif">${escape(name)}</div>
<svg width="18" height="24" viewBox="0 0 18 24" style="position:absolute;left:${TIP_X - 1}px;top:${TIP_Y - 1}px"><path d="M${ARROW.map(p => p.join(' ')).join('L')}Z" fill="#22c55e" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

// The window cut to what is drawn, a row of pixels at a time: the rounded tag, and the arrow with its white edge
function outline(tagWidth: number): Rectangle[] {
  const rows: Rectangle[] = [];
  for (let y = 0; y < TAG_HEIGHT; y++) {
    const into = Math.max(0, TAG_RADIUS - (y + 0.5), y + 0.5 - (TAG_HEIGHT - TAG_RADIUS));
    const inset = Math.round(TAG_RADIUS - Math.sqrt(TAG_RADIUS ** 2 - into ** 2));
    rows.push({ x: inset, y, width: tagWidth - 2 * inset, height: 1 });
  }
  for (let y = 0; y < 24; y++) {
    const at = y + 0.5, cross: number[] = [];
    ARROW.forEach(([x1, y1], i) => {
      const [x2, y2] = ARROW[(i + 1) % ARROW.length];
      if ((y1 <= at) !== (y2 <= at)) cross.push(x1 + (at - y1) / (y2 - y1) * (x2 - x1));
    });
    cross.sort((a, b) => a - b);
    for (let i = 0; i + 1 < cross.length; i += 2) {
      const from = Math.floor(cross[i]) - 1, to = Math.ceil(cross[i + 1]) + 1;
      rows.push({ x: TIP_X - 1 + from, y: TIP_Y - 1 + y, width: to - from, height: 1 });
    }
  }
  return rows;
}

function makeMark(p: ShownPointer): Mark {
  const win = new BrowserWindow({
    width: ARROW_WIDTH, height: HEIGHT, show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
    // Forced blur (KWin's Better Blur) fills a window's whole rectangle, shape or not. It leaves docks alone.
    ...(process.platform === 'linux' ? { type: 'dock' as const } : {}),
    // The page has no script of its own; ours asks it how wide the name came out
    webPreferences: { sandbox: true }
  });
  win.setIgnoreMouseEvents(true);
  if (process.platform !== 'linux') win.setContentProtection(true);
  try {
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  } catch { /* not supported here */ }
  const m: Mark = { win, width: ARROW_WIDTH, ready: false, name: p.name, timer: setTimeout(() => {}, 0), last: p };
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(p.name))}`)
    .then(() => win.webContents.executeJavaScript('Math.ceil(document.getElementById("tag").getBoundingClientRect().width)'))
    .then((tag: number) => {
      if (win.isDestroyed()) return;
      m.width = Math.max(tag, ARROW_WIDTH);
      m.ready = true;
      place(m, sources, wayland);
      if (process.platform !== 'darwin') win.setShape(outline(tag));
    })
    .catch(() => {});
  return m;
}

function place(m: Mark, found: DesktopCapturerSource[], onWayland: boolean): void {
  if (m.win.isDestroyed() || !m.ready) return;
  const p = m.last, rect = target(p, found, onWayland);
  if (!rect) {
    note(`none ${p.sourceId} ${p.surface} ${p.display}`, `not shown on the desktop: the shared place is unknown (source ${p.sourceId.split(':')[0] || 'none'}, surface ${p.surface || 'unknown'}, display ${p.display}, ${screen.getAllDisplays().length} display(s), wayland ${onWayland})`);
    m.win.hide();
    return;
  }
  m.win.setBounds({ x: Math.round(rect.x + p.x * rect.width - TIP_X), y: Math.round(rect.y + p.y * rect.height - TIP_Y), width: m.width, height: HEIGHT });
  if (!m.win.isVisible()) { m.win.showInactive(); m.win.moveTop(); }
  note(`shown ${p.sourceId} ${JSON.stringify(rect)}`, `placed in ${JSON.stringify(rect)}, window ${JSON.stringify(m.win.getBounds())}, visible ${m.win.isVisible()}`);
}

export function showPointer(p: ShownPointer, found: DesktopCapturerSource[], onWayland: boolean): void {
  sources = found;
  wayland = onWayland;
  let m = marks.get(p.id);
  if (m && (m.name !== p.name || m.win.isDestroyed())) { hidePointer(p.id); m = undefined; }
  if (!m) {
    if (marks.size >= MAX_POINTERS) return;
    m = makeMark(p);
    marks.set(p.id, m);
  }
  clearTimeout(m.timer);
  m.timer = setTimeout(() => hidePointer(p.id), STALE_MS);
  m.last = p;
  if (!onWayland && p.sourceId.startsWith('window:') && !rectTimer) {
    void refreshWindow(p.sourceId);
    rectTimer = setInterval(() => void refreshWindow(p.sourceId), RECT_MS);
  }
  place(m, found, onWayland);
}

export function hidePointer(id: number): void {
  const m = marks.get(id);
  if (!m) return;
  marks.delete(id);
  clearTimeout(m.timer);
  if (!m.win.isDestroyed()) m.win.destroy();
  if (!marks.size && rectTimer) {
    clearInterval(rectTimer);
    rectTimer = null;
    windowRect = { key: '', rect: null };
  }
}

// Which screen is being shared, when nothing says: a square in the middle of each display, first in one colour, then in
// another while the page watches the middle of the captured picture. A shared window shows neither. Each display has
// its own pair of opposite colours.
const PROBE_COLOURS = ['#ff00ff', '#00ffff', '#ffff00', '#00ff00', '#ff0000', '#0000ff'];
const PROBE_OTHER = ['#00ff00', '#ff0000', '#0000ff', '#ff00ff', '#00ffff', '#ffff00'];
let probes: BrowserWindow[] = [];
let probeLimit: ReturnType<typeof setTimeout> | null = null;

function closeProbes(): void {
  for (const w of probes) if (!w.isDestroyed()) w.destroy();
  probes = [];
  if (probeLimit) clearTimeout(probeLimit);
  probeLimit = null;
}

// A small window of the app's own in the middle of a display
function centred(d: Electron.Display, width: number, height: number, html: string, background: string): BrowserWindow {
  const bounds = { x: Math.round(d.bounds.x + (d.bounds.width - width) / 2), y: Math.round(d.bounds.y + (d.bounds.height - height) / 2), width, height };
  const win = new BrowserWindow({ ...bounds, show: false, frame: false, hasShadow: false, resizable: false, focusable: false, skipTaskbar: true,
    alwaysOnTop: true, backgroundColor: background, webPreferences: { sandbox: true, javascript: false } });
  probes.push(win);
  // Shown once it has painted something: an empty window is drawn dark and see-through by some compositors
  const painted = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden;background:${background}">${html}`)}`).catch(() => {}).then(() => {
    if (win.isDestroyed()) return;
    win.showInactive();
    win.setBounds(bounds);
    win.moveTop();
  });
  loading.set(win, painted);
  return win;
}
const loading = new WeakMap<BrowserWindow, Promise<void>>();

const toRgb = (hex: string): [number, number, number] => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

export async function probeScreens(round: number | null): Promise<{ display: number; rgb: [number, number, number] }[]> {
  if (round === null) { closeProbes(); return []; }
  const displays = screen.getAllDisplays().slice(0, PROBE_COLOURS.length);
  const colour = (i: number) => (round ? PROBE_OTHER : PROBE_COLOURS)[i];
  // The new squares come up over the old ones, so that nothing else of the screen is seen in between
  const old = probes;
  probes = [];
  if (probeLimit) clearTimeout(probeLimit);
  // Never left on the screen
  probeLimit = setTimeout(closeProbes, 8000);
  const made = displays.map((d, i) => centred(d, 160, 160, '', colour(i)));
  await Promise.all(made.map(w => loading.get(w)));
  setTimeout(() => { for (const w of old) if (!w.isDestroyed()) w.destroy(); }, 200);
  return displays.map((d, i) => ({ display: d.id, rgb: toRgb(colour(i)) }));
}

// The picture did not settle it: a button on each display, and the person clicks the one they are sharing
export function askScreen(): Promise<number> {
  closeProbes();
  return new Promise(resolve => {
    let done = false;
    const answer = (id: number) => {
      if (done) return;
      done = true;
      closeProbes();
      resolve(id);
    };
    screen.getAllDisplays().forEach((d, i) => {
      const link = (href: string, text: string, style: string) => `<a href="https://pointer.invalid/${href}" draggable="false" style="display:block;text-decoration:none;${style}">${text}</a>`;
      const win = centred(d, 420, 190, `<div style="font:14px/1.4 system-ui,sans-serif;color:#fff;text-align:center;padding:14px">
<div>Screen ${i + 1}. So viewers' pointers land in the right place:</div>
${link('this', 'I am sharing this screen', 'margin:14px 20px;padding:14px;background:#15803d;color:#fff;font-weight:600;border-radius:8px')}
${link('none', 'I am sharing one window', 'color:#bbb;font-size:13px')}</div>`, '#18181b');
      win.webContents.on('will-navigate', (e, url) => {
        if (url.startsWith('data:')) return;
        e.preventDefault();
        answer(url.endsWith('/this') ? d.id : 0);
      });
      // Closed by the end of the share
      win.on('closed', () => answer(0));
    });
    probeLimit = setTimeout(() => answer(0), 60_000);
  });
}

// Sharing stopped, or the app's window is gone
export function clearPointers(): void {
  closeProbes();
  reported.clear();
  for (const id of [...marks.keys()]) hidePointer(id);
  helper?.kill();
  helper = null;
}
