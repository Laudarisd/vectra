const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyTurn,
  formatRecentHistory,
  isStatusOnlyReply,
  sanitizeHistoricalContent
} = require('../build/AgentManagement/ConversationContext.js');

const message = (role, content) => ({ id: Math.random().toString(), role, content, createdAt: Date.now() });

test('historical tool envelopes retain their summary but never their actions', () => {
  const stale = JSON.stringify({
    message: 'I planned the old document.',
    actions: [{ type: 'create_document', path: 'test.md', content: 'old task' }],
    done: false
  });
  const cleaned = sanitizeHistoricalContent(stale);
  assert.equal(cleaned, 'I planned the old document.');
  assert.doesNotMatch(cleaned, /create_document|test\.md|old task/);
});

test('malformed historical action JSON cannot leak into a later prompt', () => {
  const malformed = '{"message":"Old analysis complete","actions":[{"type":"create_document","path":"test.md","content":"unfinished';
  const cleaned = sanitizeHistoricalContent(malformed);
  assert.equal(cleaned, 'Old analysis complete');
  assert.doesNotMatch(cleaned, /create_document|test\.md/);
});

test('history is retained so follow-up questions stay answerable', () => {
  const history = [message('user', 'Create test.md'), message('assistant', 'Working on test.md')];
  const formatted = formatRecentHistory(history);
  assert.match(formatted, /Create test\.md/);
  assert.match(formatted, /Working on test\.md/);
});

test('greetings and questions about Vectra route to the conversational path', () => {
  const chat = [
    'Hello there',
    'hi',
    'How are you?',
    'What do you mean? I am just asking Hello, how are you?',
    'who are you',
    'who created vectra?',
    'thanks!',
    'good morning'
  ];
  for (const text of chat) {
    assert.equal(classifyTurn(text, 'agent'), 'chat', `expected chat for: ${text}`);
  }
});

test('real requests never route to the conversational path', () => {
  const work = [
    'Create a React app in src/',
    'how many files are in this repo?',
    'hello, can you fix the login bug',
    'read package.json',
    'continue',
    'explain this function',
    'ok now add tests',
    'which day is today?'
  ];
  for (const text of work) {
    assert.equal(classifyTurn(text, 'agent'), 'work', `expected work for: ${text}`);
  }
});

test('generic capability questions route to chat even though they name a work verb', () => {
  const chat = ['Do you also edit codes?', 'Can you write code?', 'does it edit code'];
  for (const text of chat) {
    assert.equal(classifyTurn(text, 'agent'), 'chat', `expected chat for: ${text}`);
  }
});

test('capability-shaped phrasing with a concrete target still means work', () => {
  assert.equal(classifyTurn('can you edit src/app.ts', 'agent'), 'work');
  assert.equal(classifyTurn('do you also edit config.json', 'agent'), 'work');
});

test('selection mode and attachments always mean work', () => {
  assert.equal(classifyTurn('hello', 'selection'), 'work');
  assert.equal(classifyTurn('hello', 'ask', true), 'work');
  assert.equal(classifyTurn('', 'agent'), 'work');
});

test('bare status lines are recognized so they never reach the user', () => {
  for (const text of [
    'action completed',
    'The requested task has been completed.',
    'Task completed',
    'done.',
    'no action needed',
    ''
  ]) {
    assert.equal(isStatusOnlyReply(text), true, `expected status-only for: ${text}`);
  }
  for (const text of [
    'I am doing well, thanks for asking! What are you working on?',
    'I read src/app.ts and the route handler is missing an await.',
    'Done — I updated the three config files and left the tests untouched.'
  ]) {
    assert.equal(isStatusOnlyReply(text), false, `expected real reply for: ${text}`);
  }
});

test('Ask mode carries out a plain change instruction but still answers questions about changes', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { isChangeInstruction } = require('../build/AgentManagement/AgentController.js');
  Module._load = originalLoad;
  assert.equal(isChangeInstruction('create a folder agent and inside it create 10 folder for different task like task 1, task 2..'), true);
  assert.equal(isChangeInstruction('can you rename the utils folder to helpers?'), true);
  assert.equal(isChangeInstruction('how do I create a file in Python?'), false);
  assert.equal(isChangeInstruction('What does this module do?'), false);
  assert.equal(isChangeInstruction('explain how files are written in this project'), false);
});

test('a model too small for the Vectra Agent is detected from settings or from the server error', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { knownContextTokens, learnContextLimit, promptCharBudget, tooSmallForVectraAgent } = require('../build/ContextAndTokens/ContextLimits.js');
  Module._load = originalLoad;
  const base = { model: 'm', openaiCompatibleBaseUrl: 'http://localhost:8080/v1', maxContextCharacters: 180000, llamaCppContextSize: 8192, ollamaContextSize: 8192 };

  assert.equal(tooSmallForVectraAgent({ ...base, provider: 'llamaCpp' }), true, 'the default 8192 context cannot hold the agent prompt');
  assert.equal(tooSmallForVectraAgent({ ...base, provider: 'llamaCpp', llamaCppContextSize: 16384 }), false);
  assert.equal(tooSmallForVectraAgent({ ...base, provider: 'anthropic' }), false, 'a cloud model is never assumed small');

  const remote = { ...base, provider: 'openaiCompatible', model: 'served' };
  assert.equal(knownContextTokens(remote), undefined);
  assert.equal(learnContextLimit(remote, new Error('some other failure')), undefined);
  const error = new Error('HTTP 400 Bad Request: {"error":{"code":400,"message":"request (10788 tokens) exceeds the available context size (8192 tokens)","type":"exceed_context_size_error","n_prompt_tokens":10788,"n_ctx":8192}}');
  assert.equal(learnContextLimit(remote, error), 8192);
  assert.equal(tooSmallForVectraAgent(remote), true, 'the next run goes straight to the compact loop');
  assert.ok(promptCharBudget(remote) < 20000, 'prompts are cut to fit the learned context');
});

test('a short go-ahead in Ask mode carries out the change asked for just before', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { confirmsChangeInstruction } = require('../build/AgentManagement/TaskIntent.js');
  Module._load = originalLoad;
  const asked = [{ role: 'user', content: 'move new_folder into agent and create agent/README.md' }, { role: 'assistant', content: 'I can do that.' }];
  assert.equal(confirmsChangeInstruction('yes do it', asked), true);
  assert.equal(confirmsChangeInstruction('do it now', [...asked, { role: 'user', content: 'yes' }]), true);
  assert.equal(confirmsChangeInstruction('yes', [{ role: 'user', content: 'what does this module do?' }]), false);
  assert.equal(confirmsChangeInstruction('yes, but explain the risks first', asked), false);
});

test('an edit a model only described is recognised and can be recovered from its answer', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { claimsUnverifiedCreation, isChangeInstruction } = require('../build/AgentManagement/TaskIntent.js');
  const { describedFileChange, looksLikeWholeFile } = require('../build/AgentManagement/ClaimRescue.js');
  Module._load = originalLoad;

  assert.equal(isChangeInstruction('Can you add these code in simple_gnn.py?'), true, 'a file named by extension is a change target');
  assert.equal(isChangeInstruction('what does e.g. mean?'), false);
  const answer = 'The code has been updated with the data preparation function at the top of simple_gnn.py.\n\nHere is the verified content:\n```python\nimport json\n\ndef load(path):\n    return json.load(open(path))\n```';
  assert.equal(claimsUnverifiedCreation(answer), true);
  assert.equal(claimsUnverifiedCreation('simple_gnn.py defines a two-layer GCN.'), false, 'describing a file is not a claim');

  assert.deepEqual(describedFileChange(answer), { path: 'simple_gnn.py', content: 'import json\n\ndef load(path):\n    return json.load(open(path))\n' });
  assert.equal(describedFileChange('I updated a.py and b.py.\n```python\nx = 1\ny = 2\nz = 3\n```'), undefined, 'two files are ambiguous');
  assert.equal(describedFileChange('I updated a.py.\n```python\nx = 1\n```\nand\n```python\ny = 2\n```'), undefined, 'two blocks are ambiguous');

  const longFile = { exists: true, content: Array.from({ length: 40 }, (_, line) => `line ${line}`).join('\n') };
  assert.equal(looksLikeWholeFile('a\nb\nc\n', longFile), false, 'a short excerpt must never replace a long file');
  assert.equal(looksLikeWholeFile(longFile.content + '\nextra\n', longFile), true);
  assert.equal(looksLikeWholeFile('a\nb\nc\n', { exists: false, content: '' }), true);
});

test('the direct-edit fallback finds its file, its request and the returned file content', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { changeRequestText } = require('../build/AgentManagement/TaskIntent.js');
  const { editTarget, firstCodeBlock, guidedEditPrompt } = require('../build/AgentManagement/ClaimRescue.js');
  Module._load = originalLoad;

  const request = 'in simple_gnn.py\nadd data preprocessing function at the top';
  assert.equal(editTarget(request, 'Added it to other_file.py.'), 'simple_gnn.py', 'the file the user named wins');
  assert.equal(editTarget('Yes, do it', 'Added the function at the top of simple_gnn.py.\n```python\nx = 1\n```'), 'simple_gnn.py');
  assert.equal(editTarget('update a.py and b.py', ''), undefined, 'two files are not one edit');
  assert.equal(changeRequestText('Yes, do it', [{ role: 'user', content: request }, { role: 'assistant', content: 'Nothing was written.' }]), request);
  assert.equal(changeRequestText(request, []), request);

  assert.equal(firstCodeBlock('<think>plan</think>\n```python\nimport torch\n```\nDone.'), 'import torch\n');
  assert.equal(firstCodeBlock('I cannot do that.'), undefined);
  assert.match(guidedEditPrompt(request, 'simple_gnn.py', { exists: true, content: 'import torch\n' }), /FILE simple_gnn\.py\n```\nimport torch/);
  assert.match(guidedEditPrompt(request, 'new.py', { exists: false, content: '' }), /does not exist yet/);
});

test('suggested prompts follow how the conversation ended', () => {
  const { suggestPrompts } = require('../build/ChatInterface/PromptSuggestions.js');
  const base = { lastUser: '', lastAssistant: '', pendingChanges: [], activeFile: '' };
  assert.deepEqual(suggestPrompts({ ...base, activeFile: 'src/simple_gnn.py' }).slice(0, 2), ['Explain what simple_gnn.py does', 'Review simple_gnn.py for bugs']);
  assert.equal(suggestPrompts({ ...base, lastAssistant: 'Nothing was written. The model described this change…' })[0], 'Apply that change to the file now');
  assert.equal(suggestPrompts({ ...base, lastAssistant: 'I prepared the change.', pendingChanges: ['src/a.ts'] })[0], 'Explain the change to a.ts');
  assert.equal(suggestPrompts({ ...base, lastUser: 'run the tests', lastAssistant: 'Two tests failed with a TypeError.' })[0], 'Fix that error');
  assert.equal(suggestPrompts({ ...base, lastUser: 'review this file', lastAssistant: 'I found three issues in the parser.' })[0], 'Fix the issues you found');
  assert.equal(suggestPrompts({ ...base, lastAssistant: 'Should I also update the README?' })[0], 'Yes, go ahead');
  for (const context of [base, { ...base, lastAssistant: 'A GCN layer aggregates neighbour features.' }]) {
    const prompts = suggestPrompts(context);
    assert.ok(prompts.length >= 1 && prompts.length <= 3);
  }
});

test('typing suggestions are requested only where they make sense, and cleaned before they are shown', () => {
  const { cleanCompletion, completionPrompt, shouldSuggest } = require('../build/TypingSuggestions/completionText.js');

  assert.equal(shouldSuggest('', '', '# Define function for cnn architecture'), true, 'a fresh line under a comment');
  assert.equal(shouldSuggest('    return ', '', 'def f():'), true, 'the end of a line being written');
  assert.equal(shouldSuggest('', '', 'x = 1'), false, 'a blank line with nothing to go on');
  assert.equal(shouldSuggest('value = ', 'compute(x)', ''), false, 'the middle of existing code');
  assert.equal(shouldSuggest('  foo(', ')', ''), true, 'only a closing bracket follows');
  assert.equal(shouldSuggest('x', '', ''), false, 'too little typed');

  assert.equal(cleanCompletion('```python\ndef f():\n    return 1\n```', ''), 'def f():\n    return 1');
  assert.equal(cleanCompletion('<think>hm</think>json.load(f)', '        '), 'json.load(f)');
  assert.equal(cleanCompletion('return Math.max(a, b);', '  return '), 'Math.max(a, b);', 'the typed part is not repeated');
  assert.equal(cleanCompletion('\n\ndef f():\n    pass\n\n', ''), 'def f():\n    pass');
  assert.equal(cleanCompletion('   ', 'x = '), '');
  assert.equal(cleanCompletion(Array.from({ length: 80 }, (_, n) => `line ${n}`).join('\n'), '').split('\n').length, 40);

  const prompt = completionPrompt('python', 'model.py', 'import torch\n# cnn\n', '\nprint(1)\n');
  assert.match(prompt, /Language: python\nFile: model\.py\n\nimport torch\n# cnn\n<CURSOR>\nprint\(1\)/);
});

test('typing suggestions use a fast model and a reply limit sized to the spot', () => {
  const { completionModel, replyTokenLimit } = require('../build/TypingSuggestions/completionText.js');
  assert.equal(completionModel({ provider: 'anthropic', model: 'claude-opus-5-5', inlineSuggestionModel: '' }), 'claude-haiku-5-5', 'Claude suggestions use the fastest model');
  assert.equal(completionModel({ provider: 'anthropic', model: '', inlineSuggestionModel: '' }), 'claude-haiku-5-5');
  assert.equal(completionModel({ provider: 'openaiCompatible', model: 'qwen', inlineSuggestionModel: '' }), 'qwen');
  assert.equal(completionModel({ provider: 'anthropic', model: 'x', inlineSuggestionModel: 'my-model' }), 'my-model', 'the setting always wins');
  assert.ok(replyTokenLimit('    return ') < replyTokenLimit(''), 'finishing a line gets a smaller limit than writing a block');
});

test('a suggestion never repeats what the file already says', () => {
  const { cleanCompletion, removeRepeats } = require('../build/TypingSuggestions/completionText.js');
  const prefix = 'import torch\n\n# Load a graph dataset from a json file\n';
  const suffix = '\nclass SimpleGNN:\n    def forward(self, x):\n        x = self.conv1(x)\n        x = F.relu(x)\n        return x\n';

  assert.equal(removeRepeats('# Load a graph dataset from a json file\ndef load(path):\n    return json.load(open(path))', prefix, suffix),
    'def load(path):\n    return json.load(open(path))', 'the comment being implemented is not echoed');
  assert.equal(removeRepeats('def load(path):\n    return 1\nclass SimpleGNN:\n    def forward(self, x):', prefix, suffix),
    'def load(path):\n    return 1', 'it stops where it meets the code that follows');
  assert.equal(removeRepeats('def forward(self, x):\n    x = self.conv1(x)\n    x = F.relu(x)\n    return x', prefix, suffix), '', 'a copy of existing code is dropped');
  assert.equal(removeRepeats('x = F.relu(x)', prefix, suffix), 'x = F.relu(x)', 'one ordinary line that also appears elsewhere is still allowed');
  assert.equal(cleanCompletion('```python\n# Load a graph dataset from a json file\ndef load(path):\n    pass\n```', '', prefix, suffix), 'def load(path):\n    pass');
});

test('a plain rename, move or copy is recognised so Vectra can do it itself', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { claimsUnverifiedCreation, pathOperationDestination, pathOperationRequest } = require('../build/AgentManagement/TaskIntent.js');
  Module._load = originalLoad;

  assert.deepEqual(pathOperationRequest('rename model_cbb.py to model_cnn.py'), { type: 'rename_path', source: 'model_cbb.py', destination: 'model_cnn.py' });
  assert.deepEqual(pathOperationRequest('Can you rename the file from src/a.py to b.py?'), { type: 'rename_path', source: 'src/a.py', destination: 'b.py' });
  assert.deepEqual(pathOperationRequest('move utils.py into the helpers folder'), { type: 'move_path', source: 'utils.py', destination: 'helpers/' });
  assert.deepEqual(pathOperationRequest('copy config.json to backup/'), { type: 'copy_path', source: 'config.json', destination: 'backup/' });
  assert.deepEqual(pathOperationRequest('rename this file to model_cnn.py', 'src/model_cbb.py'), { type: 'rename_path', source: 'src/model_cbb.py', destination: 'model_cnn.py' });
  assert.equal(pathOperationRequest('rename a.py to b.py and update every import'), undefined, 'more work than one operation goes to the model');
  assert.equal(pathOperationRequest('how do I rename a.py to b.py?'), undefined, 'a question is not an instruction');
  assert.equal(pathOperationRequest('rename the function in a.py'), undefined, 'no destination');

  assert.equal(pathOperationDestination('src/a.py', 'b.py'), 'src/b.py', 'a bare new name stays in the same folder');
  assert.equal(pathOperationDestination('utils.py', 'helpers/'), 'helpers/utils.py');
  assert.equal(pathOperationDestination('a.py', 'lib/b.py'), 'lib/b.py');
  assert.equal(claimsUnverifiedCreation('Renamed file from model_cbb.py to model_cnn.py.'), true, 'a claimed rename must be backed by a real action');
});

test('a comment is passed to the model as the task, and a reworded echo of it is removed', () => {
  const { commentInstruction, completionPrompt, removeRepeats } = require('../build/TypingSuggestions/completionText.js');
  assert.equal(commentInstruction('', '# add attnetion function below'), 'add attnetion function below');
  assert.equal(commentInstruction('    x = ', '# a comment'), '', 'not while a line is being typed');
  assert.equal(commentInstruction('', 'x = 1'), '');
  assert.match(completionPrompt('python', 'm.py', '# plot accuracy\n', '', 'plot accuracy'), /^TASK: the user wrote this comment and wants the code for it: "plot accuracy"/);
  const prefix = 'model = build()\n\n# add attnetion function below\n';
  assert.equal(removeRepeats('# Add attention function below\nmodel.add(layers.Attention())', prefix, ''), 'model.add(layers.Attention())', 'the corrected comment is still an echo');
  assert.equal(removeRepeats('# (placeholder for the attention function)', prefix, ''), '', 'comments alone do not answer an instruction');
  assert.equal(removeRepeats('# Compile the model\nmodel.compile()', 'x = 1\n# add attention\n', ''), '# Compile the model\nmodel.compile()', 'a different comment is kept');
});

test('the context-size setting sets the prompt budget, never above what the model holds', async () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { promptCharBudget } = require('../build/ContextAndTokens/ContextLimits.js');
  const { describeContextSupport } = require('../build/ContextAndTokens/modelLimits.js');
  Module._load = originalLoad;

  const cloud = { provider: 'anthropic', model: 'claude-opus-5-5', openaiCompatibleBaseUrl: '', anthropicBaseUrl: 'https://api.anthropic.com/v1', geminiBaseUrl: '', contextTokens: 200000 };
  assert.equal(promptCharBudget(cloud), 600000, 'the default is Claude\'s standard window');
  assert.ok(promptCharBudget({ ...cloud, contextTokens: 1000000 }) > promptCharBudget(cloud), 'a larger choice lets more through');
  assert.ok(promptCharBudget({ ...cloud, contextTokens: 20000 }) < promptCharBudget(cloud), 'a smaller choice sends less');
  const local = { ...cloud, provider: 'llamaCpp', llamaCppContextSize: 8192 };
  assert.ok(promptCharBudget(local) < 20000, 'a small local window wins over a large choice');

  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.anthropic.com/v1/models/claude-opus-5-5');
    assert.equal(init.headers['x-api-key'], 'key');
    return Response.json({ max_input_tokens: 1000000, max_tokens: 128000 });
  };
  try {
    const support = await describeContextSupport(cloud, async () => 'key');
    assert.equal(support.modelTokens, 1000000);
    assert.match(support.summary, /supports 1,000,000 tokens\. Vectra will send up to 200,000\./);
    assert.match((await describeContextSupport(local, async () => undefined)).summary, /supports 8,192 tokens[\s\S]*the model limit applies/);
    assert.match((await describeContextSupport({ ...cloud, provider: 'openai', model: 'gpt' }, async () => 'key')).summary, /Model limit unknown/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('a too-long request is explained in plain words, and a very small model is sized to fit', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { explainContextOverflow, isContextOverflow, tooSmallForTools, directAnswerCharBudget } = require('../build/ContextAndTokens/ContextLimits.js');
  Module._load = originalLoad;
  const raw = new Error('HTTP 400 Bad Request: {"error":{"code":400,"message":"request (4177 tokens) exceeds the available context size (2048 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":4177,"n_ctx":2048}}');
  assert.match(explainContextOverflow(raw), /needed 4,177 tokens, but this model can only read 2,048/);
  assert.equal(isContextOverflow(raw), true);
  // A very small model is answered without tools, with a request sized to fit its window.
  const tiny = { provider: 'llamaCpp', model: 'tiny', llamaCppContextSize: 2048, llamaCppPort: 1, localModelPath: 'tiny.gguf', openaiCompatibleBaseUrl: '' };
  assert.equal(tooSmallForTools(tiny), true);
  assert.equal(tooSmallForTools({ ...tiny, llamaCppContextSize: 8192 }), false);
  assert.equal(tooSmallForTools({ ...tiny, provider: 'anthropic' }), false, 'a cloud model is never assumed small');
  const budget = directAnswerCharBudget(tiny, 1700);
  assert.ok(budget >= 300 && (budget + 1700) / 3 < 2048 * 0.7, 'prompt plus instructions leave room for the answer');
  assert.equal(directAnswerCharBudget({ ...tiny, provider: 'anthropic' }, 1700), 24000);
  const bigger = new Error('{"error":{"type":"exceed_context_size_error","n_prompt_tokens":20000,"n_ctx":8192}}');
  assert.match(explainContextOverflow(bigger), /needed 20,000 tokens, but this model can only read 8,192/);
  assert.equal(explainContextOverflow(new Error('HTTP 401 Unauthorized')), undefined, 'other errors are left alone');
});

test('a plain answer for a 2,048-token model fits its window and keeps the user message whole', async () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return { workspace: {}, window: {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  const { converse } = require('../build/AgentManagement/DirectAnswer.js');
  Module._load = originalLoad;
  const sent = [];
  const provider = { complete: async (request) => { sent.push(request); return 'Sure, here is the answer.'; } };
  const config = { provider: 'llamaCpp', model: 'tiny', llamaCppContextSize: 2048, llamaCppPort: 1, localModelPath: 'tiny.gguf', openaiCompatibleBaseUrl: '' };
  const history = Array.from({ length: 40 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'old talk '.repeat(60) }));
  const reply = await converse(provider, { userText: 'What does a for loop do?', history }, config);
  assert.equal(reply, 'Sure, here is the answer.');
  const characters = sent[0].systemPrompt.length + sent[0].userPrompt.length;
  assert.ok(characters / 3 < 2048 * 0.7, `request of ${characters} characters leaves room for the answer`);
  assert.match(sent[0].userPrompt, /What does a for loop do\?/);
  // Workspace text Vectra read itself is included, so "what is in this folder?" can be answered without tools.
  await converse(provider, { userText: 'what do you see in current directory?', history }, config, 1, 'DIRECTORY LIST .\nsrc/\nREADME.md\nmain.py');
  assert.match(sent[1].userPrompt, /WHAT VECTRA CAN SEE[\s\S]*main\.py[\s\S]*what do you see in current directory\?/);
  assert.ok((sent[1].systemPrompt.length + sent[1].userPrompt.length) / 3 < 2048 * 0.7);
  sent.length = 1;
  // After a "too long" rejection the same request is sent again at half the size.
  await converse(provider, { userText: 'What does a for loop do?', history }, config, 0.5);
  assert.ok(sent[1].userPrompt.length < sent[0].userPrompt.length);
});
