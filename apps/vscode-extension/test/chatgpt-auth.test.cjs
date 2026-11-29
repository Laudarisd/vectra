const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const auth = readFileSync(join(root, 'src/auth/chatgpt/ChatGPTAuthManager.ts'), 'utf8');
const provider = readFileSync(join(root, 'src/providers/ChatGPTProvider.ts'), 'utf8');
const ui = readFileSync(join(root, 'src/ui/ChatViewProvider.ts'), 'utf8');

test('ChatGPT sign-in uses PKCE, loopback-only callback, state and nonce validation, and secure storage', () => {
  assert.match(auth, /code_challenge_method', 'S256'/);
  assert.match(auth, /127\.0\.0\.1/);
  assert.match(auth, /state !== expectedState/);
  assert.match(auth, /payload\.nonce !== nonce/);
  assert.match(auth, /context\.secrets\.store/);
  assert.match(auth, /chatgpt\.tokens\.use\.direct/);
  assert.doesNotMatch(auth, /localhost/);
});

test('ChatGPT inference stays in the existing Vectra harness and uses the supported route', () => {
  assert.match(provider, /https:\/\/api\.openai\.com\/v1\/responses/);
  assert.match(provider, /store: false/);
  assert.match(provider, /stream: true/);
  assert.match(ui, /connectChatGPT/);
  assert.match(ui, /this\.controller\.run/);
});
