// The tunnel of scripts/tunnel.mjs on Cloudflare Workers, for when you have no server:
//   cd scripts/tunnel-worker && npx wrangler deploy
// It prints https://libertad-tunnel.<you>.workers.dev; the address for the app is the same with wss:// in front.
import { createHub } from '../tunnel-hub.mjs';

const check = async (pub, sig, msg) => {
  try {
    const key = await crypto.subtle.importKey('raw', pub, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, msg);
  } catch { return false; }
};

// One object holds every connection, so that the two sides of a link meet
export class Hub {
  join = createHub(check);
  fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.binaryType = 'arraybuffer';
    const conn = {
      send: d => { try { server.send(d); } catch { /* closed */ } },
      close: () => { try { server.close(1000); } catch { /* closed */ } link.end(); }
    };
    let ended = false;
    const link = this.join(conn);
    const end = link.end;
    link.end = () => { if (!ended) { ended = true; end(); } };
    server.addEventListener('message', e => void link.message(e.data, typeof e.data === 'string'));
    server.addEventListener('close', () => link.end());
    server.addEventListener('error', () => link.end());
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  fetch(request, env) {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('ok\n');
    return env.HUB.get(env.HUB.idFromName('hub')).fetch(request);
  }
};
