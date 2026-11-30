// Beginner guide: Checks that p ro po sa l e ff ec ts.t es t behavior stays correct as the project changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') return { workspace: {}, window: {} };
  return originalLoad.call(this, request, parent, isMain);
};
const { ExtensionToolExecutor } = require('../build/agent/ExtensionToolExecutor.js');
Module._load = originalLoad;

function executor() {
  const workspace = {
    readWholeFile: async () => ({ exists: false, content: '' }),
    execute: async () => 'read-only result'
  };
  const patches = {
    getPendingForPath: () => undefined,
    proposeFile: async (path, content, reason) => ({ id: 'proposal-1', path, content, reason, kind: 'create' }),
    list: () => []
  };
  const plans = { get: () => ({ status: 'approved' }) };
  const pathOperations = { createDirectory: async (path) => `Created directory ${path}.` };
  return new ExtensionToolExecutor(workspace, patches, {}, {}, {}, plans, {}, pathOperations);
}

function guardedExecutor(planStatus) {
  const workspace = { readWholeFile: async () => ({ exists: false, content: '' }), execute: async () => 'read' };
  const patches = { getPendingForPath: () => undefined, proposeFile: async () => { throw new Error('must stay blocked'); }, list: () => [] };
  const commands = { runCommand: async () => { throw new Error('must stay blocked'); } };
  return new ExtensionToolExecutor(workspace, patches, commands, {}, {}, { get: () => ({ status: planStatus }) }, {}, {});
}

test('a file proposal is not classified as a real workspace mutation', async () => {
  const result = await executor().execute(
    { type: 'create_file', path: 'src/new.ts', content: 'export {};' },
    { mode: 'agent', mediaAttachments: [] }
  );
  assert.equal(result.effect, 'proposal');
  assert.deepEqual(result.proposalIds, ['proposal-1']);
  assert.match(result.observation, /Nothing has been written to disk/);
});

test('a confirmed directory operation is classified as a real workspace mutation', async () => {
  const result = await executor().execute(
    { type: 'create_directory', path: 'src/generated' },
    { mode: 'agent', mediaAttachments: [] }
  );
  assert.equal(result.effect, 'workspace');
  assert.deepEqual(result.proposalIds, []);
  assert.match(result.observation, /Created directory src\/generated/);
});

test('pending and rejected plans deny proposals and commands at the executor boundary', async () => {
  for (const status of ['pending', 'rejected']) {
    const target = guardedExecutor(status);
    const proposal = await target.execute(
      { type: 'create_file', path: 'src/blocked.ts', content: 'nope' },
      { mode: 'agent', mediaAttachments: [] }
    );
    const command = await target.execute(
      { type: 'run_command', command: 'npm test' },
      { mode: 'agent', mediaAttachments: [] }
    );
    assert.match(proposal.observation, /Denied:.*plan/i);
    assert.match(command.observation, /Denied:.*plan/i);
    assert.equal(proposal.effect, 'none');
    assert.equal(command.effect, 'none');
  }
});
