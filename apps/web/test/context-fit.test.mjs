import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { LIGHT_SYSTEM_PROMPT, adaptationNotice, learnFromOverflow, lightRequest, planRequest, readOverflow, readServerWindow, sendFitted } from '../server/ContextAndTokens/context-fit.mjs';

// The error llama.cpp sends when a request is longer than the model's window.
function overflowError(promptTokens, windowTokens) {
  return new Error(`HTTP 400: ${JSON.stringify(overflowBody(promptTokens, windowTokens))}`);
}

// The JSON body of that error.
function overflowBody(promptTokens, windowTokens) {
  return { error: { code: 400, message: `request (${promptTokens} tokens) exceeds the available context size (${windowTokens} tokens), try increasing it`, type: 'exceed_context_size_error', n_prompt_tokens: promptTokens, n_ctx: windowTokens } };
}

// The text characters a plain chat request carries.
function requestCharacters(request) {
  const messages = request.messages.reduce((total, message) => total + message.content.length, 0);
  return request.system.length + messages + request.attachments.reduce((total, file) => total + file.text.length, 0);
}

// A long conversation and a long document, far larger than any small window.
const longMessages = [
  ...Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `Earlier message ${index}. ${'history '.repeat(300)}` })),
  { role: 'user', content: 'What does the report say about revenue?' }
];
const longAttachments = [{ name: 'report.pdf', mime: 'application/pdf', kind: 'pdf', text: 'Revenue grew. '.repeat(5000), base64: '' }];

test('the budget scales with the window and never exceeds it', () => {
  let previous = 0;
  for (const windowTokens of [2048, 4096, 8192]) {
    const fit = planRequest({ chosenTokens: 200_000, serverTokens: windowTokens, userCharacters: 40 });
    assert.ok(fit.contentCharacters > previous, `${windowTokens} holds more than the window before it`);
    assert.ok(fit.contentCharacters / 3.3 < windowTokens, `${windowTokens}: history and documents stay inside the window`);
    previous = fit.contentCharacters;
    const request = lightRequest({ fit, messages: longMessages, latestUser: longMessages.at(-1).content, attachments: longAttachments, evidence: 'web evidence '.repeat(2000) });
    assert.ok(requestCharacters(request) / 3.3 + request.maxTokens <= windowTokens, `${windowTokens}: prompt plus answer fit in the window`);
    assert.match(request.messages.at(-1).content, /^What does the report say about revenue\?/, 'the latest message is sent whole');
    assert.ok(request.attachments[0].text.length > 0 && request.maxTokens >= windowTokens * 0.25, `${windowTokens}: file text is included and a quarter of the window is left for the answer`);
  }
  assert.ok(planRequest({ chosenTokens: 2_000, serverTokens: 8192 }).contentCharacters < planRequest({ chosenTokens: 200_000, serverTokens: 8192 }).contentCharacters, 'a smaller choice in Settings is still respected');
});

test('a tiny window gets the short plain chat and a large one keeps the agent', () => {
  assert.equal(planRequest({ chosenTokens: 200_000, serverTokens: 2048, userCharacters: 40 }).light, true);
  assert.deepEqual([4096, 8192, 32768].map((tokens) => planRequest({ chosenTokens: 200_000, serverTokens: tokens, userCharacters: 40 })).map((fit) => [fit.light, fit.toolLevel]), [[false, 2], [false, 1], [false, 0]], 'tool descriptions shrink step by step');
  const unknown = planRequest({ chosenTokens: 200_000 });
  assert.deepEqual([unknown.light, unknown.toolLevel, unknown.known, unknown.windowTokens], [false, 0, false, 8192], 'an unknown window is not treated as small');
  assert.equal(planRequest({ chosenTokens: 200_000, serverTokens: 2048, launchTokens: 8192 }).windowTokens, 2048, 'what the server reports wins over the launch setting');
  assert.equal(planRequest({ chosenTokens: 200_000, launchTokens: 16384 }).windowTokens, 16384);
});

test('an overflow error is read into the real window', () => {
  assert.deepEqual(readOverflow(overflowError(4177, 2048)), { windowTokens: 2048, promptTokens: 4177 });
  assert.deepEqual(readOverflow(new Error('request (4177 tokens) exceeds the available context size (2048 tokens)')), { windowTokens: 2048, promptTokens: 4177 });
  assert.deepEqual(readOverflow(new Error('ContextWindowExceededError: maximum context length is 8192 tokens')), { windowTokens: 8192, promptTokens: 0 });
  assert.equal(readOverflow(new Error('HTTP 400: {"error":"tools are not supported"}')), null);
  const fit = planRequest({ baseUrl: 'http://127.0.0.1:1/v1', model: 'learned', chosenTokens: 200_000 });
  assert.equal(learnFromOverflow(fit, overflowError(4177, 2048)), true);
  assert.deepEqual([fit.windowTokens, fit.known], [2048, true]);
  assert.equal(adaptationNotice(fit), 'This model reads 2,048 tokens at a time, so Vectra is sending a shorter request.');
  assert.equal(adaptationNotice(fit), '', 'the notice is shown once');
  assert.equal(learnFromOverflow(fit, new Error('too many tokens')), true);
  assert.equal(fit.windowTokens, 1024, 'with no number in the error the window is halved');
  assert.equal(learnFromOverflow(fit, new Error('HTTP 500')), false);
});

test('the real window is read from a local server and remembered', async () => {
  let asked = 0;
  const server = http.createServer((req, res) => { asked++; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ default_generation_settings: { n_ctx: 2048 } })); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    assert.equal(await readServerWindow({ baseUrl, model: 'tiny' }), 2048);
    assert.equal(await readServerWindow({ baseUrl, model: 'tiny' }), 2048);
    assert.equal(asked, 1, 'the second answer comes from memory');
    assert.equal(await readServerWindow({ baseUrl: 'https://example.invalid/v1', model: 'remote' }), 0, 'a remote address is never asked');
    assert.equal(await readServerWindow({ baseUrl: 'http://127.0.0.1:1/v1', model: 'learned' }), 2048, 'a window learned from an error is remembered too');
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('a rejected request is shortened and sent again, at most twice', async () => {
  // This fake model counts one token per character, far more than the estimate expects.
  const sizes = [];
  const send = async (request) => {
    const tokens = requestCharacters({ system: '', ...request });
    sizes.push(tokens);
    if (tokens > 2048) throw overflowError(tokens, 2048);
    return 'answer';
  };
  const fit = planRequest({ baseUrl: 'http://127.0.0.1:2/v1', model: 'retry', chosenTokens: 200_000 });
  let notices = 0;
  const first = { messages: longMessages, attachments: longAttachments };
  assert.equal(await sendFitted({ fit, first, messages: longMessages, latestUser: longMessages.at(-1).content, attachments: longAttachments, evidence: '', onAdapt: () => notices++ }, send), 'answer');
  assert.ok(sizes.length >= 2 && sizes.length <= 3, 'one first try and at most two retries');
  assert.ok(sizes.every((size, index) => index === 0 || size < sizes[index - 1]), 'every retry is smaller than the one before');
  assert.ok(notices >= 1);
  assert.equal(fit.windowTokens, 2048);

  // A message that cannot fit even alone ends in one plain sentence, not raw JSON.
  const hugeQuestion = 'word '.repeat(3000);
  const failing = sendFitted({ fit: planRequest({ chosenTokens: 200_000, serverTokens: 2048 }), messages: [{ role: 'user', content: hugeQuestion }], latestUser: hugeQuestion, attachments: [], evidence: '' }, send);
  await assert.rejects(failing, (error) => /^Your message is longer than this model can read at once \(2,048 tokens\)/.test(error.message) && !/[{}]/.test(error.message));

  // Any other failure is passed on untouched.
  await assert.rejects(sendFitted({ fit: planRequest({ chosenTokens: 200_000 }), first, messages: longMessages, latestUser: '', attachments: [], evidence: '' }, async () => { throw new Error('HTTP 500: boom'); }), /HTTP 500: boom/);
});

// Starts Vectra's web server on a free port, runs fn against it, then stops it.
async function withVectraServer(fn) {
  const probe = http.createServer();
  const port = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)));
  await new Promise((resolve) => probe.close(resolve));
  const databasePath = join(tmpdir(), `vectra-test-${randomUUID()}.sqlite`);
  const child = spawn(process.execPath, ['server/server.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, VECTRA_PORT: String(port), VECTRA_HOST: '127.0.0.1', VECTRA_DATABASE_PATH: databasePath }, stdio: 'ignore' });
  try {
    for (let tries = 0; tries < 150; tries++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await Promise.all(['', '-wal', '-shm'].map((suffix) => rm(`${databasePath}${suffix}`, { force: true }).catch(() => {})));
  }
}

// A fake OpenAI-compatible model that, like llama.cpp, refuses any request over its window.
// It counts about one token per 3.3 characters of the request body.
async function tinyModelServer(windowTokens, { reportsWindow }) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/props') {
      if (!reportsWindow) res.statusCode = 404;
      return res.end(JSON.stringify(reportsWindow ? { default_generation_settings: { n_ctx: windowTokens } } : {}));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const promptTokens = Math.ceil(raw.length / 3.3);
    requests.push({ promptTokens, body });
    if (promptTokens > windowTokens) { res.statusCode = 400; return res.end(JSON.stringify(overflowBody(promptTokens, windowTokens))); }
    if (!body.stream) return res.end(JSON.stringify({ choices: [{ message: { content: 'The answer is four.' }, finish_reason: 'stop' }] }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'The answer is four.' } }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

// Posts one chat and collects the answer text, progress lines and any error from the event stream.
async function chat(root, body) {
  const response = await fetch(`${root}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const result = { text: '', progress: [], error: '' };
  for (const line of (await response.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const event = JSON.parse(line.slice(6));
    if (typeof event.delta === 'string') result.text += event.delta;
    if (event.progress) result.progress.push(event.progress);
    if (event.error) result.error = event.error;
  }
  return result;
}

// A long conversation ending in a short question, as the browser would send it.
const chatMessages = [
  { role: 'user', content: `Here are my notes. ${'note '.repeat(1500)}` },
  { role: 'assistant', content: `Thanks. ${'reply '.repeat(1500)}` },
  { role: 'user', content: 'What is 2+2?' }
];

test('chat with a 2,048-token model that reports its window answers on the first try', async () => {
  const model = await tinyModelServer(2048, { reportsWindow: true });
  try {
    await withVectraServer(async (root) => {
      const result = await chat(root, { provider: 'openaiCompatible', baseUrl: model.baseUrl, model: 'tiny', messages: chatMessages, attachments: [] });
      assert.equal(result.error, '');
      assert.equal(result.text, 'The answer is four.');
      assert.equal(model.requests.length, 1, 'nothing was rejected');
      const sent = model.requests[0];
      assert.equal(sent.body.messages[0].content, LIGHT_SYSTEM_PROMPT);
      assert.equal(sent.body.tools, undefined);
      assert.equal(sent.body.messages.at(-1).content[0].text, 'What is 2+2?');
      assert.ok(sent.body.messages.length > 2, 'recent history that fits is kept');
      assert.ok(sent.promptTokens + sent.body.max_tokens <= 2048, 'prompt and answer fit in the window');
      assert.deepEqual(result.progress.filter((line) => /shorter/.test(line)), ['This model reads 2,048 tokens at a time, so Vectra is sending a shorter request.']);
    });
  } finally { await new Promise((resolve) => model.server.close(resolve)); }
});

test('chat with a small model that does not report its window recovers from the rejection', async () => {
  const model = await tinyModelServer(1024, { reportsWindow: false });
  try {
    await withVectraServer(async (root) => {
      const body = { provider: 'openaiCompatible', baseUrl: model.baseUrl, model: 'tiny', messages: chatMessages, attachments: [] };
      const result = await chat(root, body);
      assert.equal(result.error, '', 'no error reaches the user');
      assert.equal(result.text, 'The answer is four.');
      assert.ok(model.requests.length > 1 && model.requests[0].promptTokens > 1024, 'the first request really was rejected');
      assert.equal(result.progress.filter((line) => /shorter/.test(line)).length, 1, 'one plain line explains the shorter request');
      // The window is remembered, so the next chat is sized correctly straight away.
      const before = model.requests.length;
      const second = await chat(root, body);
      assert.equal(second.text, 'The answer is four.');
      assert.equal(model.requests.length, before + 1);

      // Only a message that cannot fit by itself is refused, in one plain sentence.
      const refused = await chat(root, { ...body, messages: [{ role: 'user', content: 'word '.repeat(2000) }] });
      assert.match(refused.error, /^Your message is longer than this model can read at once \(1,024 tokens\)/);
      assert.doesNotMatch(refused.error, /[{}]|HTTP 400/);
    });
  } finally { await new Promise((resolve) => model.server.close(resolve)); }
});
