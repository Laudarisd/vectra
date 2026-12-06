const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

test('extension exposes a dedicated, honest Claude API connection', () => {
  const extension = readFileSync('src/extension.ts', 'utf8');
  const view = readFileSync('src/ui/ChatViewProvider.ts', 'utf8');
  const script = readFileSync('media/main.js', 'utf8');
  assert.match(extension, /registerCommand\('vectra\.connectClaude'/);
  assert.match(extension, /https:\/\/platform\.claude\.com\/settings\/keys/);
  assert.match(extension, /subscriptions and API usage are separate/i);
  assert.match(extension, /registerCommand\('vectra\.selectCloudConnection'/);
  assert.match(view, /id="cloudConnectionButton"/);
  assert.doesNotMatch(view, /id="claudeButton"/);
  assert.match(script, /type: 'selectCloudConnection'/);
});
