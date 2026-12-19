import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DmonParser, parseNames, nvidiaNow } from '../src/core/gpu-sample.ts';

const OUT = `# gpu    pwr  gtemp  mtemp     sm    mem    enc    dec    jpg    ofa     fb   bar1   ccpm
# Idx      W      C      C      %      %      %      %      %      %     MB     MB     MB
    0     14     45      -      3      1      0      0      0      0    812      5      0
    0     21     47      -     12      4     38      9      0      0    934      5      0
`;

test('dmon rows are read by column name and the last row of a chip wins', () => {
  const p = new DmonParser();
  p.push(OUT);
  const names = parseNames('0, NVIDIA GeForce RTX 3050 6GB Laptop GPU, 6144\n');
  const [g] = nvidiaNow(p.rows, names);
  assert.equal(g.name, 'NVIDIA GeForce RTX 3050 6GB Laptop GPU');
  assert.equal(g.util, 12);
  assert.equal(g.enc, 38);
  assert.equal(g.dec, 9);
  assert.equal(g.vramUsedMB, 934);
  assert.equal(g.vramTotalMB, 6144);
  assert.equal(g.powerW, 21);
  assert.equal(g.tempC, 47);
});

test('a header that arrived in an earlier chunk still applies, and "-" is left out', () => {
  const p = new DmonParser();
  p.push(OUT.split('\n').slice(0, 2).join('\n') + '\n');
  p.push('    0     14     45      -      3      1      0      0      0      0    812      5      0\n');
  assert.equal(p.rows.get(0)?.sm, 3);
  assert.equal(p.rows.get(0)?.mtemp, undefined);
});

test('text without a header or with junk gives nothing', () => {
  const p = new DmonParser();
  p.push('NVIDIA-SMI has failed because it couldn\'t communicate with the NVIDIA driver.\n');
  assert.equal(p.rows.size, 0);
});
