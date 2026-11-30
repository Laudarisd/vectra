const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') {
    return {
      workspace: { isTrusted: true, getConfiguration: () => ({ get: (_name, fallback) => fallback }) },
      window: {}
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { isScratchRecoveryAllowed, selectBuiltInSkill } = require('../build/agent/AgentController.js');
Module._load = originalLoad;

test('scratch recovery requires approval and accepts only project-shaped deliverables', () => {
  assert.equal(isScratchRecoveryAllowed('pending', '/workspace/src/result.ts'), false);
  assert.equal(isScratchRecoveryAllowed('rejected', '/workspace/src/result.ts'), false);
  assert.equal(isScratchRecoveryAllowed('approved', '/workspace/notes.md'), false);
  assert.equal(isScratchRecoveryAllowed('approved', '/workspace/scratch/debug.txt'), false);
  assert.equal(isScratchRecoveryAllowed('approved', '/workspace/src/result.ts'), true);
});

test('Review current diff selects a visible read-only skill without granting tools', () => {
  const skill = selectBuiltInSkill('Please review the current diff');
  assert.equal(skill.name, 'Review current diff');
  assert.equal(skill.readOnly, true);
  assert.match(skill.instructions, /strictly read-only/i);
  assert.equal(selectBuiltInSkill('Please implement the current diff'), undefined);
});
