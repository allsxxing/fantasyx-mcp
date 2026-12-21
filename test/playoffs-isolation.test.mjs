import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('build-content only lists seasons/ keys in manifest.seasons', async () => {
  const src = await readFile(join(ROOT, 'scripts/build-content.mjs'), 'utf8');
  assert.match(src, /key\.startsWith\('seasons\/'\)/);
  assert.doesNotMatch(src, /startsWith\('playoffs\/'\)/);
});

test('HQ season loader keys stay under seasons/', async () => {
  const page = await readFile(join(ROOT, 'src/app/page.tsx'), 'utf8');
  assert.match(page, /getData<Season>\(`seasons\/\$\{year\}`\)/);
  assert.match(page, /playoffs\/2026-chopped/);
});
