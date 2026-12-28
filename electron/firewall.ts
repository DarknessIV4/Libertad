// The ports of the app and the computer's firewall.
//
// Why: HyperDHT (friends, calls, linked devices) is UDP only. Its node used to take a new random port on every start, so a firewall
// rule could never stay valid, and a firewall that drops unsolicited UDP (ufw, firewalld, Windows Defender Firewall) made the node
// "firewalled": friends could not find or punch through to it and showed offline for each other (PEER_NOT_FOUND in the log).
//   - Every port the app opens (src/core/firewall-plan.ts, PORT_DEFS) is chosen once, saved in net.json and kept. The ones that can
//     change (friends, linked devices, torrent peers, torrent DHT) can be edited in Settings > Developer > Network Ports.
//   - Windows: one inbound rule per port and protocol (Windows asks for permission, UAC). Old "block" rules Windows made when a prompt
//     was dismissed are removed first, because a block rule wins over an allow rule.
//   - Linux: ufw and/or firewalld get the ports (asks for the password through pkexec), all of them with one password prompt.
//   - On the first start every port is asked for at once; Settings > Developer can ask again, for the ports that are ticked.
// Nothing is changed without the person agreeing (the permission prompt of the system), and it is asked only once per set of ports.
import { app, dialog, ipcMain, BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  PORT_DEFS, defOf, checkPortText, ruleKey, parseRuleKey, ruleName, uniqueRules, windowsScript, linuxScript, portStatus, parseUfwStatus, type UfwRead,
  type PortId, type PortDef, type PortRow, type Rule, type FirewallState
} from '../src/core/firewall-plan.ts';
import { readPort } from './port-state.ts';
const LOW = 49152, HIGH = 65000;

interface NetFile { direct?: boolean; port?: number; ports?: Partial<Record<PortId, number>>; granted?: string[]; done?: string; declined?: string }
export type FirewallResult = 'ok' | 'cancelled' | 'failed' | 'unsupported';

const file = () => path.join(app.getPath('userData'), 'net.json');
async function readNet(): Promise<NetFile> { try { return JSON.parse(await fs.readFile(file(), 'utf8')); } catch { return {}; } }
async function writeNet(n: NetFile): Promise<void> { try { await fs.writeFile(file(), JSON.stringify(n)); } catch { /* the next start chooses again */ } }

// Can this port be bound right now (UDP, and for TCP ports the TCP side too)?
const bindUdp = (p: number) => new Promise<boolean>(resolve => {
  const s = dgram.createSocket('udp4');
  s.once('error', () => { try { s.close(); } catch { /* closed */ } resolve(false); });
  s.bind(p, () => s.close(() => resolve(true)));
});
const bindTcp = (p: number) => new Promise<boolean>(resolve => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(p, () => s.close(() => resolve(true)));
});
export function portFree(port: number, protos: ('udp' | 'tcp')[] = ['udp']): Promise<boolean> {
  return Promise.all(protos.map(p => (p === 'udp' ? bindUdp(port) : bindTcp(port)))).then(r => r.every(Boolean));
}

// ─── The ports in use this run ───
// cfg: the saved port (the one the firewall rules are for); using: what this copy really got (differs when a second copy of the app is running)
const cfg: Partial<Record<PortId, number>> = {};
const using: Partial<Record<PortId, number>> = {};
let assigning: Promise<void> | null = null;
// "Connect without a server" is on: only then is its port opened. Saved, so that the start-up check knows it before the page does.
let directOn = false;
const unused = (d: PortDef) => d.id === 'direct' && !directOn;
const rand = () => LOW + Math.floor(Math.random() * (HIGH - LOW));

// Every port gets its number once: the saved one, or the fixed one, or a free random one that is saved. A saved port that is taken
// (a second copy of the app is running) gets a free one for this run only, and the saved one stays.
export function assignPorts(): Promise<void> {
  return (assigning ??= (async () => {
    const n = await readNet();
    directOn = !!n.direct;
    const saved: Partial<Record<PortId, number>> = { ...(n.ports ?? {}) };
    if (!saved.friends && n.port) saved.friends = n.port; // saved by the first version, which kept only this one
    let changed = false;
    for (const d of PORT_DEFS) {
      if (d.fixed) { cfg[d.id] = using[d.id] = d.fixed; continue; }
      const sv = saved[d.id] ?? 0;
      const kept = sv >= 1024 && sv <= 65535 ? sv : d.initial ?? 0;
      const want = kept && !Object.values(cfg).includes(kept) ? kept : 0;
      if (want) { cfg[d.id] = want; using[d.id] = want; continue; }
      // Nothing (valid) saved: a free random port, saved at once
      for (let i = 0; i < 30; i++) {
        const p = rand();
        if (Object.values(cfg).includes(p) || !(await portFree(p, d.protos))) continue;
        cfg[d.id] = using[d.id] = saved[d.id] = p; changed = true;
        break;
      }
    }
    if (changed || n.port) await writeNet({ ...n, ports: saved });
  })());
}

// The friend node uses getUdpPort(), the linked-devices node getDevicePort(); 0 means "let the system choose"
export const getUdpPort = (): number => using.friends ?? 0;
export const getDevicePort = (): number => using.devices ?? 0;
// Called right before a part binds its port: another copy of the app may have taken it since the start (two copies share the saved
// ports). A busy port gets a free one for this run only; the saved one stays, and Grant permission opens the other too.
export async function claimPort(id: PortId): Promise<number> {
  await assignPorts();
  const d = defOf(id), p = using[id] ?? 0;
  if (!d || !p || d.fixed) return p;
  // Just after "Restart to use the new port" the old copy may still be closing and holding the port for a moment. Taking another one at
  // once is what made the new port "never work": it waits a few seconds for the chosen one before it gives up on it.
  for (let i = 0; i < 14; i++) {
    if (await portFree(p, d.protos)) return p;
    await new Promise(r => setTimeout(r, 300));
  }
  for (let i = 0; i < 30; i++) {
    const q = rand();
    if (Object.values(using).includes(q) || !(await portFree(q, d.protos))) continue;
    using[id] = q;
    cache = null;
    return q;
  }
  using[id] = 0; // the system chooses
  return 0;
}
export async function chooseUdpPort(): Promise<number> { return claimPort('friends'); }
// The linked-devices node and the torrent client ask for theirs when they start
export const claimDevicePort = () => claimPort('devices');
export async function claimTorrentPorts(): Promise<{ torrentPort?: number; dhtPort?: number }> {
  const t = await claimPort('torrent'), d = await claimPort('torrentDht');
  return { torrentPort: t || undefined, dhtPort: d || undefined };
}

// ─── Commands ───
const run = (cmd: string, args: string[], timeout = 120_000): Promise<{ code: number; out: string }> => new Promise(resolve => {
  try {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
      resolve({ code, out: `${stdout ?? ''}${stderr ?? ''}` });
    });
  } catch { resolve({ code: 127, out: '' }); }
});
const has = async (p: string) => { try { await fs.access(p); return true; } catch { return false; } };
async function which(names: string[]): Promise<string> {
  // The usual places, then the PATH (NixOS and others keep them elsewhere)
  const dirs = ['/usr/sbin', '/sbin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/local/bin', '/run/wrappers/bin', '/run/current-system/sw/bin', ...(process.env.PATH ?? '').split(':')];
  for (const dir of [...new Set(dirs.filter(Boolean))])
    for (const n of names) if (await has(path.join(dir, n))) return path.join(dir, n);
  return '';
}

// Every rule the app needs: the ports that other computers (or the local network) reach, in every protocol they use
export function neededRules(): Rule[] {
  const out: Rule[] = [];
  for (const d of PORT_DEFS) out.push(...rulesOf(d));
  return uniqueRules(out);
}
// The saved port, and the one this copy really uses when that is another
const rulesOf = (d: PortDef): Rule[] => d.scope === 'local' || unused(d) ? []
  : [...new Set([cfg[d.id], using[d.id]].filter((x): x is number => !!x))].flatMap(port => d.protos.map(proto => ({ proto, port })));
// What the start-up prompt is about: the saved ports only (the other ones change with every second copy and would ask each time)
const savedRules = (): Rule[] => uniqueRules(PORT_DEFS.flatMap(d => d.scope === 'local' || unused(d) || !cfg[d.id] ? [] : d.protos.map(proto => ({ proto, port: cfg[d.id]! }))));

async function applyWindows(rules: Rule[]): Promise<FirewallResult> {
  const script = path.join(os.tmpdir(), `libertad-firewall-${process.pid}.cmd`);
  await fs.writeFile(script, windowsScript(process.execPath, rules));
  try {
    // Start-Process -Verb RunAs shows the Windows permission prompt (UAC); declining it throws
    const ps = `try { $p = Start-Process -FilePath '${script.replace(/'/g, "''")}' -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode } catch { exit 1223 }`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
    return r.code === 0 ? 'ok' : r.code === 1223 ? 'cancelled' : 'failed';
  } finally { void fs.rm(script, { force: true }); }
}

async function applyLinux(rules: Rule[], remove: Rule[]): Promise<FirewallResult> {
  const ufw = await which(['ufw']), fwd = await which(['firewall-cmd']);
  if (!ufw && !fwd) return 'unsupported';
  const pkexec = await which(['pkexec']);
  if (!pkexec) return 'failed';
  // pkexec has a clean environment, so the tools are named by their full paths
  const script = linuxScript(rules, remove, { ufw: ufw || undefined, firewalld: fwd || undefined }, neededRules());
  const r = await run(pkexec, ['/bin/sh', '-c', script]);
  // pkexec: 126 = the person closed the password dialog, 127 = no agent to ask
  return r.code === 0 ? 'ok' : r.code === 126 ? 'cancelled' : 'failed';
}

export const firewallSupported = async (): Promise<boolean> =>
  process.platform === 'win32' || (process.platform === 'linux' && !!(await which(['ufw', 'firewall-cmd'])));

// One run of the system's permission prompt for these rules. What was granted before stays; ports that are not used any more go.
async function grantRules(want: Rule[]): Promise<FirewallResult> {
  if (!(await firewallSupported())) return 'unsupported';
  await assignPorts();
  const n = await readNet();
  const need = new Set(neededRules().map(ruleKey));
  const before = (n.granted ?? []).map(parseRuleKey).filter((r): r is Rule => !!r);
  const keep = before.filter(r => need.has(ruleKey(r)));
  const stale = before.filter(r => !need.has(ruleKey(r)));
  const rules = uniqueRules([...keep, ...want]);
  const r = process.platform === 'win32' ? await applyWindows(rules) : await applyLinux(rules, stale);
  if (r === 'ok') {
    await writeNet({ ...(await readNet()), granted: rules.map(ruleKey), done: neededKey(), declined: undefined });
    // What the grant did to ufw is known, so a real read stays true without asking for the password again
    if (ufwReal && process.platform === 'linux') {
      for (const x of stale) ufwReal.allowed.delete(ruleKey(x));
      for (const x of rules) ufwReal.allowed.add(ruleKey(x));
    }
  }
  cache = null;
  return r;
}

// "Everything the app needs is granted": changes whenever a port, the program or the platform changes
const neededKey = () => `${process.platform}|${process.platform === 'win32' ? process.execPath : ''}|${savedRules().map(ruleKey).sort().join(',')}`;

// ─── Is it allowed? ───
let cache: { at: number; map: Map<string, FirewallState> } | null = null;
// What `ufw status` really lists, read once as root (Check Access); until then ufw is judged by the rules this app recorded
let ufwReal: (UfwRead & { at: number }) | null = null;
let ufwUnverified = false;
async function firewallStates(rules: Rule[]): Promise<Map<string, FirewallState>> {
  if (cache && Date.now() - cache.at < 10_000) return cache.map;
  const out = new Map<string, FirewallState>();
  if (process.platform === 'win32') {
    // `show rule` needs no administrator; it fails when no rule has that name
    await Promise.all(rules.map(async r => {
      const x = await run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName(r)}`], 8000);
      out.set(ruleKey(r), x.code === 0 ? 'allowed' : 'not-allowed');
    }));
  } else if (process.platform === 'linux') {
    const n = await readNet();
    const granted = new Set(n.granted ?? []);
    const ufw = await which(['ufw']), fwd = await which(['firewall-cmd']);
    let ufwOn = false, fwdOn = false;
    if (ufw) { try { ufwOn = /^ENABLED=yes/mi.test(await fs.readFile('/etc/ufw/ufw.conf', 'utf8')); } catch { ufwOn = false; } }
    if (fwd) fwdOn = (await run(fwd, ['--state'], 5000)).code === 0;
    ufwUnverified = ufwOn && !ufwReal;
    for (const r of rules) {
      if (!ufwOn && !fwdOn) { out.set(ruleKey(r), 'none'); continue; }
      let ok = true;
      // ufw cannot be read without root: the rules this app added are the ones it knows about, unless Check Access read it for real
      if (ufwOn) ok = ufwReal ? ufwReal.defaultAllow || ufwReal.allowed.has(ruleKey(r)) : granted.has(ruleKey(r));
      if (fwdOn && ok) ok = (await run(fwd, [`--query-port=${r.port}/${r.proto}`], 5000)).code === 0;
      out.set(ruleKey(r), ok ? 'allowed' : 'not-allowed');
    }
  } else for (const r of rules) out.set(ruleKey(r), 'none');
  cache = { at: Date.now(), map: out };
  return out;
}

export async function portRows(): Promise<PortRow[]> {
  await assignPorts();
  const states = await firewallStates(neededRules());
  return Promise.all(PORT_DEFS.map(async d => {
    const port = cfg[d.id] ?? using[d.id] ?? 0;
    const live = await readPort(d.id);
    const inUse = using[d.id] ?? 0;
    // A running part is judged by the port it really has
    const rs = (live.bound && live.bound !== port ? d.protos.map(proto => ({ proto, port: live.bound })) : rulesOf(d).filter(r => r.port === port)).map(r => states.get(ruleKey(r)) ?? 'unknown');
    const firewall: FirewallState = d.scope === 'local' ? 'local'
      : unused(d) ? 'none' : rs.includes('not-allowed') ? 'not-allowed' : rs.includes('unknown') ? 'unknown' : rs.every(x => x === 'none') && rs.length ? 'none' : 'allowed';
    const idleNote = d.id === 'direct' ? (directOn ? 'Not running: it listens while the friend network is online.' : 'Off. Turn on "Connect without a server" in Settings > Networking.')
      : d.id === 'friends' || d.id === 'devices' ? 'Not running: the friend network is off or has no friends or linked devices yet.'
      : d.id === 'pair' ? 'Opens while a pairing code is showing.' : d.id.startsWith('torrent') ? 'Opens when a torrent is played, and closes a minute after.' : undefined;
    const st = portStatus({ scope: d.scope, port, bound: live.bound, firewall, reachable: live.reachable, starting: live.starting, busy: !!inUse && inUse !== port, unverified: ufwUnverified && firewall === 'allowed', idleNote });
    return { id: d.id, label: d.label, protos: d.protos, scope: d.scope, editable: d.editable, purpose: d.purpose, port, bound: live.bound, firewall, status: st.status, note: st.note };
  }));
}

// Settings > Developer > Network Ports: the box with a port and the save icon
export async function setPort(id: string, text: string): Promise<{ ok: boolean; error?: string; firewall?: FirewallResult; port?: number }> {
  const d = defOf(id);
  if (!d || !d.editable) return { ok: false, error: 'This port cannot be changed.' };
  const n = checkPortText(text);
  if (typeof n === 'string') return { ok: false, error: n };
  await assignPorts();
  const old = cfg[d.id] ?? 0;
  const other = PORT_DEFS.find(x => x.id !== d.id && (cfg[x.id] === n || using[x.id] === n));
  if (other) return { ok: false, error: `${other.label} already uses ${n}.` };
  // The part that runs now has the old port bound itself, so only a different number is tried
  if (n !== old && !(await portFree(n, d.protos))) return { ok: false, error: `Port ${n} is used by another program.` };
  cfg[d.id] = n; using[d.id] = n;
  const f = await readNet();
  await writeNet({ ...f, ports: { ...(f.ports ?? {}), [d.id]: n } });
  // The new port is asked for at once (the system's permission prompt); the old one is closed with it
  // (when it is refused nothing changes in the firewall, but the port stays saved: Grant permission asks again)
  return { ok: true, firewall: unused(d) ? undefined : await grantRules(rulesOf(d)), port: n };
}

// The Check Access button. Linux with ufw: one password prompt, then `ufw status verbose` is read as root, so the statuses are the real
// ones. Windows and firewalld can be read without a password, so this only reads again.
export type CheckResult = FirewallResult | 'read';
export async function checkAccess(): Promise<{ result: CheckResult; rules: number }> {
  await assignPorts();
  cache = null;
  if (process.platform !== 'linux') return { result: process.platform === 'win32' ? 'read' : 'unsupported', rules: 0 };
  const ufw = await which(['ufw']);
  let on = false;
  if (ufw) { try { on = /^ENABLED=yes/mi.test(await fs.readFile('/etc/ufw/ufw.conf', 'utf8')); } catch { on = false; } }
  if (!ufw || !on) { ufwReal = null; return { result: (await firewallSupported()) ? 'read' : 'unsupported', rules: 0 }; }
  const pkexec = await which(['pkexec']), env = await which(['env']);
  if (!pkexec || !env) return { result: 'failed', rules: 0 };
  // LC_ALL=C: the words the parser looks for are the English ones
  const r = await run(pkexec, [env, 'LC_ALL=C', ufw, 'status', 'verbose'], 60_000);
  if (r.code === 126) return { result: 'cancelled', rules: 0 };
  if (r.code !== 0 || !/Status:/i.test(r.out)) return { result: 'failed', rules: 0 };
  ufwReal = { ...parseUfwStatus(r.out), at: Date.now() };
  return { result: 'read', rules: ufwReal.allowed.size };
}

// The Grant permission button: the ports that are ticked
export async function grantPorts(ids: string[]): Promise<FirewallResult> {
  await assignPorts();
  const want = uniqueRules(PORT_DEFS.filter(d => ids.includes(d.id)).flatMap(rulesOf));
  if (!want.length) return 'ok';
  return grantRules(want);
}

// ─── First start, and the old single-port API ───
export async function fixFirewall(): Promise<FirewallResult> { await assignPorts(); return grantRules(neededRules()); }

export async function firewallInfo(): Promise<{ supported: boolean; platform: string; port: number; done: boolean }> {
  const n = await readNet();
  await assignPorts();
  return { supported: await firewallSupported(), platform: process.platform, port: getUdpPort(), done: n.done === neededKey() };
}

// Every start: if the ports the app needs are not all granted yet (the first start, or a port changed), the system asks for all of
// them at once. Said no: it is not asked again until the ports change (the button in Settings > Developer asks whenever wanted).
// One at a time, so that two askers never show two password prompts for the same ports
let asking: Promise<void> = Promise.resolve();
export function ensureFirewallAtStart(): Promise<void> {
  return (asking = asking.then(askForSaved, askForSaved));
}
async function askForSaved(): Promise<void> {
  await assignPorts();
  if (!(await firewallSupported())) return;
  const n = await readNet();
  const key = neededKey();
  if (n.done === key || n.declined === key) return;
  const r = await grantRules(savedRules());
  if (r === 'cancelled' || r === 'failed') await writeNet({ ...(await readNet()), declined: key });
}

// The checkbox in Networking was changed: the port is asked for like the others when it is turned on, and closed when it is off
export async function setDirectWanted(on: boolean): Promise<void> {
  await assignPorts();
  if (on === directOn) return;
  directOn = on;
  cache = null;
  // Turning it on again asks again, also when it was refused before
  await writeNet({ ...(await readNet()), direct: on, declined: undefined });
  await ensureFirewallAtStart();
}

// Once, when the network is up, friends are saved, nobody shows online and the node says it is firewalled: offers to open the ports
let offered = false;
export async function offerFirewall(win: BrowserWindow | null): Promise<void> {
  if (offered || !(await firewallSupported())) return;
  await assignPorts();
  const n = await readNet();
  if (n.done === neededKey()) return; // granted already: a firewalled node is then the router's doing
  offered = true;
  const ports = [...new Set(neededRules().map(r => r.port))].join(', ');
  const what = process.platform === 'win32'
    ? 'Windows Firewall may be blocking Libertad, so friends cannot see you online and you cannot see them. Allow Libertad through the firewall? Windows will ask for permission.'
    : `Your firewall (ufw or firewalld) may be blocking Libertad's network ports (${ports}), so friends cannot see you online and you cannot see them. Open them? You will be asked for your password.`;
  const opts = { type: 'question' as const, buttons: ['Allow', 'Not now'], defaultId: 0, cancelId: 1, title: 'Libertad', message: 'Let friends reach you', detail: what };
  const { response } = win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  if (response !== 0) return;
  await fixFirewall();
}

export function registerFirewall(): void {
  ipcMain.handle('net:firewallInfo', () => firewallInfo());
  ipcMain.handle('net:firewallFix', () => fixFirewall());
  ipcMain.handle('net:ports', () => portRows());
  ipcMain.handle('net:setPort', (_e, id: unknown, text: unknown) => setPort(String(id ?? ''), String(text ?? '')));
  ipcMain.handle('net:checkAccess', () => checkAccess());
  ipcMain.handle('net:grantPorts', (_e, ids: unknown) => grantPorts(Array.isArray(ids) ? ids.map(String) : []));
}
