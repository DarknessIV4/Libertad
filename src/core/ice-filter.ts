// No imports and no browser objects (test/swarm-setup.test.ts).
// Links between viewers (the swarm) never use a relay: if two viewers cannot connect directly they are simply not
// neighbors, so the relay of a Libertad server carries nothing for them. STUN stays.
export interface IceServer { urls: string | string[]; username?: string; credential?: string }
export function withoutRelay<T extends IceServer>(servers: T[]): IceServer[] {
  const out: IceServer[] = [];
  for (const s of servers) {
    const urls = [s.urls].flat().filter(u => !/^turns?:/i.test(u));
    if (urls.length) out.push({ urls });
  }
  return out;
}


// A relay given directly as a TURN address, for an operator who runs a plain TURN server (coturn) and no Libertad
// web server: "turn:user:password@host:3478" (UDP and TCP are both offered) or "turns:user:password@host:5349"
// (TLS). Anything else, including a web address, returns null and is handled as a Libertad relay server.
// Without a user and password nothing is returned: a TURN server refuses requests without them.
export function parseTurn(input: string): IceServer[] | null {
  const m = /^(turns?):(?:([^:@/?]+):([^@/?]*)@)?(\[[0-9a-f:]+\]|[^:/?@]+)(?::(\d+))?(\?[^\s]*)?$/i.exec(input.trim());
  if (!m) return null;
  const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
  const [, scheme, user, pass, host, portText, query] = m;
  const tls = scheme.toLowerCase() === 'turns';
  const port = portText ? Number(portText) : tls ? 5349 : 3478;
  if (!user || !(port > 0 && port < 65536)) return [];
  const base = `${scheme.toLowerCase()}:${host}:${port}`;
  const urls = query ? [base + query] : tls ? [base + '?transport=tcp'] : [`${base}?transport=udp`, `${base}?transport=tcp`];
  const out: IceServer[] = [];
  // A TURN server on the plain port also answers STUN, which finds the public address
  if (!tls) out.push({ urls: `stun:${host}:${port}` });
  out.push({ urls, username: dec(user), credential: dec(pass ?? '') });
  return out;
}
