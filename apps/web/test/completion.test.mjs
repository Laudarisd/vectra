// Beginner guide: Checks the typing-suggestion rules shared by the web editor panel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanCompletion, completionPrompt, shouldSuggest } from '../server/services/completion.mjs';

test('a suggestion is requested only where the user is writing something new', () => {
  assert.equal(shouldSuggest('', '', '# Define function for cnn architecture'), true, 'a fresh line under a comment');
  assert.equal(shouldSuggest('    return ', '', 'def f():'), true, 'the end of a line being written');
  assert.equal(shouldSuggest('', '', 'x = 1'), false, 'a blank line with nothing to go on');
  assert.equal(shouldSuggest('value = ', 'compute(x)', ''), false, 'the middle of existing code');
  assert.equal(shouldSuggest('x', '', ''), false, 'too little typed');
});

test('a model reply is cleaned into text that can be inserted as it is', () => {
  assert.equal(cleanCompletion('```python\ndef f():\n    return 1\n```', ''), 'def f():\n    return 1');
  assert.equal(cleanCompletion('<think>hm</think>json.load(f)', '        '), 'json.load(f)');
  assert.equal(cleanCompletion('return Math.max(a, b);', '  return '), 'Math.max(a, b);', 'the typed part is not repeated');
  assert.equal(cleanCompletion('   ', 'x = '), '');
  assert.equal(cleanCompletion(undefined, ''), '');
  assert.match(completionPrompt('python', 'model.py', 'import torch\n', '\nprint(1)\n'), /File: model\.py\n\nimport torch\n<CURSOR>\nprint\(1\)/);
});

test('a suggestion never repeats what the file already says', async () => {
  const { removeRepeats } = await import('../server/services/completion.mjs');
  const prefix = 'import torch\n\n# Load a graph dataset from a json file\n';
  const suffix = '\nclass SimpleGNN:\n    def forward(self, x):\n        x = self.conv1(x)\n        x = F.relu(x)\n        return x\n';
  assert.equal(removeRepeats('# Load a graph dataset from a json file\ndef load(path):\n    return 1', prefix, suffix), 'def load(path):\n    return 1');
  assert.equal(removeRepeats('def forward(self, x):\n    x = self.conv1(x)\n    x = F.relu(x)\n    return x', prefix, suffix), '');
  assert.equal(cleanCompletion('def load(path):\n    return 1\nclass SimpleGNN:', '', prefix, suffix), 'def load(path):\n    return 1');
});
