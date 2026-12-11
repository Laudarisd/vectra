import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONTEXT_TOKENS, DEFAULT_UPLOAD_MEGABYTES, chosenContextTokens, contextCharacterBudget, lookUpModelLimits } from '../server/ContextAndTokens/model-limits.mjs';

test('the defaults are Claude\'s standard context window and upload size', () => {
  assert.equal(DEFAULT_CONTEXT_TOKENS, 200_000);
  assert.equal(DEFAULT_UPLOAD_MEGABYTES, 30);
  assert.equal(chosenContextTokens(undefined), 200_000);
  assert.equal(chosenContextTokens('abc'), 200_000);
  assert.equal(chosenContextTokens(50), 2_000, 'too small is raised to the minimum');
  assert.equal(chosenContextTokens(9_000_000), 2_000_000, 'too large is cut to the maximum');
});

test('the budget is the user\'s choice, never more than a local model can hold', () => {
  assert.equal(contextCharacterBudget(200_000), 600_000, 'the default keeps the previous cloud budget');
  assert.ok(contextCharacterBudget(1_000_000) > contextCharacterBudget(200_000), 'a larger choice lets more through');
  assert.equal(contextCharacterBudget(200_000, 8192), contextCharacterBudget(8192, 8192), 'a small local window wins over a large choice');
  assert.ok(contextCharacterBudget(4_000, 8192) < contextCharacterBudget(200_000, 8192), 'a smaller choice is respected on a local model too');
});

test('what a model supports comes from its provider when the provider publishes it', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    const target = String(url);
    if (target === 'https://api.anthropic.com/v1/models/claude-opus-5-5') { assert.equal(init.headers['x-api-key'], 'key'); return Response.json({ max_input_tokens: 1_000_000, max_tokens: 128_000 }); }
    if (target.endsWith('/models/gemini-pro')) return Response.json({ inputTokenLimit: 1_048_576, outputTokenLimit: 8192 });
    if (target === 'http://127.0.0.1:8080/props') return Response.json({ default_generation_settings: { n_ctx: 8192 } });
    return new Response('not found', { status: 404 });
  };
  try {
    assert.deepEqual(await lookUpModelLimits({ provider: 'anthropic', apiKey: 'key', model: 'claude-opus-5-5' }), { contextTokens: 1_000_000, outputTokens: 128_000, source: 'Anthropic' });
    assert.equal((await lookUpModelLimits({ provider: 'gemini', apiKey: 'key', model: 'gemini-pro' })).contextTokens, 1_048_576);
    assert.equal((await lookUpModelLimits({ provider: 'openaiCompatible', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm' })).contextTokens, 8192);
    assert.equal((await lookUpModelLimits({ provider: 'llamaCpp', localContextTokens: 16384 })).contextTokens, 16384);
    assert.equal((await lookUpModelLimits({ provider: 'openai', apiKey: 'key', model: 'gpt' })).contextTokens, null, 'unknown is reported as unknown, not guessed');
    assert.equal((await lookUpModelLimits({ provider: 'anthropic', apiKey: 'key', model: 'missing' })).contextTokens, null, 'a failed lookup never throws');
  } finally {
    global.fetch = originalFetch;
  }
});
