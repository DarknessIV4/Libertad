import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Every color scheme must stay readable: text on the surfaces it sits on, and the label on an accent button.
// The 89 generated schemes (themes-generated.css / .ts, made by `npm run themes`) are read when they are there; a tree
// without them is checked on the hand-made ones alone.
const here = (dir: string, f: string) => path.resolve(import.meta.dirname, '../src', dir, f);
const readAll = (files: string[]) => files.filter(f => existsSync(f)).map(f => readFileSync(f, 'utf8')).join('\n');
const generated = existsSync(here('', 'themes-generated.css')) && existsSync(here('lib', 'themes-generated.ts'));
const css = readAll([here('', 'themes.css'), here('', 'themes-generated.css')]);
// Only the THEMES list: settings.svelte.ts has other { id, name } lists (message layouts) that are not color schemes
const settingsSrc = readFileSync(here('lib', 'settings.svelte.ts'), 'utf8');
const themeList = settingsSrc.slice(settingsSrc.indexOf('export const THEMES'));
const settings = themeList.slice(0, themeList.indexOf('\n];')) + '\n' + readAll([here('lib', 'themes-generated.ts')]);

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const themes = [...css.matchAll(/\[data-theme-preview="([\w-]+)"\] \{([^}]*)\}/g)].map(m => ({
  id: m[1],
  vars: Object.fromEntries([...m[2].matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/gi)].map(v => [v[1], v[2]]))
}));

test('every scheme in the settings list has its colors, and the other way round', () => {
  const listed = [...settings.matchAll(/\{ id: '([\w-]+)', name:/g)].map(m => m[1]).sort();
  assert.deepEqual(themes.map(t => t.id).sort(), listed);
  // 6 made by hand and the one the app starts with, and with the generated ones 100 in all
  if (generated) assert.equal(listed.length, 100);
  else assert.ok(listed.length >= 7, `only ${listed.length} schemes`);
});

for (const t of themes) {
  test(`${t.id}: text is readable`, () => {
    const v = t.vars;
    for (const bg of ['--bg-0', '--bg-1', '--bg-2']) {
      assert.ok(contrast(v['--text'], v[bg]) >= 7, `text on ${bg}: ${contrast(v['--text'], v[bg]).toFixed(1)}`);
      assert.ok(contrast(v['--text-dim'], v[bg]) >= 4.5, `dim text on ${bg}: ${contrast(v['--text-dim'], v[bg]).toFixed(1)}`);
    }
    assert.ok(contrast(v['--accent-text'], v['--accent']) >= 3.5, `accent label: ${contrast(v['--accent-text'], v['--accent']).toFixed(1)}`);
    assert.ok(contrast(v['--link'], v['--bg-2']) >= 4, `link: ${contrast(v['--link'], v['--bg-2']).toFixed(1)}`);
  });
}
