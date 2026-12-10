// Beginner guide: Checks that conversation context behavior stays correct as the project changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyTurn,
  formatRecentHistory,
  isStatusOnlyReply,
  sanitizeHistoricalContent
} = require('../build/agent/ConversationContext.js');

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
  const { isChangeInstruction } = require('../build/agent/AgentController.js');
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
  const { knownContextTokens, learnContextLimit, promptCharBudget, tooSmallForVectraAgent } = require('../build/agent/ContextLimits.js');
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
  const { confirmsChangeInstruction } = require('../build/agent/TaskIntent.js');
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
  const { claimsUnverifiedCreation, isChangeInstruction } = require('../build/agent/TaskIntent.js');
  const { describedFileChange, looksLikeWholeFile } = require('../build/agent/ClaimRescue.js');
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
  const { changeRequestText } = require('../build/agent/TaskIntent.js');
  const { editTarget, firstCodeBlock, guidedEditPrompt } = require('../build/agent/ClaimRescue.js');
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
  const { suggestPrompts } = require('../build/ui/PromptSuggestions.js');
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
  const { cleanCompletion, completionPrompt, shouldSuggest } = require('../build/completion/completionText.js');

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
  const { completionModel, replyTokenLimit } = require('../build/completion/completionText.js');
  assert.equal(completionModel({ provider: 'anthropic', model: 'claude-opus-5-5', inlineSuggestionModel: '' }), 'claude-haiku-5-5', 'Claude suggestions use the fastest model');
  assert.equal(completionModel({ provider: 'anthropic', model: '', inlineSuggestionModel: '' }), 'claude-haiku-5-5');
  assert.equal(completionModel({ provider: 'openaiCompatible', model: 'qwen', inlineSuggestionModel: '' }), 'qwen');
  assert.equal(completionModel({ provider: 'anthropic', model: 'x', inlineSuggestionModel: 'my-model' }), 'my-model', 'the setting always wins');
  assert.ok(replyTokenLimit('    return ') < replyTokenLimit(''), 'finishing a line gets a smaller limit than writing a block');
});

test('a suggestion never repeats what the file already says', () => {
  const { cleanCompletion, removeRepeats } = require('../build/completion/completionText.js');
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
