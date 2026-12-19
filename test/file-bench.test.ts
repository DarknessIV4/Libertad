import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { runFileBench } from '../electron/file-bench.ts';

test('the file sharing test passes a file through every step and checks the hash', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fb-'));
  const f = path.join(dir, 'a.bin');
  writeFileSync(f, randomBytes(5_000_003));
  const r = await runFileBench(f, 0);
  assert.equal(r.error, undefined);
  assert.equal(r.verified, true);
  assert.equal(r.testedBytes, 5_000_003);
  assert.equal(r.phases.length, 5);
  assert.ok(r.phases.every(p => p.mbps > 0));
  const part = await runFileBench(f, 1_000_000);
  assert.equal(part.testedBytes, 1_000_000);
  assert.equal(part.verified, true);
  assert.ok((await runFileBench(dir, 0)).error);
  rmSync(dir, { recursive: true, force: true });
});
