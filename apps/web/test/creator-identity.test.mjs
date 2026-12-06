import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Vectra Web prompt identifies its creator and repository', async () => {
  const source = await readFile(new URL('../server/server.mjs', import.meta.url), 'utf8');
  assert.match(source, /Laudari Sudip created it/);
  assert.match(source, /https:\/\/github\.com\/Laudarisd\/vectra/);
});
