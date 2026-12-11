import http from 'node:http';

// Tells the Android service that a friend is calling while the app's page is closed (see LibertadRingServer.java).
//
// The backend keeps running when the page is gone, but the channel to the page then has nobody on the other end. The service
// listens on 127.0.0.1; the page gives this the port and the secret when it starts the service (`native.link`). Every request
// carries the secret. Nothing here ever throws: a call that can not be announced still rings in the app when it is opened.

export interface RingNotifier {
  link(port: number, token: string): void;
  // A friend is calling (name), or the call ended / was answered / declined (null). Repeating the same state does nothing.
  // A group invitation: name is the group's, and `from` the friend who invited me.
  update(name: string | null, group?: { group: true; from: string }): void;
  // This backend went online by itself, with no page (see main.ts): the service changes its notification from "starting"
  online(): void;
}

export function createRingNotifier(request: (port: number, token: string, path: string, body: string) => Promise<void> = post): RingNotifier {
  let address: { port: number; token: string } | null = null;
  let current: string | null = null;
  let currentBody = '';
  let chain: Promise<unknown> = Promise.resolve();

  const send = (path: string, body: string) => {
    const to = address;
    if (!to) return;
    chain = chain.then(() => request(to.port, to.token, path, body)).catch(() => { /* the service is not there; nothing to tell */ });
  };

  return {
    link(port, token) {
      if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !/^[0-9a-f]{16,64}$/.test(token)) throw new Error('Bad ring address');
      address = { port, token };
      // A call that rang before the service was known is announced now
      if (current !== null) send('/ring', currentBody);
    },
    update(name, group) {
      const body = name === null ? '' : JSON.stringify({ name: name.slice(0, 80), ...(group && { group: true, from: group.from.slice(0, 80) }) });
      if (name === current && body === currentBody) return;
      current = name;
      currentBody = body;
      if (name === null) send('/cancel', '');
      else send('/ring', body);
    },
    online() { send('/online', ''); }
  };
}

function post(port: number, token: string, path: string, body: string): Promise<void> {
  return new Promise(resolve => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'POST', timeout: 3000, headers: { 'x-libertad-token': token, 'content-length': Buffer.byteLength(body), 'content-type': 'application/json' } },
      res => { res.resume(); res.on('end', resolve); res.on('error', () => resolve()); }
    );
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.on('error', () => resolve());
    req.end(body);
  });
}
