// Beginner guide: Guards the visible permission picker and its host-enforced approval boundaries.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('permission control sits beside History and defaults to Ask me', () => {
  const provider = fs.readFileSync('src/ui/ChatViewProvider.ts', 'utf8');
  const config = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const setting = config.contributes.configuration.properties['vectra.permissionMode'];

  assert.match(provider, /id="historyButton"[\s\S]*id="permissionButton"/);
  assert.match(provider, /Ask me/);
  assert.match(provider, /Full permission/);
  assert.equal(setting.default, 'ask');
  assert.deepEqual(setting.enum, ['ask', 'full']);
});

test('Full permission is enforced by the host while hard safety boundaries remain', () => {
  const executor = fs.readFileSync('src/agent/ExtensionToolExecutor.ts', 'utf8');
  const commands = fs.readFileSync('src/workspace/CommandRunner.ts', 'utf8');
  const paths = fs.readFileSync('src/workspace/WorkspacePathOperations.ts', 'utf8');
  const config = fs.readFileSync('src/utils/config.ts', 'utf8');

  assert.match(executor, /context\.permissionMode === 'full'/);
  assert.match(executor, /await this\.patches\.accept\(id\)/);
  assert.match(executor, /this\.plans\.approve\(\)/);
  assert.match(commands, /if \(!vscode\.workspace\.isTrusted\)/);
  assert.match(commands, /if \(!autoApprove\)/);
  assert.match(paths, /assertNotWorkspaceRoot/);
  assert.match(paths, /isSensitiveAgentPath/);
  assert.match(config, /ConfigurationTarget\.Workspace/);
});

test('subagents stay read-only regardless of the selected permission mode', () => {
  const controller = fs.readFileSync('src/agent/AgentController.ts', 'utf8');
  const executor = fs.readFileSync('src/agent/ExtensionToolExecutor.ts', 'utf8');

  assert.match(controller, /subagent: true,[\s\S]*permissionMode: 'ask'|permissionMode: 'ask',[\s\S]*subagent: true/);
  assert.match(executor, /context\.subagent && VECTRA_SUBAGENT_DENIED_TOOL_NAMES/);
});
