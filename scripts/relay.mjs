// A blind relay for friends whose routers cannot connect directly. Run it on a computer with a public IP and open UDP
// (a small server): `node scripts/relay.mjs`. It prints a line to put in Settings > Networking, DHT bootstrap nodes,
// on the devices. It passes encrypted bytes along and cannot read them.
import DHT from 'hyperdht';
import blindRelay from 'blind-relay';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = process.env.RELAY_SEED_FILE || 'relay.seed';
if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
const keyPair = DHT.keyPair(Buffer.from(readFileSync(file, 'utf8').trim(), 'hex'));

const dht = new DHT();
const relay = new blindRelay.Server({ createStream: opts => dht.createRawStream({ ...opts, framed: true }) });
const server = dht.createServer(socket => {
  socket.on('error', () => {});
  relay.accept(socket, { id: socket.remotePublicKey }).on('error', () => {});
});
await server.listen(keyPair);
console.log(`relay:${keyPair.publicKey.toString('hex')}`);
process.once('SIGINT', async () => { await dht.destroy(); process.exit(0); });
