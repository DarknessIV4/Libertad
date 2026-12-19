import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sender } from '../src/core/file-transfer.ts';

// What Sender.next did before pieces were kept in order: look through the whole set for the lowest
class Ref {
  wants = new Map<string, Map<number, Set<number>>>();
  turns: [string, number][] = [];
  want(file: string, receiver: number, pieces: number[]) {
    let by = this.wants.get(file);
    if (!pieces.length) { by?.delete(receiver); if (by && !by.size) this.wants.delete(file); this.turns = this.turns.filter(([f, r]) => f !== file || r !== receiver); return; }
    if (!by) this.wants.set(file, by = new Map());
    by.set(receiver, new Set(pieces));
    if (!this.turns.some(([f, r]) => f === file && r === receiver)) this.turns.push([file, receiver]);
  }
  next() {
    if (!this.turns.length) return null;
    const turn = this.turns.splice(0, 1)[0];
    const [file, receiver] = turn;
    const by = this.wants.get(file)!;
    let piece = Infinity;
    for (const p of by.get(receiver)!) if (p < piece) piece = p;
    const to: number[] = [], finished: number[] = [];
    for (const [r, set] of by) { if (!set.delete(piece)) continue; to.push(r); if (!set.size) finished.push(r); }
    for (const r of finished) { by.delete(r); if (r !== receiver) this.turns = this.turns.filter(([f, x]) => f !== file || x !== r); }
    if (!by.size) this.wants.delete(file);
    if (!finished.includes(receiver)) this.turns.push(turn);
    return { file, piece, to, finished };
  }
}

test('Sender gives the same pieces in the same order as the plain scan, also when wants change meanwhile', () => {
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 300; round++) {
    const a = new Sender(), b = new Ref();
    for (let step = 0; step < 60; step++) {
      const op = rnd(10);
      if (op < 3) {
        const file = 'f' + rnd(2), r = rnd(3);
        const pieces = Array.from({ length: rnd(40) }, () => rnd(80));
        a.want(file, r, pieces); b.want(file, r, pieces);
      } else {
        assert.deepEqual(a.next(), b.next());
      }
    }
    let x: unknown, y: unknown;
    do { x = a.next(); y = b.next(); assert.deepEqual(x, y); } while (x);
  }
});

test('a big file takes about the same time at the end as at the start', () => {
  const s = new Sender();
  const n = 300_000;
  s.want('f', 1, Array.from({ length: n }, (_, i) => i));
  const t0 = performance.now();
  let k = 0;
  while (s.next()) k++;
  assert.equal(k, n);
  assert.ok(performance.now() - t0 < 3000, 'took ' + (performance.now() - t0));
});
