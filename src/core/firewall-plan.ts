// Every network port the desktop app uses, the text of the firewall commands (electron/firewall.ts) and the rules that say whether a
// port "works". Pure (no imports, no Electron), so Node tests can read it.
export const RULE_NAME = 'Libertad';

export type Proto = 'udp' | 'tcp';
export type PortId = 'friends' | 'devices' | 'direct' | 'torrent' | 'torrentDht' | 'pair' | 'app';
// internet: other computers reach it from outside; lan: only the local network; local: only this computer (127.0.0.1), no firewall rule needed
export type PortScope = 'internet' | 'lan' | 'local';

export interface PortDef {
  id: PortId;
  label: string;
  protos: Proto[];
  scope: PortScope;
  editable: boolean;
  // The port when nothing else is saved; 0 = one is chosen at random once and then kept
  fixed: number;
  // For an editable port with a usual number: what it starts as, instead of a random one
  initial?: number;
  purpose: string;
}

export const PORT_DEFS: PortDef[] = [
  { id: 'friends', label: 'HyperDHT (friends and calls)', protos: ['udp'], scope: 'internet', editable: true, fixed: 0,
    purpose: 'Finding friends, calls and group chats. HyperDHT is UDP only; a blocked port makes friends show offline.' },
  { id: 'devices', label: 'HyperDHT (linked devices)', protos: ['udp'], scope: 'internet', editable: true, fixed: 0,
    purpose: 'The second HyperDHT node that keeps your own devices linked.' },
  { id: 'direct', label: 'Direct connections (no server)', protos: ['tcp'], scope: 'internet', editable: true, fixed: 0, initial: 8443,
    purpose: 'Friends on networks that block UDP connect here. Open only while "Connect without a server" is on in Networking.' },
  { id: 'torrent', label: 'Torrent peers', protos: ['tcp', 'udp'], scope: 'internet', editable: true, fixed: 0,
    purpose: 'Torrent Together: other peers connect here (TCP, and UDP for uTP).' },
  { id: 'torrentDht', label: 'Torrent DHT', protos: ['udp'], scope: 'internet', editable: true, fixed: 0,
    purpose: 'Torrent Together: finding peers without a tracker.' },
  { id: 'pair', label: 'Device pairing (local network)', protos: ['tcp', 'udp'], scope: 'lan', editable: false, fixed: 47600,
    purpose: 'Pairing a phone over Wi-Fi. Open only while a pairing code is showing.' },
  { id: 'app', label: 'App page server', protos: ['tcp'], scope: 'local', editable: false, fixed: 47931,
    purpose: 'Serves the app window from 127.0.0.1. Never leaves this computer, so it needs no firewall rule.' }
];
export const defOf = (id: string): PortDef | undefined => PORT_DEFS.find(d => d.id === id);

export const MIN_PORT = 1024, MAX_PORT = 65535;
// The port as typed in the box: an error sentence, or the number
export function checkPortText(text: string): number | string {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return 'Type a whole number.';
  const n = Number(t);
  if (n < MIN_PORT || n > MAX_PORT) return `Use a port from ${MIN_PORT} to ${MAX_PORT}.`;
  return n;
}

// ─── Firewall rules ───
export interface Rule { proto: Proto; port: number }
export const ruleKey = (r: Rule): string => `${r.proto}:${r.port}`;
export const ruleName = (r: Rule): string => `${RULE_NAME} ${r.proto.toUpperCase()} ${r.port}`;
export const parseRuleKey = (k: string): Rule | null => {
  const m = /^(udp|tcp):(\d{1,5})$/.exec(k);
  return m ? { proto: m[1] as Proto, port: Number(m[2]) } : null;
};
export const uniqueRules = (rules: Rule[]): Rule[] => {
  const seen = new Set<string>();
  return rules.filter(r => !seen.has(ruleKey(r)) && !!seen.add(ruleKey(r)));
};

// Windows: the old rules for this program go first (a "block" rule that Windows made when a prompt was dismissed wins over an allow
// rule), then one inbound allow rule for every port that is to stay open
export function windowsScript(exe: string, rules: Rule[]): string {
  const q = `"${exe.replace(/"/g, '')}"`;
  return [
    '@echo off',
    `netsh advfirewall firewall delete rule name=all program=${q} >nul 2>&1`,
    // Every other rule named "Libertad ..." that is not one of these (a port that was changed, a copy of the app in another folder)
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$k=@(${uniqueRules(rules).map(r => `'${ruleName(r)}'`).join(',')}); Get-NetFirewallRule -DisplayName 'Libertad *' -ErrorAction SilentlyContinue | Where-Object { $k -notcontains $_.DisplayName } | Remove-NetFirewallRule" >nul 2>&1`,
    ...uniqueRules(rules).map(r =>
      `netsh advfirewall firewall add rule name="${ruleName(r)}" dir=in action=allow program=${q} protocol=${r.proto.toUpperCase()} localport=${r.port} profile=any enable=yes`),
    'exit /b %errorlevel%'
  ].join('\r\n') + '\r\n';
}

// Linux: ufw and/or firewalld. `remove` are ports that were open before and are not wanted any more (the port was changed).
// The tool names may be full paths (pkexec runs with a clean environment).
// `keep` are the ports that are in use (default: `rules`); every other ufw rule that carries the comment "Libertad" is deleted, ranges
// from older versions included. ufw can be read only as root, which is why this runs inside the script.
export function linuxScript(rules: Rule[], remove: Rule[], tools: { ufw?: string; firewalld?: string }, keep: Rule[] = rules): string {
  const out: string[] = ['set -e'];
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const add = uniqueRules(rules);
  const del = uniqueRules(remove).filter(r => !add.some(x => ruleKey(x) === ruleKey(r)));
  if (tools.ufw) {
    for (const r of del) out.push(`${q(tools.ufw)} delete allow ${r.port}/${r.proto} || true`);
    const kept = ` ${uniqueRules([...keep, ...rules]).map(r => `${r.port}/${r.proto}`).join(' ')} `;
    out.push(
      `${q(tools.ufw)} status | grep '# Libertad' | awk '{print $1}' | sort -u | while read -r spec; do`,
      `  case '${kept}' in *" $spec "*) ;; *) ${q(tools.ufw)} delete allow "$spec" || true ;; esac`,
      'done');
    for (const r of add) out.push(`${q(tools.ufw)} allow ${r.port}/${r.proto} comment 'Libertad'`);
  }
  if (tools.firewalld) {
    for (const r of del) out.push(`${q(tools.firewalld)} --permanent --remove-port=${r.port}/${r.proto} || true`);
    for (const r of add) out.push(`${q(tools.firewalld)} --permanent --add-port=${r.port}/${r.proto}`);
    out.push(`${q(tools.firewalld)} --reload`);
  }
  return out.join('\n');
}

// ─── Reading ufw (as root: `ufw status verbose`) ───
export interface UfwRead { allowed: Set<string>; defaultAllow: boolean }
// The rules that let traffic IN from anywhere, as "proto:port" keys (a range is spelled out; a rule without a protocol means both).
// Rules for one address only, DENY, REJECT, LIMIT and OUT rules are not counted: they do not open the port for friends.
export function parseUfwStatus(text: string): UfwRead {
  const allowed = new Set<string>();
  let defaultAllow = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const d = /^Default:\s*(\w+)\s*\(incoming\)/i.exec(line);
    if (d) defaultAllow = d[1].toLowerCase() === 'allow';
    const m = /^(\d{1,5})(?::(\d{1,5}))?(?:\/(udp|tcp))?(?:\s+\(v6\))?\s+ALLOW(?:\s+IN)?\s+Anywhere(?:\s+\(v6\))?(?:\s+#.*)?$/.exec(line);
    if (!m) continue;
    const lo = Number(m[1]), hi = m[2] ? Number(m[2]) : lo;
    if (hi < lo || hi - lo > 2000) continue;
    for (let p = lo; p <= hi; p++) for (const proto of m[3] ? [m[3]] : ['udp', 'tcp']) allowed.add(`${proto}:${p}`);
  }
  return { allowed, defaultAllow };
}

// ─── Status ───
// allowed: a rule is there; not-allowed: a firewall is on and has no rule; none: no supported firewall is on (nothing blocks it);
// unknown: it could not be read; local: needs no rule
export type FirewallState = 'allowed' | 'not-allowed' | 'none' | 'unknown' | 'local';
export type PortStatus = 'working' | 'blocked' | 'not working' | 'idle' | 'local' | 'unknown';

export interface PortRow {
  id: PortId; label: string; protos: Proto[]; scope: PortScope; editable: boolean; purpose: string;
  port: number;       // the port that is saved (used from the next start)
  bound: number;      // the port in use right now, 0 when the part is not running
  firewall: FirewallState; status: PortStatus; note: string;
}

export function portStatus(i: { scope: PortScope; port: number; bound: number; firewall: FirewallState; reachable?: boolean; starting?: boolean; busy?: boolean; unverified?: boolean; idleNote?: string }): { status: PortStatus; note: string } {
  if (i.scope === 'local') return i.bound ? { status: 'working', note: `Listening on 127.0.0.1:${i.bound}. Local only: no firewall rule needed.` } : { status: 'idle', note: 'Not listening.' };
  if (i.firewall === 'not-allowed') return { status: 'blocked', note: 'The firewall has no rule for this port. Select it and press Grant permission.' };
  if (!i.bound) return { status: 'idle', note: i.idleNote ?? 'Not in use right now (it opens when needed).' };
  if (i.bound !== i.port) return { status: 'unknown', note: i.busy ? `${i.port} is in use by another copy of the app, so this copy runs on ${i.bound}. Grant permission opens that port too.` : `Running on ${i.bound} now; ${i.port} is used after the app restarts.` };
  if (i.starting) return { status: 'unknown', note: 'In use. Still joining the network.' };
  if (i.reachable === false) return { status: 'not working', note: 'Open, but the network says this node is firewalled: hole punching may fail. A router that blocks UDP can cause this too.' };
  if (i.firewall === 'unknown') return { status: 'unknown', note: 'In use. The firewall could not be read.' };
  const tail = i.unverified ? ' ufw cannot be read without a password: press Check Access to verify.' : '';
  return { status: 'working', note: tail ? `In use. Allowed by a rule this app added.${tail}` : i.firewall === 'none' ? 'In use. No supported firewall is on.' : i.reachable ? 'In use, allowed by the firewall, and reachable.' : 'In use and allowed by the firewall.' };
}
