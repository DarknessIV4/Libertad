// Times a real group file transfer between two members on a local test network: node scripts/bench-group-file.ts <project root> <label> <MB>
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
const root = path.resolve(process.argv[2]), label = process.argv[3], MB = Number(process.argv[4] ?? 300);
const I = (p: string) => import(path.join(root, p));
const { generateIdentity } = await I('electron/identity.ts');
const { P2p, FriendStore, keySeed, callKeySeed } = await I('electron/p2p-core.ts');
const { GroupStore, setGroupShare } = await I('electron/group-store.ts');
const { toHex } = await I('src/core/group-wire.ts');
const DHT = (await import(path.join(root, 'node_modules/hyperdht/index.js'))).default;
const createTestnet = (await import(path.join(root, 'node_modules/hyperdht/testnet.js'))).default;
const isNew = (await fs.readFile(path.join(root, 'electron/group-file-io.ts'), 'utf8')).includes('PlacedWriter');
async function peer(bootstrap: unknown, name: string, dir: string) {
  const pem = generateIdentity(name).keyPem;
  const dht = new DHT({ bootstrap });
  const keyPair = DHT.keyPair(keySeed(pem));
  const store = new FriendStore(path.join(dir, `${name}.json`)); await store.load();
  const gstore = new GroupStore(path.join(dir, `${name}-groups`)); await gstore.load();
  const p: any = { dht, friendKey: toHex(keyPair.publicKey), states: [], chat: [], files: [], now: () => p.states.at(-1) };
  p.node = new P2p({ dht, keyPair, callKeyPair: DHT.keyPair(callKeySeed(pem)), store, name, retryMs: [200, 400], ringMs: 4000, groupGraceMs: 700, groupJoinMs: 8000, groupStore: gstore, onState: (s: any) => p.states.push(s), onAudio: () => {}, onGroupChat: (_i: string, m: any) => p.chat.push(m), onGroupFile: (e: any) => p.files.push(e) });
  return p;
}
const until = async (c: () => boolean, ms = 120000) => { const end = Date.now() + ms; while (!c()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 20)); } };
setGroupShare(true, true, true);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bench-'));
const net = await createTestnet(4);
const [a, b] = [await peer(net.bootstrap, 'Ann', dir), await peer(net.bootstrap, 'Bob', dir)];
for (const p of [a, b]) await p.node.start();
await a.node.addFriend(b.friendKey); await b.node.addFriend(a.friendKey);
await until(() => a.now().friends.some((f: any) => f.online));
const id = await a.node.createSavedGroup('Crew', [b.friendKey]);
await until(() => b.now().group?.state === 'ringing'); b.node.acceptGroup();
await until(() => b.now().groups.some((g: any) => g.id === id));
b.node.leaveGroup(); a.node.leaveGroup();
await until(() => !!a.now().groups[0]?.members.find((m: any) => !m.self)?.online);

const size = MB * 1024 * 1024;
const src = path.join(dir, 'src.bin');
const fh = await fs.open(src, 'w'); const hash = createHash('sha256');
for (let off = 0; off < size; off += 8 << 20) { const c = randomBytes(Math.min(8 << 20, size - off)); hash.update(c); await fh.write(c); }
await fh.close(); const h = hash.digest('hex');

// the page's side: read the file and hand it over the way the page of that version does
const t0 = performance.now();
const up = a.node.beginGroupFile(id, 'big.bin', size, 'application/octet-stream');
const rf = await fs.open(src, 'r');
const PIECE = isNew ? 1 << 20 : 256 * 1024, FLY = isNew ? 2 : 1;
const fly: Promise<boolean>[] = [];
for (let off = 0; off < size; off += PIECE) {
  const buf = new Uint8Array(Math.min(PIECE, size - off)); await rf.read(buf, 0, buf.length, off);
  fly.push(Promise.resolve(a.node.groupFilePiece(up, off, buf)));
  if (fly.length >= FLY) if (!await fly.shift()) throw new Error('piece');
}
await Promise.all(fly); await rf.close();
const tPieces = performance.now() - t0;
const ok = await a.node.endGroupFile(up, '');
const tUpload = performance.now() - t0;
if (!ok) throw new Error('upload failed');
await until(() => b.chat.some((m: any) => m.file?.h === h));

const lag = monitorEventLoopDelay({ resolution: 5 }); lag.enable();
const t1 = performance.now();
b.node.getGroupFile(id, h);
await until(() => b.files.some((e: any) => e.h === h && (e.state === 'done' || e.state === 'failed')), 600000);
const tDl = performance.now() - t1; lag.disable();
const last = b.files.at(-1);
const info = b.node.groupFileInfo(id, h);
const good = last.state === 'done' && info && createHash('sha256').update(await fs.readFile(info.path)).digest('hex') === h;
console.log(JSON.stringify({ label, MB, upload_pieces_s: +(tPieces / 1000).toFixed(2), upload_total_s: +(tUpload / 1000).toFixed(2), upload_tail_after_last_piece_s: +((tUpload - tPieces) / 1000).toFixed(2), download_s: +(tDl / 1000).toFixed(2), download_MBps: +(MB / (tDl / 1000)).toFixed(0), loop_lag_max_ms: +(lag.max / 1e6).toFixed(1), loop_lag_p99_ms: +(lag.percentile(99) / 1e6).toFixed(1), verified: !!good }));
for (const p of [a, b]) await p.node.stop().catch(() => {}); for (const p of [a, b]) await p.dht.destroy().catch(() => {}); await net.destroy(); await fs.rm(dir, { recursive: true, force: true });
process.exit(0);
