const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = path.join(__dirname, '..', 'src');

test('extension source uses one folder for each agent domain', () => {
  assert.equal(fs.existsSync(path.join(SOURCE, 'core')), false, 'src/core must not be reintroduced');
  for (const relative of [
    'agent/DeepAgentRuntime.ts',
    'agent/AgentSession.ts',
    'agent/ModelTextStream.ts',
    'tools/catalog.ts',
    'tools/extensionTools.ts',
    'tools/webToolFactory.ts',
    'tools/web/liveWeb.ts',
    'documents/types.ts',
    'models/discovery.ts'
  ]) {
    assert.equal(fs.existsSync(path.join(SOURCE, relative)), true, `expected unified source file: ${relative}`);
  }
  assert.equal(fs.existsSync(path.join(SOURCE, 'tools', 'extension')), false, 'tools/extension must stay flattened');
  assert.equal(fs.existsSync(path.join(SOURCE, 'tools', 'web', 'index.ts')), false, 'tools/web/index.ts must stay flattened');
  assert.equal(fs.existsSync(path.join(SOURCE, 'agent', 'runtime')), false, 'agent/runtime must stay flattened');
});
