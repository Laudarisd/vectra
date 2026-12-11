const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = path.join(__dirname, '..', 'src');

// Every source file lives in a folder named for what it does; only the two entry points sit at the top.
const FOLDERS = [
  'AgentManagement', 'AgentWorktrees', 'ChangeReview', 'ChatGPTSignIn', 'ChatInterface', 'ContextAndTokens', 'DocumentHandling',
  'DownloadModels', 'FileNavigation', 'HardwareDetection', 'LocalModelRuntime', 'LocalModelSelection', 'MemoryManagement',
  'ModelProviders', 'PlansAndTodos', 'Settings', 'SharedUtilities', 'ToolCollections', 'TypingSuggestions', 'WorkspaceAccess'
];

test('extension source is grouped into folders named for what they do', () => {
  const entries = fs.readdirSync(SOURCE, { withFileTypes: true });
  assert.deepEqual(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(), [...FOLDERS].sort());
  assert.deepEqual(entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort(), ['extension.ts', 'index.ts'], 'only the entry points sit at the top level');
  for (const relative of [
    'AgentManagement/DeepAgentRuntime.ts',
    'AgentManagement/AgentSession.ts',
    'AgentManagement/ModelTextStream.ts',
    'ToolCollections/catalog.ts',
    'ToolCollections/extensionTools.ts',
    'ToolCollections/webToolFactory.ts',
    'ToolCollections/Web/liveWeb.ts',
    'DocumentHandling/types.ts',
    'LocalModelSelection/discovery.ts'
  ]) {
    assert.equal(fs.existsSync(path.join(SOURCE, relative)), true, `expected source file: ${relative}`);
  }
});
