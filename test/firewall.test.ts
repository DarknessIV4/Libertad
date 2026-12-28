// The firewall commands and the port rules (src/core/firewall-plan.ts): what is run is plain text, so it can be read here without a firewall
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUfwStatus, windowsScript, linuxScript, ruleName, ruleKey, checkPortText, portStatus, PORT_DEFS, type Rule } from '../src/core/firewall-plan.ts';

const rules: Rule[] = [{ proto: 'udp', port: 50000 }, { proto: 'tcp', port: 50100 }, { proto: 'udp', port: 50100 }];

test('Windows: old rules for the program go first (a block rule wins), then one inbound allow rule per port and protocol', () => {
  const s = windowsScript('C:\\Users\\me\\AppData\\Local\\Programs\\Libertad\\Libertad.exe', rules);
  const del = s.indexOf('delete rule'), add = s.indexOf('add rule');
  assert.ok(del > 0 && add > del);
  assert.equal(s.match(/add rule/g)!.length, 3);
  assert.match(s, /dir=in action=allow/);
  assert.match(s, /protocol=UDP localport=50000/);
  assert.match(s, /protocol=TCP localport=50100/);
  assert.ok(s.includes(`name="${ruleName(rules[0])}"`));
});
test('Windows: a port given twice gets one rule', () => {
  assert.equal(windowsScript('C:\\a.exe', [rules[0], rules[0]]).match(/add rule/g)!.length, 1);
});
test('Linux: every port and protocol for ufw and firewalld', () => {
  const u = linuxScript(rules, [], { ufw: '/usr/sbin/ufw' });
  assert.match(u, /'\/usr\/sbin\/ufw' allow 50000\/udp/);
  assert.match(u, /allow 50100\/tcp/);
  assert.doesNotMatch(u, /firewall-cmd/);
  const f = linuxScript(rules, [], { firewalld: '/usr/bin/firewall-cmd' });
  assert.match(f, /--permanent --add-port=50000\/udp/);
  assert.match(f, /--add-port=50100\/tcp/);
  assert.equal(f.match(/--reload/g)!.length, 1);
  assert.doesNotMatch(f, /ufw/);
});
test('Linux: a port that was changed is closed, and one that stays is not', () => {
  const s = linuxScript([{ proto: 'udp', port: 50001 }], [{ proto: 'udp', port: 50000 }, { proto: 'udp', port: 50001 }], { ufw: 'ufw' });
  assert.match(s, /delete allow 50000\/udp/);
  assert.doesNotMatch(s, /delete allow 50001/);
});
test('Every port the app uses is listed once, and only those with a box can change', () => {
  assert.equal(new Set(PORT_DEFS.map(d => d.id)).size, PORT_DEFS.length);
  assert.deepEqual(PORT_DEFS.filter(d => d.editable).map(d => d.id), ['friends', 'devices', 'direct', 'torrent', 'torrentDht']);
  assert.ok(PORT_DEFS.find(d => d.id === 'friends')!.protos.join() === 'udp');
  assert.ok(PORT_DEFS.every(d => d.editable ? !d.fixed : d.fixed > 0));
});
test('The box takes a whole number from 1024 to 65535', () => {
  assert.equal(checkPortText(' 50000 '), 50000);
  for (const bad of ['', 'abc', '80', '70000', '5e3', '-1', '12.5']) assert.equal(typeof checkPortText(bad), 'string', bad);
  assert.equal(ruleKey({ proto: 'tcp', port: 1 }), 'tcp:1');
});
test('Status: blocked, idle, not working and working', () => {
  const base = { scope: 'internet' as const, port: 50000, bound: 50000, firewall: 'allowed' as const };
  assert.equal(portStatus({ ...base, firewall: 'not-allowed' }).status, 'blocked');
  assert.equal(portStatus({ ...base, bound: 0 }).status, 'idle');
  assert.equal(portStatus({ ...base, reachable: false }).status, 'not working');
  assert.equal(portStatus({ ...base, reachable: true }).status, 'working');
  assert.equal(portStatus({ ...base, bound: 50009 }).status, 'unknown');
  assert.equal(portStatus({ scope: 'local', port: 47931, bound: 47931, firewall: 'local' }).status, 'working');
});
test('Linux: the script removes ufw rules tagged Libertad that are not in use (old ranges too), and nothing else', async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ufw-'));
  const log = path.join(dir, 'calls.txt');
  // A fake ufw: `status` lists rules like the real one, everything else is written to a log
  fs.writeFileSync(path.join(dir, 'ufw'), `#!/bin/sh
if [ "$1" = status ]; then cat <<'X'
Status: active
47998:48000/udp            ALLOW       Anywhere
60851:60852/udp            ALLOW       Anywhere                   # Libertad
60851/udp                  ALLOW       Anywhere                   # Libertad
61889/udp                  ALLOW       Anywhere                   # Libertad
60851:60852/udp (v6)       ALLOW       Anywhere (v6)              # Libertad
X
else echo "$@" >> '${log}'; fi
`, { mode: 0o755 });
  const s = linuxScript([{ proto: 'udp', port: 60851 }, { proto: 'udp', port: 61889 }], [], { ufw: path.join(dir, 'ufw') });
  execFileSync('/bin/sh', ['-c', s]);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /delete allow 60851:60852\/udp/);
  assert.doesNotMatch(calls, /delete allow 60851\/udp/);
  assert.doesNotMatch(calls, /delete allow 61889/);
  assert.doesNotMatch(calls, /47998/);
  assert.match(calls, /allow 60851\/udp comment Libertad/);
});
test('Windows: rules named Libertad that are not in the list are removed', () => {
  const s = windowsScript('C:\\a.exe', [{ proto: 'udp', port: 50000 }]);
  assert.match(s, /Get-NetFirewallRule -DisplayName 'Libertad \*'/);
  assert.match(s, /\$k=@\('Libertad UDP 50000'\)/);
  assert.ok(s.indexOf('Remove-NetFirewallRule') < s.indexOf('add rule'));
});
test('Status: a second copy that runs on another port, and a node that is still joining', () => {
  const base = { scope: 'internet' as const, port: 50000, firewall: 'allowed' as const };
  const busy = portStatus({ ...base, bound: 42837, busy: true });
  assert.equal(busy.status, 'unknown');
  assert.match(busy.note, /another copy/);
  assert.equal(portStatus({ ...base, bound: 50000, starting: true }).status, 'unknown');
});
test('ufw status as root: ranges, both protocols, IPv6 twins; one-address, deny and OUT rules do not count', () => {
  const r = parseUfwStatus(`Status: active
Default: deny (incoming), allow (outgoing), disabled (routed)

To                         Action      From
--                         ------      ----
60851/udp                  ALLOW IN    Anywhere                   # Libertad
47600                      ALLOW       Anywhere
62000:62002/tcp            ALLOW       Anywhere
60607/tcp (v6)             ALLOW       Anywhere (v6)              # Libertad
61889/udp                  ALLOW       192.168.1.5
25565/tcp                  DENY        Anywhere
48000/udp                  ALLOW OUT   Anywhere (out)
`);
  assert.equal(r.defaultAllow, false);
  for (const k of ['udp:60851', 'udp:47600', 'tcp:47600', 'tcp:62000', 'tcp:62002', 'tcp:60607']) assert.ok(r.allowed.has(k), k);
  for (const k of ['udp:61889', 'tcp:25565', 'udp:48000', 'tcp:62003']) assert.ok(!r.allowed.has(k), k);
  assert.equal(parseUfwStatus('Default: allow (incoming), allow (outgoing)').defaultAllow, true);
});
