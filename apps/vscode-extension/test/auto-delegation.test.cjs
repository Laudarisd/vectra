// Beginner guide: Checks when Vectra itself splits a whole-project request across parallel subagents.
const test = require('node:test');
const assert = require('node:assert/strict');
const { z } = require('zod');
const { delegationAreas, delegationRole, planDelegation } = require('../build/agent/AutoDelegation.js');
const { VectraDeepAgentRuntime, AgentEventStream } = require('../build');

const files = [
  'README.md', '.github/workflows/ci.yml',
  'apps/web/server.mjs', 'apps/web/app.js', 'apps/web/styles.css',
  'apps/extension/src/a.ts', 'apps/extension/src/b.ts', 'apps/extension/package.json', 'apps/extension/test/a.test.cjs'
];

test('only a broad review, security, or analysis request is split', () => {
  assert.equal(delegationRole('review the whole project for bugs').role, 'reviewer');
  assert.equal(delegationRole('do a security audit of this repo').role, 'security');
  assert.equal(delegationRole('explain how this codebase works').role, 'researcher');
  assert.equal(delegationRole('summarize every module').role, 'researcher');
  assert.equal(delegationRole('fix the typo in README.md'), undefined);
  assert.equal(delegationRole('review this function'), undefined, 'a narrow request stays with one agent');
  assert.equal(delegationRole('create a project with a summary README'), undefined, 'building something new is not split');
  assert.equal(delegationRole('what is this project?'), undefined);
});

test('areas follow the folder layout, one level down when everything sits under one folder', () => {
  assert.deepEqual(delegationAreas(files), ['apps/extension', 'apps/web']);
  assert.deepEqual(delegationAreas(['src/a.ts', 'src/b.ts', 'test/a.test.ts', 'docs/x.md']), ['src', 'test', 'docs']);
  assert.deepEqual(delegationAreas(['a.ts', 'b.ts']), [], 'a flat project has nothing to hand out');
  const many = ['a', 'b', 'c', 'd', 'e', 'f'].flatMap((folder, index) => Array.from({ length: 6 - index }, (_, n) => `${folder}/${n}.ts`));
  assert.deepEqual(delegationAreas(many), ['a', 'b', 'c', 'd, e, f'], 'small leftovers share the last agent');
});

test('a plan gives each area its own read-only agent and carries the request', () => {
  const plan = planDelegation('review the whole project for bugs', files);
  assert.equal(plan.calls.length, 2);
  assert.deepEqual(plan.calls.map((call) => call.args.subagent_type), ['reviewer', 'reviewer']);
  assert.match(plan.calls[0].args.description, /apps\/extension[\s\S]*review the whole project for bugs/);
  assert.equal(planDelegation('review the whole project', ['src/a.ts', 'test/b.ts']), undefined, 'a tiny project is read directly');
  assert.equal(planDelegation('fix the typo', files), undefined);
});

test('a planned first turn starts the subagents in parallel without asking the model to delegate', async () => {
  const events = new AgentEventStream();
  const seen = [];
  events.subscribe((event) => { if (/subagent\.(started|finished)/.test(event.type)) seen.push(event.type.split('.').pop()); });
  let orchestratorCalls = 0;
  const provider = {
    async complete() { return 'done'; },
    async completeWithTools({ messages, tools }) {
      if (!tools.some((item) => item.name === 'task')) return { text: `report: ${messages.at(-1).content.slice(0, 40)}`, toolCalls: [] };
      orchestratorCalls++;
      assert.equal(messages.filter((message) => message.role === 'tool').length, 2, 'the model first runs after both reports are in');
      return { text: 'combined answer', toolCalls: [] };
    }
  };
  const probe = { name: 'probe', description: 'probe', schema: z.object({}), execute: async () => 'ok' };
  const runtime = new VectraDeepAgentRuntime({
    provider, model: 'fake', tools: [probe], context: {}, events,
    subagentSpecs: [{ name: 'reviewer', description: 'review', systemPrompt: 'review', tools: [probe] }],
    plannedFirstTurn: planDelegation('review the whole project for bugs', files)
  });
  const result = await runtime.run({ task: 'review the whole project for bugs' });
  assert.equal(result.text, 'combined answer');
  assert.equal(orchestratorCalls, 1);
  assert.deepEqual(seen, ['started', 'started', 'finished', 'finished']);
});
