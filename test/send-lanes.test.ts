import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sender, pumpRouted, SEND_LANES } from '../src/core/file-transfer.ts';

const tick = (ms: number) => new Promise(r => setTimeout(r, ms));
const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);

function host(sender: Sender, opts: { read?: (file: string, k: number) => Promise<Uint8Array | null>; delay?: (k: number, to: number[]) => number; fail?: (k: number, r: number) => boolean } = {}) {
  const log = { sent: [] as string[], done: [] as { r: number; at: number }[], gone: [] as number[], running: 0, peak: 0, order: [] as string[] };
  const h = {
    sender, alive: () => true,
    read: opts.read ?? (async () => new Uint8Array(4)),
    deliver: async (_f: string, k: number, _b: Uint8Array, to: number[]) => {
      log.running++; log.peak = Math.max(log.peak, log.running);
      await tick(opts.delay?.(k, to) ?? 5);
      log.running--;
      const failed = to.filter(r => opts.fail?.(k, r));
      for (const r of to) if (!failed.includes(r)) log.sent.push(`${r}:${k}`);
      return failed;
    },
    done: (rs: number[], _f: string) => { for (const r of rs) log.done.push({ r, at: log.sent.filter(x => x.startsWith(`${r}:`)).length }); },
    gone: (rs: number[]) => { log.gone.push(...rs); },
  };
  return { h, log };
}

test('one receiver gets several pieces at once, each exactly once', async () => {
  const s = new Sender();
  s.want('f', 1, range(0, 40));
  const { h, log } = host(s);
  await pumpRouted(h);
  assert.equal(log.peak, SEND_LANES);
  assert.deepEqual(log.sent.map(x => Number(x.split(':')[1])).sort((a, b) => a - b), range(0, 40));
});

test('done goes out only after every piece the receiver asked for has been sent, whichever lane carried it', async () => {
  const s = new Sender();
  s.want('f', 1, range(0, 12));
  // The first piece is slow: the last piece is sent long before it
  const { h, log } = host(s, { delay: k => (k === 0 ? 80 : 3) });
  await pumpRouted(h);
  assert.deepEqual(log.done, [{ r: 1, at: 12 }], 'told once, with all 12 delivered');
});

test('a slow receiver does not hold up the others', async () => {
  const s = new Sender();
  s.want('f', 1, range(0, 8));  // receiver 1 takes long for each piece
  s.want('g', 2, range(0, 8));
  const t0 = Date.now();
  const finished: Record<number, number> = {};
  const { h } = host(s, { delay: (_k, to) => (to.includes(1) ? 40 : 2) });
  const done = h.done;
  h.done = (rs, f) => { done(rs, f); for (const r of rs) finished[r] = Date.now() - t0; };
  await pumpRouted(h);
  assert.ok(finished[2] < finished[1] / 2, `fast one done at ${finished[2]} ms, slow one at ${finished[1]} ms`);
});

test('a piece sent to several receivers at once is read once and everyone is told when theirs is complete', async () => {
  const s = new Sender();
  s.want('f', 1, [0, 1, 2]);
  s.want('f', 2, [1, 2, 3]);
  let reads = 0;
  const { h, log } = host(s, { read: async () => { reads++; return new Uint8Array(1); } });
  await pumpRouted(h);
  assert.equal(reads, 4);
  assert.deepEqual([...log.sent].sort(), ['1:0', '1:1', '1:2', '2:1', '2:2', '2:3']);
  assert.deepEqual(log.done.map(d => d.r).sort(), [1, 2]);
  assert.ok(log.done.every(d => d.at === 3));
});

test('a piece that could not be sent is reported, and that receiver is not told it is done', async () => {
  const s = new Sender();
  s.want('f', 1, range(0, 6));
  const { h, log } = host(s, { fail: k => k === 5 });
  await pumpRouted(h);
  assert.deepEqual(log.gone, [1]);
  assert.deepEqual(log.done, []);
});

test('a file that cannot be read any more is dropped for everyone waiting', async () => {
  const s = new Sender();
  s.want('f', 1, range(0, 10));
  s.want('f', 2, range(0, 10));
  const { h, log } = host(s, { read: async () => null });
  await pumpRouted(h);
  assert.ok(log.gone.includes(1) && log.gone.includes(2));
  assert.equal(s.busy, false);
  assert.deepEqual(log.sent, []);
});

test('a new request that arrives while pieces are going out is picked up', async () => {
  const s = new Sender();
  s.want('f', 1, range(0, 6));
  const { h, log } = host(s, { delay: () => 10 });
  const run = pumpRouted(h);
  await tick(15);
  s.want('g', 2, range(0, 6));
  await run;
  assert.equal(log.sent.filter(x => x.startsWith('2:')).length, 6);
  assert.equal(log.sent.filter(x => x.startsWith('1:')).length, 6);
  assert.deepEqual(log.done.map(d => d.r).sort(), [1, 2]);
});

test('lanes can be set; one lane is the old one-at-a-time behaviour', async () => {
  const s = new Sender();
  s.want('f', 1, range(0, 10));
  const { h, log } = host(s);
  await pumpRouted(h, 1);
  assert.equal(log.peak, 1);
});
