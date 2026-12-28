// A TLS tunnel for friends whose network blocks UDP. Run it on a computer that can be reached from the internet:
//   TLS_CERT=fullchain.pem TLS_KEY=privkey.pem PORT=443 node scripts/tunnel.mjs
// Without TLS_CERT it serves plain WebSocket on PORT (8787), for a reverse proxy (Caddy, nginx, cloudflared) that
// does TLS in front of it. No packages are needed. Put wss://your.host in Settings > Networking, DHT bootstrap nodes,
// on both people's devices, or in DEFAULT_TUNNELS (src/core/dht-net.ts) before building.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startTunnel } from './tunnel-server.mjs';
export { startTunnel };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { TLS_CERT, TLS_KEY, PORT, UDP } = process.env;
  startTunnel({ udp: UDP === '1', port: Number(PORT ?? (TLS_CERT ? 443 : 8787)), ...(TLS_CERT && { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }) }).then(t => console.log(`tunnel listening on port ${t.port} (${TLS_CERT ? 'TLS' : 'plain, put TLS in front of it'})`));
}
