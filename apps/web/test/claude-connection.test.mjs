import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Web offers a guided Claude API connection without claiming consumer OAuth', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../public/js/app.js', import.meta.url), 'utf8');
  assert.match(html, /Claude \(Anthropic API key\)/);
  assert.match(html, /https:\/\/platform\.claude\.com\/settings\/keys/);
  assert.match(html, /subscriptions and API usage are separate/i);
  assert.match(script, /claudeConnectHelp\.hidden = value !== 'anthropic'/);
});
